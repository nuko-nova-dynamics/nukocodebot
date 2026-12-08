// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses SHA-256 for canonical recipe snapshot hashing.
import * as NodeCrypto from "node:crypto";

import {
  NukoRsiError,
  type RsiRecipeStatus,
  type RsiRecipeSummary,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { FileReadParameters, validateFileReadParams } from "../fileRead/params.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import {
  encodeRsiJson,
  ensureRsiTables,
  parseRsiJsonObject,
  recordAvoidedWorkRow,
} from "./store.ts";

export type RecipeStepKind =
  | "bot_memory_read"
  | "knowledge_search"
  | "file_read"
  | "project_snapshot";

export interface RecipeStepSpec {
  readonly id: string;
  readonly kind: RecipeStepKind;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  readonly project?: ReadonlyArray<string> | undefined;
  readonly filterContains?: string | undefined;
  readonly maxChars?: number | undefined;
}

export interface RecipeSpec {
  readonly steps: ReadonlyArray<RecipeStepSpec>;
  readonly expectedStepIds?: ReadonlyArray<string> | undefined;
}

export interface RecipeStepExecutor {
  readonly executeStep: (
    botThreadId: ThreadId,
    step: RecipeStepSpec,
  ) => Effect.Effect<unknown, NukoRsiError>;
}

const VALID_STEP_KINDS: ReadonlySet<string> = new Set<RecipeStepKind>([
  "bot_memory_read",
  "knowledge_search",
  "file_read",
  "project_snapshot",
]);
const STEP_ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/u;
const MAX_STEPS = 8;
const DEFAULT_STEP_MAX_CHARS = 2_000;
const MAX_STEP_MAX_CHARS = 4_000;
const MAX_TOTAL_OUTPUT_CHARS = 12_000;
const MAX_REDACTION_DEPTH = 6;
const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);
const TEST_PASSED_SUMMARY = "Fixture dry-run passed.";

const decodeFileReadParamsSync = Schema.decodeUnknownOption(FileReadParameters);

const makeId = (prefix: string) =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.map((uuid) => `${prefix}-${uuid.replaceAll("-", "").slice(0, 12)}`),
  );

const canonicalizeValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      if (RESERVED_OBJECT_KEYS.has(key)) continue;
      out[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
};

const canonicalSnapshotHash = (value: unknown): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(canonicalizeValue(value)))
    .digest("hex");

