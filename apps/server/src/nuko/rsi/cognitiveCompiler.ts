import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NukoRsiError, type RsiRecipeStatus } from "@t3tools/contracts/nuko/rsi";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { holdsSecret, maskSecretsIn } from "../memory/secrets.ts";
import {
  evaluateRecipePreCheckSnapshot,
  materializeRecipeSteps,
  proposeRecipe,
  type RecipeParamSchemaField,
  type RecipeParamType,
  type RecipeSpec,
  type RecipeStepExecutor,
  type RecipeStepKind,
  type RecipeStepSpec,
  validateRecipeSpec,
} from "./recipes.ts";
import {
  classifyShadowComparison,
  computeCanonicalJsonHash,
  disablePreCheckBindingsForRecipe,
  encodeRsiJson,
  ensureRsiTables,
  MIN_SHADOW_PROMOTION_RUNS,
  parseRsiJsonObject,
  readRoutineDefinitionHash,
  readShadowPromotionEvaluation,
  type ShadowActualOutcome,
  type ShadowPredictedDecision,
  type ShadowPromotionEvaluation,
  type ShadowPromotionState,
  shadowRunFromRow,
  type ShadowRunRecord,
} from "./store.ts";

export {
  MIN_SHADOW_PROMOTION_RUNS,
  type ShadowActualOutcome,
  type ShadowPredictedDecision,
  type ShadowPromotionEvaluation,
  type ShadowPromotionState,
  type ShadowRunRecord,
};

const MIN_INDUCTION_OCCURRENCES = 5;
const DEFAULT_MIN_NOTHING_TO_REPORT_RATE = 0.6;

const MAX_INDUCED_STEPS = 8;
const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);
const SAFE_PARAM_KEY_RE = /^[a-zA-Z0-9_]{1,40}$/u;
const BENIGN_NARRATIVE_TURN_ITEM_TYPES: ReadonlySet<string> = new Set([
  "user_message",
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "todo_list",
  "checkpoint",
  "system_notice",
  "compaction",
]);
const DISQUALIFYING_TURN_ITEM_TYPES: ReadonlySet<string> = new Set([
  "web_search",
  "file_search",
  "subagent",
  "thread_created",
  "approval_request",
  "user_input_request",
  "secret_request",
  "command_execution",
  "file_change",
  "link_request",
  "handoff_request",
  "feedback_request",
  "notification",
  "error",
  "handoff",
  "fork",
  "run_interrupt_request",
  "run_interrupt_result",
]);

const valueContainsSecret = (value: unknown, depth = 0): boolean => {
  if (depth > 8) return true;
  if (typeof value === "string") {
    return holdsSecret(value) || maskSecretsIn(value).masked > 0;
  }
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsSecret(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (holdsSecret(k) || maskSecretsIn(k).masked > 0) return true;
      if (valueContainsSecret(v, depth + 1)) return true;
    }
  }
  return false;
};

const EMAIL_PII_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9-])/u;
const INTL_PHONE_PII_RE =
  /(?<![A-Za-z0-9+])\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?|\d{1,4}[\s.-]?)\d{2,4}[\s.-]?\d{3,4}(?:[\s.-]?\d{1,4})?(?!\d)/gu;
