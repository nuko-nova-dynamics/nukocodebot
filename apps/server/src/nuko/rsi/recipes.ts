// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses SHA-256 for canonical recipe snapshot hashing.
import * as NodeCrypto from "node:crypto";

import {
  NukoRsiError,
  type RsiRecipeStatus,
  type RsiRecipeSummary,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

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

const makeId = (prefix: string) =>
  SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.map((uuid) => `${prefix}-${uuid.replaceAll("-", "").slice(0, 12)}`),
  );

const canonicalizeValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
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
  if (depth > 6) return value;
  if (typeof value === "string") return maskSecretsIn(value).text;
  if (Array.isArray(value)) return value.map((item) => maskValueSecrets(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskValueSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
};

const readDotPath = (value: unknown, dotPath: string): unknown => {
  const segments = dotPath
    .split(".")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  let cursor: unknown = value;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      const idx = Number.parseInt(segment, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else if (typeof cursor === "object") {
      cursor = (cursor as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return cursor;
};

const applyProjectionAndFilter = (raw: unknown, step: RecipeStepSpec): unknown => {
  let value = maskValueSecrets(raw);

  if (step.project !== undefined && step.project.length > 0) {
    const projected: Record<string, unknown> = {};
    for (const path of step.project.slice(0, 16)) {
      const hit = readDotPath(value, path);
      if (hit !== undefined) projected[path] = hit;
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
      const filtered: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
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

  const maxChars = Math.min(
    MAX_STEP_MAX_CHARS,
    Math.max(100, Math.round(step.maxChars ?? DEFAULT_STEP_MAX_CHARS)),
  );
  const serialized = JSON.stringify(value) ?? "";
  if (serialized.length <= maxChars) return value;
  return {
    truncated: true,
    totalChars: serialized.length,
    preview: `${serialized.slice(0, Math.max(40, maxChars - 64)).toWellFormed()}…`,
  };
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
    const project = Array.isArray(rec["project"])
      ? rec["project"]
          .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          .slice(0, 16)
      : undefined;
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

  const expectedStepIds = Array.isArray(obj["expectedStepIds"])
    ? obj["expectedStepIds"].filter((id): id is string => typeof id === "string" && seenIds.has(id))
    : undefined;

  return {
    ok: true,
    spec: {
      steps,
      ...(expectedStepIds === undefined || expectedStepIds.length === 0 ? {} : { expectedStepIds }),
    },
  };
}

function diffRecipeSnapshots(
  previous: Readonly<Record<string, unknown>> | null,
  current: Readonly<Record<string, unknown>>,
): {
  readonly unchanged: boolean;
  readonly changedStepIds: ReadonlyArray<string>;
  readonly unchangedStepIds: ReadonlyArray<string>;
  readonly delta: Readonly<Record<string, unknown>>;
} {
  if (previous === null) {
    const keys = Object.keys(current);
    return { unchanged: false, changedStepIds: keys, unchangedStepIds: [], delta: current };
  }
  const changedStepIds: Array<string> = [];
  const unchangedStepIds: Array<string> = [];
  const delta: Record<string, unknown> = {};
  const allKeys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  for (const key of allKeys) {
    const prevHash = key in previous ? canonicalSnapshotHash(previous[key]) : null;
    const currHash = key in current ? canonicalSnapshotHash(current[key]) : null;
    if (prevHash === currHash) {
      unchangedStepIds.push(key);
    } else {
      changedStepIds.push(key);
      delta[key] = key in current ? current[key] : null;
    }
  }
  return {
    unchanged: changedStepIds.length === 0,
    changedStepIds,
    unchangedStepIds,
    delta,
  };
}

const executeSteps = Effect.fn("NukoRsi.executeRecipeSteps")(function* (
  botThreadId: ThreadId,
  steps: ReadonlyArray<RecipeStepSpec>,
  executor: RecipeStepExecutor,
) {
  const results: Record<string, unknown> = {};
  let totalChars = 0;
  for (const step of steps) {
    const raw = yield* executor.executeStep(botThreadId, step);
    const projected = applyProjectionAndFilter(raw, step);
    const size = encodeRsiJson(projected).length;
    if (totalChars + size > MAX_TOTAL_OUTPUT_CHARS) {
      const remaining = Math.max(120, MAX_TOTAL_OUTPUT_CHARS - totalChars);
      const text = encodeRsiJson(projected);
      results[step.id] = {
        truncated: true,
        totalChars: text.length,
        preview: `${text.slice(0, Math.max(40, remaining - 64)).toWellFormed()}…`,
      };
      totalChars = MAX_TOTAL_OUTPUT_CHARS;
    } else {
      results[step.id] = projected;
      totalChars += size;
    }
  }
  return { results, totalChars };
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
    const nextVersion = existing.current_version + 1;
    const versionId = yield* makeId("rv");
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO nuko_rsi_recipe_versions (id, recipe_id, version, spec_json, reason, created_at)
          VALUES (${versionId}, ${existing.id}, ${nextVersion}, ${specJson}, ${(input.reason ?? "Updated recipe spec").slice(0, 320)}, ${nowIso})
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
          WHERE id = ${existing.id}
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
  const { results, totalChars } = yield* executeSteps(
    input.botThreadId,
    validated.spec.steps,
    input.executor,
  );
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  const missingExpected = (validated.spec.expectedStepIds ?? []).filter(
    (stepId) => results[stepId] === undefined || results[stepId] === null,
  );
  const passed = missingExpected.length === 0;
  const snapshotHash = canonicalSnapshotHash(results);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const runId = yield* makeId("rrun");
  const nextStatus: RsiRecipeStatus =
    passed && row.status === "draft" ? "tested" : (row.status as RsiRecipeStatus);

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO nuko_rsi_recipe_runs (
          id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
          diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
        ) VALUES (
          ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'test', 0,
          ${snapshotHash}, ${passed ? "Fixture dry-run passed." : `Missing expected steps: ${missingExpected.join(", ")}`},
          ${totalChars}, 0, ${durationMs}, ${nowIso}
        )
      `;
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET status = ${nextStatus},
            last_outcome = ${passed ? "test_passed" : "test_failed"},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
      `;
    }),
  );

  return {
    passed,
    recipeId: row.id,
    version: row.current_version,
    status: nextStatus,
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
  const row = yield* loadRecipeRow(sql, input.botThreadId, input.recipeId);
  if (row.status === "draft") {
    return yield* new NukoRsiError({
      message: `Recipe "${row.id}" must pass action="test" before adoption.`,
    });
  }
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE nuko_rsi_recipes
    SET status = 'adopted',
        last_outcome = 'adopted',
        updated_at = ${nowIso}
    WHERE id = ${row.id}
  `;
  return summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, row.id));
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
  if (row.status === "invalidated") {
    return yield* new NukoRsiError({
      message: `Recipe "${row.id}" is invalidated. Propose/test a new version or roll back first.`,
    });
  }
  const validated = validateRecipeSpec(parseRsiJsonObject(row.spec_json));
  if (!validated.ok) {
    return yield* new NukoRsiError({
      message: `Stored recipe spec is invalid: ${validated.reason}`,
    });
  }
  const startedMs = yield* Clock.currentTimeMillis;
  const { results, totalChars } = yield* executeSteps(
    input.botThreadId,
    validated.spec.steps,
    input.executor,
  );
  const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
  const snapshotHash = canonicalSnapshotHash(results);
  const previousSnapshot = parseRsiJsonObject(row.last_snapshot_json ?? "");
  const diff =
    input.forceFullOutput === true || row.last_snapshot_hash === null
      ? {
          unchanged: false,
          changedStepIds: Object.keys(results),
          unchangedStepIds: [] as ReadonlyArray<string>,
          delta: results,
        }
      : row.last_snapshot_hash === snapshotHash
        ? {
            unchanged: true,
            changedStepIds: [] as ReadonlyArray<string>,
            unchangedStepIds: Object.keys(results),
            delta: {} as Readonly<Record<string, unknown>>,
          }
        : diffRecipeSnapshots(previousSnapshot, results);

  const outputPayload = diff.unchanged ? {} : diff.delta;
  const returnedChars = encodeRsiJson(outputPayload).length;
  // Measured token savings: exact chars omitted from LLM context divided by 4.
  const measuredTokensSaved = Math.max(0, Math.round((totalChars - returnedChars) / 4));
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const runId = yield* makeId("rrun");
  const diffSummary = diff.unchanged
    ? `Unchanged (${validated.spec.steps.length} steps matched prior hash).`
    : `Changed steps: ${diff.changedStepIds.join(", ") || "none"} (unchanged: ${diff.unchangedStepIds.length}).`;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO nuko_rsi_recipe_runs (
          id, recipe_id, bot_thread_id, version, mode, unchanged, snapshot_hash,
          diff_summary, output_chars, estimated_tokens_saved, duration_ms, created_at
        ) VALUES (
          ${runId}, ${row.id}, ${input.botThreadId}, ${row.current_version}, 'run',
          ${diff.unchanged ? 1 : 0}, ${snapshotHash}, ${diffSummary.slice(0, 320)},
          ${returnedChars}, ${measuredTokensSaved}, ${durationMs}, ${nowIso}
        )
      `;
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET last_snapshot_hash = ${snapshotHash},
            last_snapshot_json = ${encodeRsiJson(results)},
            run_count = run_count + 1,
            unchanged_count = unchanged_count + ${diff.unchanged ? 1 : 0},
            estimated_tokens_saved = estimated_tokens_saved + ${measuredTokensSaved},
            last_run_at = ${nowIso},
            last_outcome = ${diff.unchanged ? "unchanged" : "changed"},
            updated_at = ${nowIso}
        WHERE id = ${row.id}
      `;
      if (diff.unchanged && measuredTokensSaved > 0) {
        const awId = yield* makeId("aw");
        yield* recordAvoidedWorkRow(sql, {
          id: awId,
          botThreadId: input.botThreadId,
          kind: "recipe_unchanged",
          measuredTokensSaved,
          estimatedTokensSaved: 0,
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
    measuredTokensSaved,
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
  const nowIso = DateTime.formatIso(yield* DateTime.now);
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
  `;
  return summaryFromRow(yield* loadRecipeRow(sql, input.botThreadId, row.id));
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