const maskValueSecrets = (value: unknown, depth = 0): unknown => {
  if (typeof value === "string") return maskSecretsIn(value).text;
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (depth >= MAX_REDACTION_DEPTH) {
    return "[omitted: max redaction depth exceeded]";
  }
  if (Array.isArray(value)) return value.map((item) => maskValueSecrets(item, depth + 1));
  if (typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (RESERVED_OBJECT_KEYS.has(key)) continue;
      out[key] = maskValueSecrets((value as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  }
  return "[omitted: unsupported value]";
};

const parseSafeDotPath = (dotPath: string): ReadonlyArray<string> | null => {
  const segments = dotPath
    .split(".")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (RESERVED_OBJECT_KEYS.has(segment)) return null;
  }
  return segments;
};

const ARRAY_INDEX_SEGMENT_PATTERN = /^(?:0|[1-9]\d*)$/u;

const readDotPath = (value: unknown, dotPath: string): unknown => {
  const segments = parseSafeDotPath(dotPath);
  if (segments === null) return undefined;
  let cursor: unknown = value;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      if (!ARRAY_INDEX_SEGMENT_PATTERN.test(segment)) return undefined;
      const idx = Number(segment);
      if (!Number.isSafeInteger(idx) || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else if (typeof cursor === "object") {
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined;
      cursor = (cursor as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return cursor;
};

const applyProjectionAndFilter = (
  raw: unknown,
  step: RecipeStepSpec,
): { readonly value: unknown; readonly missingProjections: ReadonlyArray<string> } => {
  let value = maskValueSecrets(raw);
  const missingProjections: Array<string> = [];

  if (step.project !== undefined && step.project.length > 0) {
    const projected = Object.create(null) as Record<string, unknown>;
    for (const path of step.project) {
      if (RESERVED_OBJECT_KEYS.has(path) || parseSafeDotPath(path) === null) continue;
      const hit = readDotPath(value, path);
      if (hit !== undefined) {
        projected[path] = hit;
      } else {
        missingProjections.push(`${step.id}.${path}`);
      }
    }
    value = projected;
  }

  const needle = step.filterContains?.trim().toLowerCase();
  if (needle !== undefined && needle.length > 0) {
    if (Array.isArray(value)) {
      value = value.filter((item) => JSON.stringify(item).toLowerCase().includes(needle));
    } else if (typeof value === "string") {
      value = value
        .split(/\r?\n/u)
        .filter((line) => line.toLowerCase().includes(needle))
        .join("\n");
    } else if (value !== null && typeof value === "object") {
      const filtered = Object.create(null) as Record<string, unknown>;
      for (const k of Object.keys(value as Record<string, unknown>)) {
        if (RESERVED_OBJECT_KEYS.has(k)) continue;
        const v = (value as Record<string, unknown>)[k];
        if (Array.isArray(v)) {
          filtered[k] = v.filter((item) => JSON.stringify(item).toLowerCase().includes(needle));
        } else if (
          k.toLowerCase().includes(needle) ||
          JSON.stringify(v).toLowerCase().includes(needle)
        ) {
          filtered[k] = v;
        }
      }
      value = filtered;
    }
  }

  return { value, missingProjections };
};

const fitTruncatedPreview = (serialized: string, maxSerializedChars: number): unknown => {
  const minimal = { truncated: true, totalChars: serialized.length };
  if (JSON.stringify(minimal).length > maxSerializedChars) {
    return { truncated: true };
  }
  let lo = 0;
  let hi = Math.min(serialized.length, maxSerializedChars);
  let best: unknown = minimal;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = {
      truncated: true,
      totalChars: serialized.length,
      preview: `${serialized.slice(0, mid).toWellFormed()}…`,
    };
    if (JSON.stringify(candidate).length <= maxSerializedChars) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
};

const clipStepOutput = (value: unknown, step: RecipeStepSpec): unknown => {
  const maxChars = Math.min(
    MAX_STEP_MAX_CHARS,
    Math.max(100, Math.round(step.maxChars ?? DEFAULT_STEP_MAX_CHARS)),
  );
  const serialized = JSON.stringify(value) ?? "";
  if (serialized.length <= maxChars) return value;
  return fitTruncatedPreview(serialized, maxChars);
};

export function validateRecipeSpec(
  raw: unknown,
):
  | { readonly ok: true; readonly spec: RecipeSpec }
  | { readonly ok: false; readonly reason: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      reason: "Recipe spec must be a JSON object with a non-empty `steps` array.",
    };
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj["steps"]) || obj["steps"].length === 0) {
    return { ok: false, reason: "Recipe spec requires 1 to 8 declarative steps." };
  }
  if (obj["steps"].length > MAX_STEPS) {
    return { ok: false, reason: `Recipe spec allows at most ${MAX_STEPS} steps.` };
  }

  const seenIds = new Set<string>();
  const steps: Array<RecipeStepSpec> = [];
  for (const item of obj["steps"]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, reason: "Each recipe step must be an object." };
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
    if (!STEP_ID_PATTERN.test(id)) {
      return {
        ok: false,
        reason: `Invalid step id "${id}". Use 1-40 alphanumeric/underscore/dash chars.`,
      };
    }
    if (RESERVED_OBJECT_KEYS.has(id)) {
      return {
        ok: false,
        reason: `Step id "${id}" is reserved.`,
      };
    }
    if (seenIds.has(id)) {
      return { ok: false, reason: `Duplicate step id "${id}".` };
    }
    seenIds.add(id);

    const kind = typeof rec["kind"] === "string" ? rec["kind"].trim() : "";
    if (!VALID_STEP_KINDS.has(kind)) {
      return {
        ok: false,
        reason: `Unsupported step kind "${kind}". Allowed read-only kinds: bot_memory_read, knowledge_search, file_read, project_snapshot.`,
      };
    }

    const params =
      rec["params"] !== undefined &&
      rec["params"] !== null &&
      typeof rec["params"] === "object" &&
      !Array.isArray(rec["params"])
        ? (rec["params"] as Readonly<Record<string, unknown>>)
        : undefined;
    if (kind === "file_read") {
      const decoded = decodeFileReadParamsSync(params ?? {});
      if (decoded._tag === "None") {
        return {
          ok: false,
          reason: `Step "${id}" has invalid file_read params (must satisfy file-read path, integer, and byte limits).`,
        };
      }
      const paramProblem = validateFileReadParams(decoded.value, {
        allowRemotePathSyntax: decoded.value.environmentId !== undefined,
      });
      if (paramProblem !== undefined) {
        return {
          ok: false,
          reason: `Step "${id}" has invalid file_read params: ${paramProblem}`,
        };
      }
    }
    let project: ReadonlyArray<string> | undefined;
    if (rec["project"] !== undefined) {
      if (!Array.isArray(rec["project"])) {
        return { ok: false, reason: `Step "${id}" \`project\` must be an array of dot paths.` };
      }
      if (rec["project"].length > 16) {
        return { ok: false, reason: `Step "${id}" allows at most 16 projection paths.` };
      }
      const parsedProject: Array<string> = [];
      for (const rawPath of rec["project"]) {
        if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
          return {
            ok: false,
            reason: `Step "${id}" contains an empty or non-string projection path.`,
          };
        }
        const trimmed = rawPath.trim();
        if (RESERVED_OBJECT_KEYS.has(trimmed) || parseSafeDotPath(trimmed) === null) {
          return {
            ok: false,
            reason: `Step "${id}" contains reserved or invalid projection path "${trimmed}".`,
          };
        }
        parsedProject.push(trimmed);
      }
      project = parsedProject;
    }
    const filterContains =
      typeof rec["filterContains"] === "string" && rec["filterContains"].trim().length > 0
        ? rec["filterContains"].trim().slice(0, 160)
        : undefined;
    const maxChars =
      typeof rec["maxChars"] === "number" && Number.isFinite(rec["maxChars"])
        ? Math.min(MAX_STEP_MAX_CHARS, Math.max(100, Math.round(rec["maxChars"])))
        : undefined;

    steps.push({
      id,
      kind: kind as RecipeStepKind,
      ...(params === undefined ? {} : { params }),
      ...(project === undefined || project.length === 0 ? {} : { project }),
      ...(filterContains === undefined ? {} : { filterContains }),
      ...(maxChars === undefined ? {} : { maxChars }),
    });
  }

  let expectedStepIds: ReadonlyArray<string> | undefined;
  if (obj["expectedStepIds"] !== undefined) {
    if (!Array.isArray(obj["expectedStepIds"])) {
      return { ok: false, reason: "expectedStepIds must be an array of defined step IDs." };
    }
    const parsedExpected: Array<string> = [];
    for (const rawId of obj["expectedStepIds"]) {
      if (typeof rawId !== "string" || !seenIds.has(rawId)) {
        return {
          ok: false,
          reason: `Unknown expectedStepId "${String(rawId)}" not found in recipe steps.`,
        };
      }
      parsedExpected.push(rawId);
    }
    expectedStepIds = parsedExpected;
  }

  return {
    ok: true,
    spec: {
      steps,
      ...(expectedStepIds === undefined || expectedStepIds.length === 0 ? {} : { expectedStepIds }),
    },
  };
}