const NANP_PHONE_PII_RE = /(?<![A-Za-z0-9-])(?:\(\d{3}\)\s*|\d{3}[-.\s])\d{3}[-.\s]\d{4}(?!\d)/u;
const SSN_PII_RE = /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/u;
const CARD_CANDIDATE_RE = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/gu;
const LABELED_PERSONAL_ID_RE =
  /\b(?:ssn|social[_ -]?security|passport(?:[_ -]?(?:no|num|number|id))?|driver['’]?s?[_ -]?licen[cs]e|tax[_ -]?id|ein|tin|dob|date[_ -]?of[_ -]?birth|birth[_ -]?date|home[_ -]?address|street[_ -]?address|phone(?:[_ -]?(?:no|num|number))?|mobile(?:[_ -]?(?:no|num|number))?|email(?:[_ -]?address)?)\s*[:=]\s*["']?[^\s"',;]{3,}/iu;
const PII_KEY_NAME_RE =
  /(?:^|[_-])(?:email|email_address|phone|phone_number|mobile|mobile_number|ssn|social_security|passport|passport_number|dob|date_of_birth|birth_date|home_address|street_address|tax_id|drivers_license|driver_license)(?:$|[_-])/iu;

const passesLuhnCheck = (digits: string): boolean => {
  if (digits.length < 13 || digits.length > 19 || /^0+$/u.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
};

export const containsPii = (text: string): boolean => {
  if (
    EMAIL_PII_RE.test(text) ||
    NANP_PHONE_PII_RE.test(text) ||
    SSN_PII_RE.test(text) ||
    LABELED_PERSONAL_ID_RE.test(text)
  ) {
    return true;
  }
  for (const match of text.matchAll(INTL_PHONE_PII_RE)) {
    const digitCount = match[0].replaceAll(/\D/gu, "").length;
    if (digitCount >= 8 && digitCount <= 15) return true;
  }
  for (const match of text.matchAll(CARD_CANDIDATE_RE)) {
    const digits = match[0].replaceAll(/\D/gu, "");
    if (passesLuhnCheck(digits)) return true;
  }
  return false;
};

const keyIndicatesPii = (key: string): boolean => {
  const snake = key.replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase();
  return PII_KEY_NAME_RE.test(snake);
};

const valueContainsPii = (value: unknown, depth = 0): boolean => {
  if (depth > 8) return true;
  if (typeof value === "string") {
    return containsPii(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsPii(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (containsPii(k)) return true;
      if (keyIndicatesPii(k) && v !== null && v !== undefined && String(v).trim().length > 0) {
        return true;
      }
      if (valueContainsPii(v, depth + 1)) return true;
    }
  }
  return false;
};

export interface TraceToolCall {
  readonly toolName: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  readonly ok: boolean;
  readonly readOnly?: boolean | undefined;
  readonly outputSample?: unknown;
}

export type RoutineTraceOutcome = "nothing_to_report" | "actionable" | "failed";

export interface RoutineExecutionTrace {
  readonly botThreadId: ThreadId;
  readonly taskId: string;
  readonly routineTitle?: string | undefined;
  readonly occurrenceId: string;
  readonly outcome: RoutineTraceOutcome;
  readonly toolCalls: ReadonlyArray<TraceToolCall>;
  readonly createdAt: string;
}

export interface TraceInductionOptions {
  readonly minOccurrences?: number | undefined;
  readonly minNothingToReportRate?: number | undefined;
}

export interface InducedRecipeCandidate {
  readonly botThreadId: ThreadId;
  readonly taskId: string;
  readonly name: string;
  readonly description: string;
  readonly spec: RecipeSpec;
  readonly motifSignature: string;
  readonly sampleCount: number;
  readonly nothingToReportCount: number;
  readonly nothingToReportRate: number;
  readonly parameterNames: ReadonlyArray<string>;
}

interface NormalizedReadStep {
  readonly kind: RecipeStepKind;
  readonly params: Readonly<Record<string, unknown>>;
}

const makeCompilerId = (prefix: string) =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.map((uuid) => `${prefix}-${uuid.replaceAll("-", "").slice(0, 12)}`),
  );

const sanitizeParamsObject = (
  raw: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> => {
  const out = Object.create(null) as Record<string, unknown>;
  if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return out;
  }
  for (const key of Object.keys(raw).toSorted()) {
    if (RESERVED_KEYS.has(key)) continue;
    const val = raw[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
};

/**
 * Strictly maps verified read-only tool calls to the declarative RecipeStepKind allowlist.
 * Returns null for any mutating, shell, network-write, or unknown tool call.
 */
function mapTraceToolCallToReadOnlyStep(call: TraceToolCall): NormalizedReadStep | null {
  if (!call.ok || call.readOnly === false) return null;
  const normalizedName = call.toolName.trim().toLowerCase();
  const params = sanitizeParamsObject(call.params);
  if (valueContainsSecret(params)) return null;

  if (
    normalizedName === "bot_memory_read" ||
    normalizedName === "t3_bot_memory_read" ||
    normalizedName === "t3_bot_files_read"
  ) {
    return { kind: "bot_memory_read", params };
  }

  if (normalizedName === "knowledge_search") {
    if (typeof params["query"] !== "string" || params["query"].trim().length === 0) return null;
    return { kind: "knowledge_search", params };
  }

  if (normalizedName === "t3_bot_knowledge") {
    const action =
      typeof params["action"] === "string" ? params["action"].trim().toLowerCase() : "";
    if (action !== "search") return null;
    const query = typeof params["query"] === "string" ? params["query"].trim() : "";
    if (query.length === 0) return null;
    const cleanParams: Record<string, unknown> = { query };
    if (typeof params["limit"] === "number" && Number.isFinite(params["limit"])) {
      cleanParams["limit"] = params["limit"];
    }
    if (typeof params["includeStale"] === "boolean") {
      cleanParams["includeStale"] = params["includeStale"];
    }
    return { kind: "knowledge_search", params: cleanParams };
  }

  if (normalizedName === "file_read" || normalizedName === "t3_bot_file_read") {
    if (typeof params["path"] !== "string" || params["path"].trim().length === 0) return null;
    return { kind: "file_read", params };
  }

  if (
    normalizedName === "project_snapshot" ||
    normalizedName === "t3_bot_rsi_snapshot" ||
    normalizedName === "t3_bot_project_snapshot"
  ) {
    return { kind: "project_snapshot", params };
  }

  return null;
}

const inferParamValueType = (value: unknown): RecipeParamType | null => {
  if (typeof value === "string") return "string";
  if (typeof value === "number" && Number.isFinite(value)) return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return "string_array";
  }
  return null;
};

const canonicalJsonEquals = (a: unknown, b: unknown): boolean =>
  encodeRsiJson(a) === encodeRsiJson(b);

const normalizeTraceSteps = (
  toolCalls: ReadonlyArray<TraceToolCall>,
): ReadonlyArray<NormalizedReadStep> | null => {
  if (toolCalls.length === 0) return null;
  const steps: Array<NormalizedReadStep> = [];
  for (const call of toolCalls) {
    const mapped = mapTraceToolCallToReadOnlyStep(call);
    if (mapped === null) return null;
    const prev = steps[steps.length - 1];
    if (
      prev !== undefined &&
      prev.kind === mapped.kind &&
      canonicalJsonEquals(prev.params, mapped.params)
    ) {
      continue;
    }
    steps.push(mapped);
    if (steps.length > MAX_INDUCED_STEPS) return null;
  }
  return steps.length > 0 ? steps : null;
};

const makeParamName = (
  stepIndex: number,
  rawKey: string,
  usedNames: Set<string>,
): string | null => {
  const sanitizedKey = rawKey.replaceAll(/[^a-zA-Z0-9_]/gu, "_").replace(/^_+|_+$/gu, "");
  const preferred =
    sanitizedKey.length > 0 && !RESERVED_KEYS.has(sanitizedKey)
      ? sanitizedKey.slice(0, 32)
      : `p${stepIndex}`;
  if (
    SAFE_PARAM_KEY_RE.test(preferred) &&
    !usedNames.has(preferred) &&
    !RESERVED_KEYS.has(preferred)
  ) {
    usedNames.add(preferred);
    return preferred;
  }
  const scoped = `step${stepIndex + 1}_${preferred}`.slice(0, 40);
  if (SAFE_PARAM_KEY_RE.test(scoped) && !usedNames.has(scoped) && !RESERVED_KEYS.has(scoped)) {
    usedNames.add(scoped);
    return scoped;
  }
  return null;
};

/**
 * Deterministically mines verified routine execution traces for repeated read-only
 * tool-call sequences and synthesizes validated RecipeSpec v2 candidates with symbolic
 * digest_unchanged pre-checks and typed paramsSchema when arguments vary cleanly.
 */
export function induceCandidateRecipesFromTraces(
  traces: ReadonlyArray<RoutineExecutionTrace>,
  options?: TraceInductionOptions | undefined,
): ReadonlyArray<InducedRecipeCandidate> {
  const minOccurrences = Math.max(
    2,
    Math.round(options?.minOccurrences ?? MIN_INDUCTION_OCCURRENCES),
  );
  const minNothingToReportRate = Math.min(
    1,
    Math.max(0, options?.minNothingToReportRate ?? DEFAULT_MIN_NOTHING_TO_REPORT_RATE),
  );

  // Group verified non-failed traces by (botThreadId, taskId).
  const byRoutine = new Map<string, Array<RoutineExecutionTrace>>();
  for (const trace of traces) {
    if (trace.outcome === "failed") continue;
    const key = `${trace.botThreadId}::${trace.taskId}`;
    const list = byRoutine.get(key);
    if (list === undefined) {
      byRoutine.set(key, [trace]);
    } else {
      list.push(trace);
    }
  }

  const candidates: Array<InducedRecipeCandidate> = [];

  for (const group of byRoutine.values()) {
    const first = group[0];
    if (first === undefined) continue;
    const totalSettled = group.length;
    if (totalSettled < minOccurrences) continue;

    // Normalize each trace into strictly read-only steps and group by step-kind motif signature.
    const motifBuckets = new Map<
      string,
      Array<{
        readonly trace: RoutineExecutionTrace;
        readonly steps: ReadonlyArray<NormalizedReadStep>;
      }>
    >();
    for (const trace of group) {
      const normalized = normalizeTraceSteps(trace.toolCalls);
      if (normalized === null) continue;
      const motifSig = normalized.map((s) => s.kind).join(" -> ");
      const bucket = motifBuckets.get(motifSig);
      if (bucket === undefined) {
        motifBuckets.set(motifSig, [{ trace, steps: normalized }]);
      } else {
        bucket.push({ trace, steps: normalized });
      }
    }

    // Pick the highest-frequency motif (deterministic tie-break by signature).
    const sortedMotifs = [...motifBuckets.entries()].toSorted((a, b) => {
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return a[0].localeCompare(b[0]);
    });
    const best = sortedMotifs[0];
    if (best === undefined) continue;
    const [motifSignature, matchedRuns] = best;
    if (matchedRuns.length < minOccurrences) continue;

    const nothingToReportCount = matchedRuns.filter(
      (item) => item.trace.outcome === "nothing_to_report",
    ).length;
    const nothingToReportRate = Math.round((nothingToReportCount / totalSettled) * 10_000) / 10_000;
    if (nothingToReportRate < minNothingToReportRate) continue;

    const stepCount = matchedRuns[0]!.steps.length;
    const paramsSchema = Object.create(null) as Record<string, RecipeParamSchemaField>;
    const usedParamNames = new Set<string>();
    const sampleParamBindings: Array<Record<string, unknown>> = matchedRuns.map(() => ({}));
    const inducedSteps: Array<RecipeStepSpec> = [];
    let synthesisFailed = false;

    for (let stepIdx = 0; stepIdx < stepCount; stepIdx += 1) {
      const stepKind = matchedRuns[0]!.steps[stepIdx]!.kind;
      const stepId = `${stepKind}_${stepIdx + 1}`.slice(0, 40);

      // Collect all parameter keys seen at this step across matching traces.
      const keySet = new Set<string>();
      for (const item of matchedRuns) {
        for (const k of Object.keys(item.steps[stepIdx]!.params)) {
          if (!RESERVED_KEYS.has(k)) keySet.add(k);
        }
      }

      const stepParams = Object.create(null) as Record<string, unknown>;
      for (const key of [...keySet].toSorted()) {
        const values = matchedRuns.map((item) => item.steps[stepIdx]!.params[key]);
        const allPresent = values.every((v) => v !== undefined);
        if (!allPresent) {
          synthesisFailed = true;
          break;
        }
        const firstVal = values[0];
        const allIdentical = values.every((v) => canonicalJsonEquals(v, firstVal));
        const containsPersonalData =
          keyIndicatesPii(key) || values.some((v) => valueContainsPii(v));
        if (allIdentical && !containsPersonalData) {
          stepParams[key] = firstVal;
          continue;
        }
        // Varying parameter or PII-bearing parameter: never bake personal data into a literal;
        // infer a single uniform supported primitive/string_array type and parameterize it.
        const firstType = inferParamValueType(firstVal);
        if (firstType === null || !values.every((v) => inferParamValueType(v) === firstType)) {
          synthesisFailed = true;
          break;
        }
        const paramName = makeParamName(stepIdx, key, usedParamNames);
        if (paramName === null) {
          synthesisFailed = true;
          break;
        }
        paramsSchema[paramName] = { type: firstType, required: true };
        stepParams[key] = `{{param.${paramName}}}`;
        for (let runIdx = 0; runIdx < matchedRuns.length; runIdx += 1) {
          sampleParamBindings[runIdx]![paramName] = values[runIdx];
        }
      }
      if (synthesisFailed) break;

      inducedSteps.push({
        id: stepId,
        kind: stepKind,
        ...(Object.keys(stepParams).length > 0 ? { params: stepParams } : {}),
      });
    }

    if (synthesisFailed || inducedSteps.length === 0) continue;

    const stepIds = inducedSteps.map((s) => s.id);
    const hasParams = Object.keys(paramsSchema).length > 0;
    const rawSpec: RecipeSpec = {
      version: 2,
      ...(hasParams ? { paramsSchema } : {}),
      steps: inducedSteps,
      expectedStepIds: stepIds,
      preCheck: {
        skipWhen: { kind: "digest_unchanged", stepIds },
        skipReason: `Induced pre-check proved all ${stepIds.length} read-only step digests unchanged.`,
      },
    };

    const validated = validateRecipeSpec(rawSpec);
    if (!validated.ok) continue;

    // Verify every observed trace parameter binding materializes cleanly (including file_read safety).
    const allBindingsValid = sampleParamBindings.every(
      (binding) => materializeRecipeSteps(validated.spec, binding).ok,
    );
    if (!allBindingsValid) continue;

    const rawTitle = first.routineTitle?.trim() || "";
    const safeTitle =
      rawTitle.length > 0 && !holdsSecret(rawTitle) && !containsPii(rawTitle)
        ? maskSecretsIn(rawTitle).text
        : first.taskId;
    const title = safeTitle.trim().length > 0 ? safeTitle.trim() : first.taskId;
    candidates.push({
      botThreadId: first.botThreadId,
      taskId: first.taskId,
      name: `Pre-check: ${title}`.slice(0, 160),
      description:
        `Induced from ${matchedRuns.length}/${totalSettled} verified runs of "${title}" ` +
        `(${Math.round(nothingToReportRate * 100)}% nothing-to-report, motif: ${motifSignature}).`,
      spec: validated.spec,
      motifSignature,
      sampleCount: matchedRuns.length,
      nothingToReportCount,
      nothingToReportRate,
      parameterNames: Object.keys(paramsSchema).toSorted(),
    });
  }

  return candidates.toSorted((a, b) => {
    if (b.nothingToReportCount !== a.nothingToReportCount) {
      return b.nothingToReportCount - a.nothingToReportCount;
    }
    if (b.sampleCount !== a.sampleCount) return b.sampleCount - a.sampleCount;
    return a.taskId.localeCompare(b.taskId);
  });
}

/**
 * Stages an induced candidate as a draft recipe in SQLite. Never auto-adopts.
 */
export const stageInducedRecipeCandidate = Effect.fn("NukoRsi.stageInducedRecipeCandidate")(
  function* (sql: SqlClient.SqlClient, candidate: InducedRecipeCandidate) {
    return yield* proposeRecipe(sql, {
      botThreadId: candidate.botThreadId,
      name: candidate.name,
      description: candidate.description,
      spec: candidate.spec,
      reason: `Trace induction (${candidate.sampleCount} runs, ${Math.round(candidate.nothingToReportRate * 100)}% nothing-to-report)`,
    });
  },
);

interface ShadowRunRow {
  readonly id: string;
  readonly recipe_id: string;
  readonly bot_thread_id: string;
  readonly task_id: string | null;
  readonly occurrence_id: string | null;
  readonly recipe_version: number;
  readonly params_hash?: string | null;
  readonly routine_definition_hash?: string | null;
  readonly predicted_decision: string;
  readonly actual_outcome: string;
  readonly exact_match: number;
  readonly false_suppression: number;
  readonly snapshot_hash: string | null;
  readonly detail: string;
  readonly created_at: string;
}

export const evaluateShadowPromotion = Effect.fn("NukoRsi.evaluateShadowPromotion")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly taskId?: string | undefined;
    readonly recipeVersion?: number | undefined;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly paramsHash?: string | undefined;
    readonly routineDefinitionHash?: string | undefined;
    readonly minConsecutiveMatches?: number | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const paramsHash =
    input.paramsHash ??
    (input.params !== undefined ? computeCanonicalJsonHash(input.params) : undefined);
  const routineDefinitionHash =
    input.routineDefinitionHash ??
    (input.taskId !== undefined ? yield* readRoutineDefinitionHash(sql, input.taskId) : undefined);
  return yield* readShadowPromotionEvaluation(sql, {
    botThreadId: input.botThreadId,
    recipeId: input.recipeId,
    taskId: input.taskId,
    recipeVersion: input.recipeVersion,
    paramsHash,
    routineDefinitionHash,
    minConsecutiveMatches: input.minConsecutiveMatches,
  });
});

/**
 * Records a shadow comparison and evaluates the K >= 5 unique occurrence gate (skipCount >= 1,
 * 0 false suppressions) atomically in one transaction. Never auto-adopts; immediately revokes
 * active recipes and bindings on any false suppression.
 */
export const recordShadowComparison = Effect.fn("NukoRsi.recordShadowComparison")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly recipeVersion?: number | undefined;
    readonly taskId?: string | undefined;
    readonly occurrenceId?: string | undefined;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly paramsHash?: string | undefined;
    readonly routineDefinitionHash?: string | undefined;
    readonly predictedDecision: ShadowPredictedDecision;
    readonly actualOutcome: ShadowActualOutcome;
    readonly snapshotHash?: string | null | undefined;
    readonly detail?: string | undefined;
    readonly minConsecutiveMatches?: number | undefined;
    readonly createdAt?: string | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const taskId = input.taskId?.trim() ?? "";
  const occurrenceId = input.occurrenceId?.trim() ?? "";
  if (taskId === "" || occurrenceId === "") {
    return yield* new NukoRsiError({
      message: "Shadow comparison requires non-empty taskId and occurrenceId.",
    });
  }

  const paramsHash = input.paramsHash ?? computeCanonicalJsonHash(input.params ?? {});
  const routineDefinitionHash =
    input.routineDefinitionHash ?? (yield* readRoutineDefinitionHash(sql, taskId));
  const { exactMatch, falseSuppression } = classifyShadowComparison(
    input.predictedDecision,
    input.actualOutcome,
  );
  const nowIso = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);
  const id = yield* makeCompilerId("shd");

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const recipeRows = yield* sql<{
        readonly id: string;
        readonly current_version: number;
        readonly status: string;
      }>`
        SELECT id, current_version, status FROM nuko_rsi_recipes
        WHERE id = ${input.recipeId} AND bot_thread_id = ${input.botThreadId}
        LIMIT 1
      `;
      const recipeRow = recipeRows[0];
      if (recipeRow === undefined) {
        return yield* new NukoRsiError({
          message: `Recipe "${input.recipeId}" not found for shadow verification.`,
        });
      }

      const recipeVersion = input.recipeVersion ?? recipeRow.current_version;
      const existingRows = yield* sql<ShadowRunRow>`
        SELECT * FROM nuko_rsi_recipe_shadow_runs
        WHERE task_id = ${taskId}
          AND recipe_id = ${input.recipeId}
          AND recipe_version = ${recipeVersion}
          AND occurrence_id = ${occurrenceId}
        LIMIT 1
      `;
      const existing = existingRows[0];
      let targetRunRow: ShadowRunRow;
      if (existing !== undefined) {
        if (
          existing.predicted_decision !== input.predictedDecision ||
          existing.actual_outcome !== input.actualOutcome ||
          (existing.params_hash ?? "") !== paramsHash ||
          (existing.routine_definition_hash ?? "") !== routineDefinitionHash
        ) {
          return yield* new NukoRsiError({
            message: `Shadow comparison for occurrence "${occurrenceId}" already exists with conflicting outcome or scope.`,
          });
        }
        targetRunRow = existing;
      } else {
        yield* sql`
          INSERT INTO nuko_rsi_recipe_shadow_runs (
            id, recipe_id, bot_thread_id, task_id, occurrence_id, recipe_version,
            params_hash, routine_definition_hash,
            predicted_decision, actual_outcome, exact_match, false_suppression,
            snapshot_hash, detail, created_at
          ) VALUES (
            ${id},
            ${input.recipeId},
            ${input.botThreadId},
            ${taskId},
            ${occurrenceId},
            ${recipeVersion},
            ${paramsHash},
            ${routineDefinitionHash},
            ${input.predictedDecision},
            ${input.actualOutcome},
            ${exactMatch ? 1 : 0},
            ${falseSuppression ? 1 : 0},
            ${input.snapshotHash ?? null},
            ${(input.detail ?? "").slice(0, 320)},
            ${nowIso}
          )
        `;
        const inserted = yield* sql<ShadowRunRow>`
          SELECT * FROM nuko_rsi_recipe_shadow_runs WHERE id = ${id} LIMIT 1
        `;
        targetRunRow = inserted[0]!;
      }

      const evaluation = yield* readShadowPromotionEvaluation(sql, {
        botThreadId: input.botThreadId,
        recipeId: input.recipeId,
        taskId,
        recipeVersion,
        paramsHash,
        routineDefinitionHash,
        minConsecutiveMatches: input.minConsecutiveMatches,
      });

      if (recipeVersion === recipeRow.current_version) {
        if (evaluation.state === "rejected") {
          // On any false suppression: demote tested -> draft, atomically revoke adopted -> invalidated,
          // and disable all active pre-check bindings for this recipe in the same transaction.
          const nextStatus: RsiRecipeStatus =
            recipeRow.status === "adopted"
              ? "invalidated"
              : recipeRow.status === "tested"
                ? "draft"
                : (recipeRow.status as RsiRecipeStatus);
          yield* sql`
            UPDATE nuko_rsi_recipes
            SET status = ${nextStatus},
                last_outcome = 'shadow_rejected',
                shadow_rejected_version = ${recipeRow.current_version},
                updated_at = ${nowIso}
            WHERE id = ${recipeRow.id}
              AND current_version = ${recipeRow.current_version}
          `;
          yield* disablePreCheckBindingsForRecipe(sql, {
            botThreadId: input.botThreadId,
            recipeId: recipeRow.id,
            nowIso,
          });
        } else if (evaluation.state === "promotion_ready" && recipeRow.status !== "adopted") {
          // Mark promotion_ready for review/adoption; NEVER auto-adopt without explicit authorization.
          yield* sql`
            UPDATE nuko_rsi_recipes
            SET last_outcome = 'promotion_ready',
                updated_at = ${nowIso}
            WHERE id = ${recipeRow.id}
              AND current_version = ${recipeRow.current_version}
          `;
        }
      }

      return {
        run: shadowRunFromRow(targetRunRow),
        evaluation,
      };
    }),
  );
});