function extractPreviousStepHashes(
  previous: Readonly<Record<string, unknown>> | null,
): Readonly<Record<string, string>> | null {
  if (previous === null) return null;
  const nested = previous["stepHashes"];
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    const out = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(nested as Record<string, unknown>)) {
      if (RESERVED_OBJECT_KEYS.has(key)) continue;
      const val = (nested as Record<string, unknown>)[key];
      if (typeof val === "string") out[key] = val;
    }
    return out;
  }
  const legacy = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(previous)) {
    if (RESERVED_OBJECT_KEYS.has(key)) continue;
    legacy[key] = canonicalSnapshotHash(previous[key]);
  }
  return legacy;
}

const fitResultsToBudget = (
  stepIds: ReadonlyArray<string>,
  fullResults: Readonly<Record<string, unknown>>,
  stepById: ReadonlyMap<string, RecipeStepSpec>,
): { readonly results: Readonly<Record<string, unknown>>; readonly totalChars: number } => {
  const safeIds = stepIds.filter((stepId) => !RESERVED_OBJECT_KEYS.has(stepId));
  if (safeIds.length === 0) return { results: {}, totalChars: 2 };

  const entries = safeIds.map((stepId) => {
    const hasCurrent = Object.prototype.hasOwnProperty.call(fullResults, stepId);
    const step = stepById.get(stepId);
    const stepCap =
      step !== undefined
        ? Math.min(
            MAX_STEP_MAX_CHARS,
            Math.max(100, Math.round(step.maxChars ?? DEFAULT_STEP_MAX_CHARS)),
          )
        : MAX_STEP_MAX_CHARS;
    const rawValue = hasCurrent ? fullResults[stepId] : null;
    const rawSerialized = encodeRsiJson(rawValue);
    const candidate = hasCurrent
      ? step !== undefined
        ? clipStepOutput(rawValue, step)
        : rawValue
      : null;
    const serialized = encodeRsiJson(candidate);
    return { stepId, hasCurrent, stepCap, rawSerialized, candidate, serialized };
  });

  // Fast path: all clipped candidates fit within MAX_TOTAL_OUTPUT_CHARS.
  const fullMap = Object.create(null) as Record<string, unknown>;
  for (const entry of entries) fullMap[entry.stepId] = entry.candidate;
  const fullChars = encodeRsiJson(fullMap).length;
  if (fullChars <= MAX_TOTAL_OUTPUT_CHARS) {
    return { results: fullMap, totalChars: fullChars };
  }

  // Water-filling allocation: every step (up to MAX_STEPS = 8) receives a fair share so no
  // changed step is silently omitted, while smaller steps retain their full unclipped value.
  let totalOverhead = 2; // "{}"
  for (let i = 0; i < entries.length; i += 1) {
    totalOverhead += encodeRsiJson(entries[i]!.stepId).length + (i > 0 ? 2 : 1);
  }
  let remainingBudget = Math.max(0, MAX_TOTAL_OUTPUT_CHARS - totalOverhead);
  const assigned = new Map<string, unknown>();
  let unassigned = [...entries];

  let progress = true;
  while (progress && unassigned.length > 0) {
    progress = false;
    const fairShare = Math.floor(remainingBudget / unassigned.length);
    const stillOversized: typeof unassigned = [];
    for (const entry of unassigned) {
      if (entry.serialized.length <= fairShare) {
        assigned.set(entry.stepId, entry.candidate);
        remainingBudget = Math.max(0, remainingBudget - entry.serialized.length);
        progress = true;
      } else {
        stillOversized.push(entry);
      }
    }
    unassigned = stillOversized;
  }

  for (let i = 0; i < unassigned.length; i += 1) {
    const entry = unassigned[i]!;
    const remainingCount = unassigned.length - i;
    const share = Math.floor(remainingBudget / remainingCount);
    const targetBudget = Math.min(entry.stepCap, Math.max(18, share));
    // Fit the original serialized value directly so large outputs are never double-truncated.
    const fitted = entry.hasCurrent
      ? entry.rawSerialized.length <= targetBudget
        ? entry.candidate
        : fitTruncatedPreview(entry.rawSerialized, targetBudget)
      : null;
    const fittedChars = encodeRsiJson(fitted).length;
    assigned.set(entry.stepId, fitted);
    remainingBudget = Math.max(0, remainingBudget - fittedChars);
  }

  const results = Object.create(null) as Record<string, unknown>;
  for (const entry of entries) {
    results[entry.stepId] = assigned.get(entry.stepId);
  }
  return { results, totalChars: encodeRsiJson(results).length };
};

function diffRecipeSnapshots(
  previousHashes: Readonly<Record<string, string>> | null,
  currentHashes: Readonly<Record<string, string>>,
  fullResults: Readonly<Record<string, unknown>>,
  stepById: ReadonlyMap<string, RecipeStepSpec>,
): {
  readonly unchanged: boolean;
  readonly changedStepIds: ReadonlyArray<string>;
  readonly unchangedStepIds: ReadonlyArray<string>;
  readonly delta: Readonly<Record<string, unknown>>;
} {
  if (previousHashes === null) {
    const keys = Object.keys(currentHashes);
    return {
      unchanged: false,
      changedStepIds: keys,
      unchangedStepIds: [],
      delta: fitResultsToBudget(keys, fullResults, stepById).results,
    };
  }
  const changedStepIds: Array<string> = [];
  const unchangedStepIds: Array<string> = [];
  const allKeys = new Set([...Object.keys(previousHashes), ...Object.keys(currentHashes)]);
  for (const key of allKeys) {
    if (RESERVED_OBJECT_KEYS.has(key)) continue;
    const prevHash = Object.prototype.hasOwnProperty.call(previousHashes, key)
      ? previousHashes[key]
      : null;
    const currHash = Object.prototype.hasOwnProperty.call(currentHashes, key)
      ? currentHashes[key]
      : null;
    if (prevHash === currHash) {
      unchangedStepIds.push(key);
    } else {
      changedStepIds.push(key);
    }
  }
  return {
    unchanged: changedStepIds.length === 0,
    changedStepIds,
    unchangedStepIds,
    delta:
      changedStepIds.length === 0
        ? {}
        : fitResultsToBudget(changedStepIds, fullResults, stepById).results,
  };
}