/**
 * Runs a candidate recipe in shadow alongside a live LLM routine run (without mutating
 * live recipe snapshots or avoided-work rows) and records the shadow equivalence result.
 */
export const runShadowVerificationStep = Effect.fn("NukoRsi.runShadowVerificationStep")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly taskId?: string | undefined;
    readonly occurrenceId?: string | undefined;
    readonly executor: RecipeStepExecutor;
    readonly runtimeParams?: Readonly<Record<string, unknown>> | undefined;
    readonly previousStepHashes: Readonly<Record<string, string>> | null;
    readonly actualOutcome: ShadowActualOutcome;
    readonly timeoutMs?: number | undefined;
    readonly minConsecutiveMatches?: number | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const rows = yield* sql<{
    readonly id: string;
    readonly current_version: number;
    readonly spec_json: string;
  }>`
    SELECT id, current_version, spec_json FROM nuko_rsi_recipes
    WHERE id = ${input.recipeId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({
      message: `Recipe "${input.recipeId}" not found for shadow verification.`,
    });
  }
  const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }

  const snapshotEval = yield* evaluateRecipePreCheckSnapshot({
    botThreadId: input.botThreadId,
    spec: validated.spec,
    executor: input.executor,
    runtimeParams: input.runtimeParams,
    previousStepHashes: input.previousStepHashes,
    timeoutMs: input.timeoutMs,
  });

  const detail =
    snapshotEval.decision === "skip"
      ? snapshotEval.predicateSummary
      : snapshotEval.decision === "run_llm"
        ? snapshotEval.predicateSummary
        : snapshotEval.reason;

  const paramsHash = computeCanonicalJsonHash(input.runtimeParams ?? {});
  const recorded = yield* recordShadowComparison(sql, {
    botThreadId: input.botThreadId,
    recipeId: row.id,
    recipeVersion: row.current_version,
    taskId: input.taskId,
    occurrenceId: input.occurrenceId,
    paramsHash,
    predictedDecision: snapshotEval.decision,
    actualOutcome: input.actualOutcome,
    snapshotHash: snapshotEval.decision === "fallback_llm" ? null : snapshotEval.snapshotHash,
    detail,
    minConsecutiveMatches: input.minConsecutiveMatches,
  });

  return {
    predictedDecision: snapshotEval.decision,
    stepHashes: snapshotEval.decision === "fallback_llm" ? null : snapshotEval.stepHashes,
    snapshotHash: snapshotEval.decision === "fallback_llm" ? null : snapshotEval.snapshotHash,
    run: recorded.run,
    evaluation: recorded.evaluation,
  };
});

/**
 * Harvests settled routine execution traces from SQLite (`nuko_routine_runs` joined with
 * `orchestration_v2_projection_turn_items`) when those tables exist.
 */
export const harvestRoutineExecutionTraces = Effect.fn("NukoRsi.harvestRoutineExecutionTraces")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly windowHours?: number | undefined;
      readonly limit?: number | undefined;
    },
  ) {
    const windowHours = Math.max(1, Math.round(input.windowHours ?? 336));
    const limit = Math.min(200, Math.max(1, Math.round(input.limit ?? 100)));
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const sinceIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs - windowHours * 3_600_000));

    const tables = new Set(
      (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'nuko_routines',
            'nuko_routine_runs',
            'orchestration_v2_projection_turn_items',
            'scheduled_tasks',
            'nuko_morning_brief',
            'nuko_voice_check'
          )
      `).map((r) => r.name),
    );
    if (
      !tables.has("nuko_routines") ||
      !tables.has("nuko_routine_runs") ||
      !tables.has("orchestration_v2_projection_turn_items")
    ) {
      return [];
    }

    const hasScheduledTasks = tables.has("scheduled_tasks");
    const hasBrief = tables.has("nuko_morning_brief");
    const hasVoice = tables.has("nuko_voice_check");

    const harvestQuerySql = `
      SELECT
        rr.occurrence_id,
        rr.task_id,
        ${hasScheduledTasks ? "st.title" : "NULL"} AS title,
        rr.thread_id,
        rr.result_kind,
        rr.started_at
      FROM nuko_routine_runs AS rr
      INNER JOIN nuko_routines AS r ON r.task_id = rr.task_id
      ${hasScheduledTasks ? "LEFT JOIN scheduled_tasks AS st ON st.task_id = rr.task_id" : ""}
      WHERE r.bot_thread_id = ?
        AND r.kind IS NULL
        AND rr.state = 'settled'
        AND rr.thread_id IS NOT NULL
        AND rr.started_at >= ?
        ${hasBrief ? "AND NOT EXISTS (SELECT 1 FROM nuko_morning_brief AS mb WHERE mb.task_id = rr.task_id)" : ""}
        ${hasVoice ? "AND NOT EXISTS (SELECT 1 FROM nuko_voice_check AS vc WHERE vc.task_id = rr.task_id)" : ""}
      ORDER BY rr.started_at DESC
      LIMIT ?
    `;

    const runRows = yield* sql.unsafe<{
      readonly occurrence_id: string;
      readonly task_id: string;
      readonly title: string | null;
      readonly thread_id: string;
      readonly result_kind: string | null;
      readonly started_at: string;
    }>(harvestQuerySql, [input.botThreadId, sinceIso, limit]);

    const traces: Array<RoutineExecutionTrace> = [];
    for (const runRow of runRows) {
      const itemRows = yield* sql<{
        readonly type: string;
        readonly status: string;
        readonly payload_json: string;
      }>`
        SELECT type, status, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${runRow.thread_id}
        ORDER BY ordinal ASC, rowid ASC
      `;
      const toolCalls: Array<TraceToolCall> = [];
      for (const item of itemRows) {
        if (BENIGN_NARRATIVE_TURN_ITEM_TYPES.has(item.type)) {
          continue;
        }
        if (item.type !== "dynamic_tool" || DISQUALIFYING_TURN_ITEM_TYPES.has(item.type)) {
          toolCalls.push({
            toolName: item.type,
            ok: false,
            readOnly: false,
          });
          continue;
        }
        if (holdsSecret(item.payload_json) || maskSecretsIn(item.payload_json).masked > 0) {
          toolCalls.push({
            toolName: "secret_withheld",
            ok: false,
            readOnly: false,
          });
          continue;
        }
        if (containsPii(item.payload_json)) {
          toolCalls.push({
            toolName: "pii_withheld",
            ok: false,
            readOnly: false,
          });
          continue;
        }
        const payload = parseRsiJsonObject(item.payload_json) ?? {};
        const toolName =
          typeof payload["toolName"] === "string"
            ? payload["toolName"]
            : typeof payload["name"] === "string"
              ? payload["name"]
              : "unknown_tool";
        const rawArgs = payload["arguments"] ?? payload["params"] ?? payload["input"];
        const params =
          rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Readonly<Record<string, unknown>>)
            : undefined;
        if (params !== undefined && valueContainsSecret(params)) {
          toolCalls.push({
            toolName: "secret_withheld",
            ok: false,
            readOnly: false,
          });
          continue;
        }
        if (params !== undefined && valueContainsPii(params)) {
          toolCalls.push({
            toolName: "pii_withheld",
            ok: false,
            readOnly: false,
          });
          continue;
        }
        toolCalls.push({
          toolName,
          ...(params === undefined ? {} : { params }),
          ok: item.status === "completed",
        });
      }
      const outcome: RoutineTraceOutcome =
        runRow.result_kind === "nothing"
          ? "nothing_to_report"
          : runRow.result_kind === "failed"
            ? "failed"
            : "actionable";
      const safeRoutineTitle =
        runRow.title !== null && !holdsSecret(runRow.title) && !containsPii(runRow.title)
          ? maskSecretsIn(runRow.title).text
          : null;
      traces.push({
        botThreadId: input.botThreadId,
        taskId: runRow.task_id,
        ...(safeRoutineTitle === null ? {} : { routineTitle: safeRoutineTitle }),
        occurrenceId: runRow.occurrence_id,
        outcome,
        toolCalls,
        createdAt: runRow.started_at,
      });
    }
    return traces;
  },
);