const executeSteps = Effect.fn("NukoRsi.executeRecipeSteps")(function* (
  botThreadId: ThreadId,
  steps: ReadonlyArray<RecipeStepSpec>,
  executor: RecipeStepExecutor,
) {
  const fullResults = Object.create(null) as Record<string, unknown>;
  const stepHashes = Object.create(null) as Record<string, string>;
  const stepById = new Map<string, RecipeStepSpec>();
  const missingProjections: Array<string> = [];
  for (const step of steps) {
    stepById.set(step.id, step);
    const raw = yield* executor.executeStep(botThreadId, step);
    const projected = applyProjectionAndFilter(raw, step);
    fullResults[step.id] = projected.value;
    stepHashes[step.id] = canonicalSnapshotHash(projected.value);
    for (const missing of projected.missingProjections) {
      missingProjections.push(missing);
    }
  }
  const { results, totalChars } = fitResultsToBudget(
    steps.map((step) => step.id),
    fullResults,
    stepById,
  );
  const snapshotHash = canonicalSnapshotHash(stepHashes);
  return {
    results,
    fullResults,
    stepHashes,
    stepById,
    missingProjections,
    snapshotHash,
    totalChars,
  };
});

interface RecipeRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly name: string;
  readonly description: string;
  readonly status: string;
  readonly current_version: number;
  readonly spec_json: string;
  readonly last_snapshot_hash: string | null;
  readonly last_snapshot_json: string | null;
  readonly run_count: number;
  readonly unchanged_count: number;
  readonly estimated_tokens_saved: number;
  readonly last_run_at: string | null;
  readonly last_outcome: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const summaryFromRow = (row: RecipeRow): RsiRecipeSummary => {
  const parsed = parseRsiJsonObject(row.spec_json);
  const stepCount = Array.isArray(parsed?.["steps"]) ? parsed["steps"].length : 0;
  return {
    id: row.id,
    botThreadId: row.bot_thread_id as ThreadId,
    name: row.name,
    description: row.description,
    status: row.status as RsiRecipeStatus,
    version: row.current_version,
    stepCount,
    runCount: row.run_count,
    unchangedCount: row.unchanged_count,
    estimatedTokensSaved: row.estimated_tokens_saved,
    lastRunAt: row.last_run_at,
    lastOutcome: row.last_outcome,
    updatedAt: row.updated_at,
  };
};

const loadRecipeRow = Effect.fn("NukoRsi.loadRecipeRow")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  recipeId: string,
) {
  const rows = yield* sql<RecipeRow>`
    SELECT * FROM nuko_rsi_recipes
    WHERE id = ${recipeId} AND bot_thread_id = ${botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) {
    return yield* new NukoRsiError({ message: `Recipe "${recipeId}" not found for this Bot.` });
  }
  return row;
});

export const proposeRecipe = Effect.fn("NukoRsi.proposeRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId?: string | undefined;
    readonly name: string;
    readonly description: string;
    readonly spec: unknown;
    readonly reason?: string | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const validated = validateRecipeSpec(input.spec);
  if (!validated.ok) {
    return yield* new NukoRsiError({ message: validated.reason });
  }
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const specJson = encodeRsiJson(validated.spec);

  if (input.recipeId !== undefined) {
    const existing = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
    const versionId = yield* makeId("rv");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const live = yield* loadRecipeRow(sql, input.botThreadId, existing.id);
        const maxRows = yield* sql<{ readonly max_version: number | null }>`
          SELECT MAX(version) AS max_version
          FROM nuko_rsi_recipe_versions
          WHERE recipe_id = ${live.id}
        `;
        const maxStoredVersion = maxRows[0]?.max_version ?? live.current_version;
        const nextVersion = Math.max(live.current_version, maxStoredVersion) + 1;
        yield* sql`
          INSERT INTO nuko_rsi_recipe_versions (id, recipe_id, version, spec_json, reason, created_at)
          VALUES (${versionId}, ${live.id}, ${nextVersion}, ${specJson}, ${(input.reason ?? "Updated recipe spec").slice(0, 320)}, ${nowIso})
        `;
        yield* sql`
          UPDATE nuko_rsi_recipes
          SET name = ${input.name.slice(0, 160)},
              description = ${input.description.slice(0, 1_000)},
              status = 'draft',
              current_version = ${nextVersion},
              spec_json = ${specJson},
              last_snapshot_hash = NULL,
              last_snapshot_json = NULL,
              updated_at = ${nowIso}
          WHERE id = ${live.id}
        `;
      }),
    );
    const updated = yield* loadRecipeRow(sql, input.botThreadId, existing.id);
    return summaryFromRow(updated);
  }

  const id = yield* makeId("rcp");
  const versionId = yield* makeId("rv");
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO nuko_rsi_recipes (
          id, bot_thread_id, name, description, status, current_version, spec_json,
          run_count, unchanged_count, estimated_tokens_saved, created_at, updated_at
        ) VALUES (
          ${id}, ${input.botThreadId}, ${input.name.slice(0, 160)},
          ${input.description.slice(0, 1_000)}, 'draft', 1, ${specJson},
          0, 0, 0, ${nowIso}, ${nowIso}
        )
      `;
      yield* sql`
        INSERT INTO nuko_rsi_recipe_versions (id, recipe_id, version, spec_json, reason, created_at)
        VALUES (${versionId}, ${id}, 1, ${specJson}, ${(input.reason ?? "Initial recipe draft").slice(0, 320)}, ${nowIso})
      `;
    }),
  );
  const created = yield* loadRecipeRow(sql, input.botThreadId, id);
  return summaryFromRow(created);
});

export const testRecipe = Effect.fn("NukoRsi.testRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly executor: RecipeStepExecutor;
  },
) {
  yield* ensureRsiTables(sql);
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const startedMs = yield* Clock.currentTimeMillis;
  const execExit = yield* Effect.exit(
    executeSteps(input.botThreadId, validated.spec.steps, input.executor),
  );
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  if (execExit._tag === "Failure") {
    const errMsg =
      Cause.prettyErrors(execExit.cause)[0]?.message ?? "Recipe step execution failed.";
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const runId = yield* makeId("rrun");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
        const stale =
          live.current_version !== row.current_version ||
          live.status !== row.status ||
          live.spec_json !== row.spec_json;
        yield* sql`
          INSERT INTO nuko_rsi_recipe_runs (
            id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
            diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
          ) VALUES (
            ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'test', 0,
            '', ${
              stale
                ? `Superseded test run for v${row.current_version} (current is v${live.current_version} ${live.status}).`
                : `Test execution failed: ${errMsg}`.slice(0, 320)
            },
            0, 0, ${durationMs}, ${nowIso}
          )
        `;
        if (stale) return;
        const nextStatus: RsiRecipeStatus =
          live.status === "tested" ? "draft" : (live.status as RsiRecipeStatus);
        yield* sql`
          UPDATE nuko_rsi_recipes
          SET status = ${nextStatus},
              last_outcome = 'test_failed',
              updated_at = ${nowIso}
          WHERE id = ${row.id}
            AND current_version = ${row.current_version}
            AND status = ${row.status}
        `;
      }),
    );
    return yield* Effect.failCause(execExit.cause);
  }
  const { results, fullResults, missingProjections, snapshotHash, totalChars } = execExit.value;
  const stepById = new Map(validated.spec.steps.map((step) => [step.id, step]));
  const missingSet = new Set<string>(missingProjections);
  for (const stepId of validated.spec.expectedStepIds ?? []) {
    const fullVal = fullResults[stepId];
    if (fullVal === undefined || fullVal === null) {
      missingSet.add(stepId);
      continue;
    }
    const step = stepById.get(stepId);
    if (step?.project !== undefined && step.project.length > 0) {
      if (typeof fullVal !== "object" || Array.isArray(fullVal)) {
        missingSet.add(stepId);
      } else {
        for (const path of step.project) {
          if (!Object.prototype.hasOwnProperty.call(fullVal, path)) {
            missingSet.add(`${stepId}.${path}`);
          }
        }
      }
    }
  }
  const missingExpected = [...missingSet];
  const passed = missingExpected.length === 0;
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const runId = yield* makeId("rrun");
  const testOutcome = yield* sql.withTransaction(
    Effect.gen(function* () {
      const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
      const stale =
        live.current_version !== row.current_version ||
        live.status !== row.status ||
        live.spec_json !== row.spec_json;
      yield* sql`
        INSERT INTO nuko_rsi_recipe_runs (
          id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
          diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
        ) VALUES (
          ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'test', 0,
          ${snapshotHash}, ${
            stale
              ? `Superseded test run for v${row.current_version} (current is v${live.current_version} ${live.status}).`
              : passed
                ? TEST_PASSED_SUMMARY
                : `Missing expected steps: ${missingExpected.join(", ")}`
          },
          ${totalChars}, 0, ${durationMs}, ${nowIso}
        )
      `;
      if (stale) {
        return {
          superseded: true,
          currentVersion: live.current_version,
          status: live.status as RsiRecipeStatus,
        };
      }
      const nextStatus: RsiRecipeStatus = passed
        ? live.status === "draft"
          ? "tested"
          : (live.status as RsiRecipeStatus)
        : live.status === "tested"
          ? "draft"
          : (live.status as RsiRecipeStatus);
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET status = ${nextStatus},
            last_outcome = ${passed ? "test_passed" : "test_failed"},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
          AND current_version = ${row.current_version}
          AND status = ${row.status}
      `;
      return {
        superseded: false,
        currentVersion: row.current_version,
        status: nextStatus,
      };
    }),
  );

  return {
    passed: passed && !testOutcome.superseded,
    superseded: testOutcome.superseded,
    currentVersion: testOutcome.currentVersion,
    recipeId: row.id,
    version: row.current_version,
    status: testOutcome.status,
    snapshotHash,
    outputChars: totalChars,
    durationMs,
    missingExpected,
    results,
  };
});

export const adoptRecipe = Effect.fn("NukoRsi.adoptRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
  },
) {
  yield* ensureRsiTables(sql);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
      if (row.status === "draft" || row.status === "invalidated") {
        return yield* new NukoRsiError({
          message: `Recipe "${row.id}" (${row.status}) cannot be adopted until a current revision passes action="test".`,
        });
      }
      const latestTest = yield* sql<{ readonly diff_summary: string }>`
        SELECT diff_summary
        FROM nuko_rsi_recipe_runs
        WHERE recipe_id = ${row.id}
          AND bot_thread_id = ${input.botThreadId}
          AND version = ${row.current_version}
          AND mode = 'test'
          AND diff_summary NOT LIKE 'Superseded test run%'
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `;
      if (latestTest[0]?.diff_summary !== TEST_PASSED_SUMMARY) {
        return yield* new NukoRsiError({
          message: `Recipe "${row.id}" v${row.current_version} requires a passing latest test run before adoption.`,
        });
      }
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET status = 'adopted',
            last_outcome = 'adopted',
            updated_at = ${nowIso}
        WHERE id = ${row.id}
          AND current_version = ${row.current_version}
          AND status = ${row.status}
      `;
    }),
  );
  return summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, input.recipeId));
});

export const runRecipe = Effect.fn("NukoRsi.runRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly executor: RecipeStepExecutor;
    readonly forceFullOutput?: boolean | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  if (row.status !== "adopted") {
    return yield* new NukoRsiError({
      message: `Recipe "${row.id}" has status "${row.status}". Test and adopt it before running.`,
    });
  }
  const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const startedMs = yield* Clock.currentTimeMillis;
  const { results, fullResults, stepHashes, stepById, snapshotHash, totalChars } =
    yield* executeSteps(input.botThreadId, validated.spec.steps, input.executor);
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  const previousStepHashes = extractPreviousStepHashes(
    parseRsiJsonObject(row.last_snapshot_json ?? ""),
  );
  const allStepIds = Object.keys(stepHashes);
  const diff =
    input.forceFullOutput === true || row.last_snapshot_hash === null
      ? {
          unchanged: false,
          changedStepIds: allStepIds,
          unchangedStepIds: [] as ReadonlyArray<string>,
          delta: results,
        }
      : row.last_snapshot_hash === snapshotHash
        ? {
            unchanged: true,
            changedStepIds: [] as ReadonlyArray<string>,
            unchangedStepIds: allStepIds,
            delta: {} as Readonly<Record<string, unknown>>,
          }
        : diffRecipeSnapshots(previousStepHashes, stepHashes, fullResults, stepById);

  const outputPayload = diff.unchanged ? {} : diff.delta;
  const returnedChars = encodeRsiJson(outputPayload).length;
  // Character-heuristic token estimate (~4 chars/token) for omitted recipe payload.
  const estimatedTokensSaved = Math.max(0, Math.round((totalChars - returnedChars) / 4));
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const runId = yield* makeId("rrun");
  const diffSummary = diff.unchanged
    ? `Unchanged (${validated.spec.steps.length} steps matched prior hash).`
    : `Changed steps: ${diff.changedStepIds.join(", ") || "none"} (unchanged: ${diff.unchangedStepIds.length}).`;
  const storedSnapshotJson = encodeRsiJson({ version: 2, stepHashes });

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const live = yield* loadRecipeRow(sql, input.botThreadId, row.id);
      if (
        live.current_version !== row.current_version ||
        live.status !== "adopted" ||
        live.spec_json !== row.spec_json ||
        live.last_snapshot_hash !== row.last_snapshot_hash ||
        live.last_run_at !== row.last_run_at ||
        live.run_count !== row.run_count
      ) {
        return yield* new NukoRsiError({
          message: `Recipe "${row.id}" changed concurrently while running (now v${live.current_version} ${live.status}, runs=${live.run_count}); discarded stale snapshot.`,
        });
      }
      yield* sql`
        INSERT INTO nuko_rsi_recipe_runs (
          id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
          diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
        ) VALUES (
          ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'run',
          ${diff.unchanged ? 1 : 0}, ${snapshotHash}, ${diffSummary.slice(0, 320)},
          ${returnedChars}, ${estimatedTokensSaved}, ${durationMs}, ${nowIso}
        )
      `;
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET last_snapshot_hash = ${snapshotHash},
            last_snapshot_json = ${storedSnapshotJson},
            run_count = run_count + 1,
            unchanged_count = unchanged_count + ${diff.unchanged ? 1 : 0},
            estimated_tokens_saved = estimated_tokens_saved + ${estimatedTokensSaved},
            last_run_at = ${nowIso},
            last_outcome = ${diff.unchanged ? "unchanged" : "changed"},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
          AND current_version = ${row.current_version}
          AND status = 'adopted'
          AND run_count = ${row.run_count}
      `;
      if (diff.unchanged && estimatedTokensSaved > 0) {
        const awId = yield* makeId("aw");
        yield* recordAvoidedWorkRow(sql, {
          id: awId,
          botThreadId: input.botThreadId,
          kind: "recipe_unchanged",
          measuredTokensSaved: 0,
          estimatedTokensSaved,
          estimatedUsdSaved: 0,
          detail: `Recipe "${row.name}" (${row.id}) unchanged across ${validated.spec.steps.length} steps`,
          createdAt: nowIso,
        });
      }
    }),
  );

  return {
    recipeId: row.id,
    name: row.name,
    version: row.current_version,
    unchanged: diff.unchanged,
    snapshotHash,
    changedStepIds: diff.changedStepIds,
    unchangedStepIds: diff.unchangedStepIds,
    estimatedTokensSaved,
    durationMs,
    summary: diffSummary,
    ...(diff.unchanged ? {} : { delta: diff.delta }),
  };
});

export const rollbackRecipe = Effect.fn("NukoRsi.rollbackRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly targetVersion?: number | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
      const desiredVersion = input.targetVersion ?? Math.max(1, row.current_version - 1);
      const versions = yield* sql<{ readonly version: number; readonly spec_json: string }>`
        SELECT version, spec_json
        FROM nuko_rsi_recipe_versions
        WHERE recipe_id = ${row.id} AND version = ${desiredVersion}
        LIMIT 1
      `;
      const target = versions[0];
      if (target === undefined) {
        return yield* new NukoRsiError({
          message: `Recipe "${row.id}" version v${desiredVersion} not found.`,
        });
      }
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET status = 'rolled_back',
            current_version = ${target.version},
            spec_json = ${target.spec_json},
            last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            last_outcome = ${`rolled_back_to_v${target.version}`},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
          AND current_version = ${row.current_version}
      `;
      return summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, row.id));
    }),
  );
});

export const invalidateRecipe = Effect.fn("NukoRsi.invalidateRecipe")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly reason?: string | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE nuko_rsi_recipes
    SET status = 'invalidated',
        last_snapshot_hash = NULL,
        last_snapshot_json = NULL,
        last_outcome = ${(input.reason ?? "invalidated").slice(0, 120)},
        updated_at = ${nowIso}
    WHERE id = ${row.id}
  `;
  return summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, row.id));
});

export const runAdHocRecipeBatch = Effect.fn("NukoRsi.runAdHocRecipeBatch")(function* (input: {
  readonly botThreadId: ThreadId;
  readonly steps: unknown;
  readonly executor: RecipeStepExecutor;
}) {
  const validated = validateRecipeSpec({ steps: input.steps });
  if (!validated.ok) {
    return yield* new NukoRsiError({ message: validated.reason });
  }
  const startedMs = yield* Clock.currentTimeMillis;
  const { results, totalChars } = yield* executeSteps(
    input.botThreadId,
    validated.spec.steps,
    input.executor,
  );
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  return {
    stepCount: validated.spec.steps.length,
    outputChars: totalChars,
    durationMs,
    results,
  };
});
