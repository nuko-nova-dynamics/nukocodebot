// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses SHA-256 for canonical pre-check parameter hashing.
import * as NodeCrypto from "node:crypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_BUDGET_VALUES,
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
  type RsiAvoidedWorkKind,
  type RsiAvoidedWorkKindSummary,
  type RsiAvoidedWorkSummary,
  RsiBehaviorPolicy,
  type RsiBudgetConfig,
  type RsiDomain,
  RsiDreamPolicy,
  type RsiDreamReport,
  type RsiEvalSplit,
  type RsiEvalSuite,
  type RsiEvaluationRun,
  type RsiImprovement,
  type RsiKnowledgeEntry,
  type RsiKnowledgeScope,
  type RsiKnowledgeSourceType,
  type RsiKnowledgeStatus,
  RsiMemoryPolicy,
  type RsiMetricBag,
  type RsiPolicyCheckpoint,
  type RsiPolicyKind,
  type RsiRecipeStatus,
  type RsiRecipeSummary,
  type RsiRiskTier,
  type RsiStage,
  type RsiTelemetryCategory,
  type RsiTelemetryDailyPoint,
  type RsiTelemetryModelSummary,
  type RsiTelemetrySummary,
  type RsiTelemetryTriggerKind,
  type RsiTelemetryTriggerSummary,
  type RsiVerifierVerdict,
  type RsiWeakness,
  type RsiWeaknessSource,
  type RsiWeaknessStatus,
} from "@t3tools/contracts/nuko/rsi";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { RsiBenchmarkDomain } from "./holdoutCases.ts";
import {
  assignLiveEvalSplit,
  LIVE_RECALL_LINE_CHARS,
  LIVE_RECALL_QUERY_CHARS,
  type RsiLiveEvalCase,
  type RsiLiveEvalPayload,
  type RsiLiveEvalSource,
  type RsiTelemetryWindowMetrics,
} from "./liveReplay.ts";

const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (raw === null || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export const encodeRsiJson = (value: unknown): string => JSON.stringify(value);

export const parseRsiJsonObject = (raw: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const RESERVED_CANONICAL_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

const canonicalizeForHash = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  if (value !== null && typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      if (RESERVED_CANONICAL_KEYS.has(key)) continue;
      out[key] = canonicalizeForHash((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
};

/** Deterministic SHA-256 hash of any JSON-serializable value (coalescing `undefined` to `"null"`). */
export const computeCanonicalJsonHash = (value: unknown): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(canonicalizeForHash(value)) ?? "null")
    .digest("hex");

export interface RoutineDefinitionFingerprintInput {
  readonly taskId: string;
  readonly prompt: string | null;
  readonly projectId: string | null;
  readonly kind: string | null;
  readonly scheduleJson: string | null;
}

const canonicalizeScheduleForFingerprint = (scheduleJson: string | null): unknown => {
  if (scheduleJson === null) return null;
  const parsed = parseRsiJsonObject(scheduleJson);
  if (parsed === null) return scheduleJson;
  const copy = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "signature") continue;
    copy[key] = value;
  }
  return copy;
};

/**
 * Deterministic fingerprint of a routine's execution-defining fields (`prompt`, `projectId`,
 * `kind`, `schedule`). Any edit to those fields rotates the hash and invalidates prior
 * shadow approvals and active pre-check bindings.
 */
const computeRoutineDefinitionHash = (input: RoutineDefinitionFingerprintInput): string =>
  computeCanonicalJsonHash({
    v: 1,
    taskId: input.taskId,
    prompt: input.prompt ?? "",
    projectId: input.projectId ?? "",
    kind: input.kind ?? null,
    schedule: canonicalizeScheduleForFingerprint(input.scheduleJson),
  });

export const readRoutineDefinitionHash = Effect.fn("NukoRsi.readRoutineDefinitionHash")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
) {
  const tables = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('scheduled_tasks', 'nuko_routines')
    `).map((row) => row.name),
  );
  let prompt: string | null = null;
  let projectId: string | null = null;
  let scheduleJson: string | null = null;
  let kind: string | null = null;

  if (tables.has("scheduled_tasks")) {
    const taskRows = yield* sql<{
      readonly prompt: string | null;
      readonly project_id: string | null;
      readonly schedule_json: string | null;
    }>`
      SELECT prompt, project_id, schedule_json
      FROM scheduled_tasks
      WHERE task_id = ${taskId}
      LIMIT 1
    `;
    const taskRow = taskRows[0];
    if (taskRow !== undefined) {
      prompt = taskRow.prompt;
      projectId = taskRow.project_id;
      scheduleJson = taskRow.schedule_json;
    }
  }
  if (tables.has("nuko_routines")) {
    const routineRows = yield* sql<{ readonly kind: string | null }>`
      SELECT kind FROM nuko_routines WHERE task_id = ${taskId} LIMIT 1
    `;
    kind = routineRows[0]?.kind ?? null;
  }

  return computeRoutineDefinitionHash({
    taskId,
    prompt,
    projectId,
    kind,
    scheduleJson,
  });
});

export interface LaunchRoutineDefinitionPayload {
  readonly prompt: string;
  readonly projectId: string;
  readonly kind?: string | null | undefined;
  readonly scheduleJson?: string | null | undefined;
}

export interface ResolvedLaunchRoutineDefinition {
  readonly dbDefinitionHash: string;
  readonly launchDefinitionHash: string;
  readonly hasScheduledTaskRow: boolean;
  readonly matchesCurrentDb: boolean;
}

/**
 * Computes a launch's `routineDefinitionHash` from the actual launch payload and checks it
 * against the current DB row so edits between dispatch and launch fail closed.
 */
export const resolveLaunchRoutineDefinitionHash = Effect.fn(
  "NukoRsi.resolveLaunchRoutineDefinitionHash",
)(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
  launchPayload: LaunchRoutineDefinitionPayload,
) {
  const tables = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('scheduled_tasks', 'nuko_routines')
    `).map((row) => row.name),
  );
  let dbPrompt: string | null = null;
  let dbProjectId: string | null = null;
  let dbScheduleJson: string | null = null;
  let dbKind: string | null = null;
  let hasScheduledTaskRow = false;

  if (tables.has("scheduled_tasks")) {
    const taskRows = yield* sql<{
      readonly prompt: string | null;
      readonly project_id: string | null;
      readonly schedule_json: string | null;
    }>`
      SELECT prompt, project_id, schedule_json
      FROM scheduled_tasks
      WHERE task_id = ${taskId}
      LIMIT 1
    `;
    const taskRow = taskRows[0];
    if (taskRow !== undefined) {
      hasScheduledTaskRow = true;
      dbPrompt = taskRow.prompt;
      dbProjectId = taskRow.project_id;
      dbScheduleJson = taskRow.schedule_json;
    }
  }
  if (tables.has("nuko_routines")) {
    const routineRows = yield* sql<{ readonly kind: string | null }>`
      SELECT kind FROM nuko_routines WHERE task_id = ${taskId} LIMIT 1
    `;
    dbKind = routineRows[0]?.kind ?? null;
  }

  const dbDefinitionHash = computeRoutineDefinitionHash({
    taskId,
    prompt: dbPrompt,
    projectId: dbProjectId,
    kind: dbKind,
    scheduleJson: dbScheduleJson,
  });

  const effectiveKind = launchPayload.kind !== undefined ? launchPayload.kind : dbKind;
  const effectiveScheduleJson =
    launchPayload.scheduleJson !== undefined ? launchPayload.scheduleJson : dbScheduleJson;
  const launchDefinitionHash = computeRoutineDefinitionHash({
    taskId,
    prompt: launchPayload.prompt,
    projectId: launchPayload.projectId,
    kind: effectiveKind,
    scheduleJson: effectiveScheduleJson,
  });

  const matchesCurrentDb =
    hasScheduledTaskRow &&
    (dbPrompt ?? "") === launchPayload.prompt &&
    (dbProjectId ?? "") === launchPayload.projectId &&
    dbKind === effectiveKind &&
    launchDefinitionHash === dbDefinitionHash;

  return {
    dbDefinitionHash,
    launchDefinitionHash,
    hasScheduledTaskRow,
    matchesCurrentDb,
  } satisfies ResolvedLaunchRoutineDefinition;
});

const isDuplicateColumnSqlError = (err: unknown): boolean => {
  const message =
    err instanceof Error
      ? `${err.message} ${String((err as { readonly cause?: unknown }).cause ?? "")}`
      : String(err);
  return message.toLowerCase().includes("duplicate column name");
};

const ensureTableColumn = (
  sql: SqlClient.SqlClient,
  table: string,
  column: string,
  definition: string,
  afterAddSql?: string,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const cols = new Set(
        (yield* sql.unsafe<{ readonly name: string }>(`PRAGMA table_info(${table})`)).map(
          (col) => col.name,
        ),
      );
      if (!cols.has(column)) {
        yield* sql
          .unsafe(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
          .pipe(Effect.catchIf(isDuplicateColumnSqlError, () => Effect.void));
      }
      if (afterAddSql !== undefined) {
        yield* sql.unsafe(afterAddSql);
      }
    }),
  );

const ensuredRsiClients = new WeakSet<SqlClient.SqlClient>();

const migrateLegacyOwnerBudget = (sql: SqlClient.SqlClient) =>
  sql<{ readonly one: number }>`
    SELECT 1 AS one FROM nuko_rsi_policy_versions
    WHERE json_valid(policy_json) AND json_type(policy_json, '$.aboutJulioBudgetChars') IS NOT NULL
    LIMIT 1
  `.pipe(
    Effect.flatMap((rows) =>
      rows.length === 0
        ? Effect.void
        : sql`
            UPDATE nuko_rsi_policy_versions
            SET policy_json = json_set(
              json_remove(policy_json, '$.aboutJulioBudgetChars'),
              '$.aboutOwnerBudgetChars',
              json_extract(policy_json, '$.aboutJulioBudgetChars')
            )
            WHERE json_valid(policy_json) AND json_type(policy_json, '$.aboutJulioBudgetChars') IS NOT NULL
          `.pipe(Effect.asVoid),
    ),
  );

export const ensureRsiTables = Effect.fn("NukoRsi.ensureTables")(function* (
  sql: SqlClient.SqlClient,
) {
  if (ensuredRsiClients.has(sql)) {
    yield* migrateLegacyOwnerBudget(sql);
    return;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_telemetry (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      provider_turn_id TEXT,
      category TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      usd_cost REAL NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      tool_errors INTEGER NOT NULL DEFAULT 0,
      compaction_occurred INTEGER NOT NULL DEFAULT 0,
      stall_occurred INTEGER NOT NULL DEFAULT 0,
      recall_injected_chars INTEGER NOT NULL DEFAULT 0,
      recall_stale_filtered INTEGER NOT NULL DEFAULT 0,
      recall_duplicates_filtered INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL DEFAULT 'completed',
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_telemetry_bot_time_idx
    ON nuko_rsi_telemetry (bot_thread_id, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_telemetry_created_bot
    ON nuko_rsi_telemetry (created_at, bot_thread_id)
  `;
  const telemetryCols = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_rsi_telemetry)`).map(
      (col) => col.name,
    ),
  );
  if (!telemetryCols.has("cache_creation_tokens")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_rsi_telemetry ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!telemetryCols.has("reasoning_tokens")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_rsi_telemetry ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!telemetryCols.has("cache_savings_usd")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_rsi_telemetry ADD COLUMN cache_savings_usd REAL NOT NULL DEFAULT 0",
    );
  }
  if (!telemetryCols.has("trigger_kind")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_rsi_telemetry ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'other'",
    );
  }
  if (!telemetryCols.has("provider")) {
    yield* sql.unsafe("ALTER TABLE nuko_rsi_telemetry ADD COLUMN provider TEXT");
  }
  if (!telemetryCols.has("cache_eligible_input_tokens")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_rsi_telemetry ADD COLUMN cache_eligible_input_tokens INTEGER",
    );
  }
  const addedRoutineTaskId = !telemetryCols.has("routine_task_id");
  if (addedRoutineTaskId) {
    yield* sql.unsafe("ALTER TABLE nuko_rsi_telemetry ADD COLUMN routine_task_id TEXT");
  }
  const addedRoutineTitle = !telemetryCols.has("routine_title");
  if (addedRoutineTitle) {
    yield* sql.unsafe("ALTER TABLE nuko_rsi_telemetry ADD COLUMN routine_title TEXT");
  }
  if (addedRoutineTaskId || addedRoutineTitle) {
    // One-time backfill for historical routine telemetry so pruning/deletion keeps attribution.
    // Match by `run_id` first so multiple scheduled tasks sharing one thread never collide;
    // fall back to thread-level matching only when the thread maps to a single distinct task.
    yield* sql`
      UPDATE nuko_rsi_telemetry
      SET routine_task_id = COALESCE(
        routine_task_id,
        (
          SELECT json_extract(m.payload_json, '$.scheduledTaskId')
          FROM orchestration_v2_projection_messages AS m
          WHERE nuko_rsi_telemetry.run_id IS NOT NULL
            AND m.run_id = nuko_rsi_telemetry.run_id
            AND m.role = 'user'
            AND json_extract(m.payload_json, '$.scheduledTaskId') IS NOT NULL
          LIMIT 1
        )
      )
      WHERE routine_task_id IS NULL
        AND run_id IS NOT NULL
        AND (
          category IN ('routine', 'dream')
          OR trigger_kind IN ('routine', 'heartbeat', 'dream')
        )
    `.pipe(Effect.ignore);
    yield* sql`
      UPDATE nuko_rsi_telemetry
      SET routine_task_id = COALESCE(
        routine_task_id,
        (
          SELECT CASE WHEN COUNT(DISTINCT rr.task_id) = 1 THEN MIN(rr.task_id) ELSE NULL END
          FROM nuko_routine_runs AS rr
          WHERE rr.thread_id = nuko_rsi_telemetry.thread_id
        )
      )
      WHERE routine_task_id IS NULL
        AND (
          category IN ('routine', 'dream')
          OR trigger_kind IN ('routine', 'heartbeat', 'dream')
        )
    `.pipe(Effect.ignore);
    yield* sql`
      UPDATE nuko_rsi_telemetry
      SET routine_task_id = COALESCE(
        routine_task_id,
        (
          SELECT CASE
            WHEN COUNT(DISTINCT json_extract(m.payload_json, '$.scheduledTaskId')) = 1
              THEN MIN(json_extract(m.payload_json, '$.scheduledTaskId'))
            ELSE NULL
          END
          FROM orchestration_v2_projection_messages AS m
          WHERE m.thread_id = nuko_rsi_telemetry.thread_id
            AND m.role = 'user'
            AND json_extract(m.payload_json, '$.scheduledTaskId') IS NOT NULL
        )
      )
      WHERE routine_task_id IS NULL
        AND (
          category IN ('routine', 'dream')
          OR trigger_kind IN ('routine', 'heartbeat', 'dream')
        )
    `.pipe(Effect.ignore);
    yield* sql`
      UPDATE nuko_rsi_telemetry
      SET routine_title = COALESCE(
        routine_title,
        (
          SELECT st.title
          FROM scheduled_tasks AS st
          WHERE st.task_id = nuko_rsi_telemetry.routine_task_id
          LIMIT 1
        )
      )
      WHERE routine_task_id IS NOT NULL
        AND routine_title IS NULL
    `.pipe(Effect.ignore);
    yield* sql`
      UPDATE nuko_rsi_telemetry
      SET routine_title = COALESCE(
        routine_title,
        (
          SELECT pt.title
          FROM orchestration_v2_projection_threads AS pt
          WHERE pt.thread_id = nuko_rsi_telemetry.thread_id
          LIMIT 1
        )
      )
      WHERE routine_task_id IS NOT NULL
        AND routine_title IS NULL
        AND thread_id <> bot_thread_id
    `.pipe(Effect.ignore);
  }
  if (!telemetryCols.has("correction_occurred")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_rsi_telemetry ADD COLUMN correction_occurred INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!telemetryCols.has("started_at")) {
    yield* sql.unsafe("ALTER TABLE nuko_rsi_telemetry ADD COLUMN started_at TEXT");
  }
  yield* ensureTableColumn(sql, "nuko_rsi_telemetry", "usd_pricing_available", "INTEGER");

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_avoided_work (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      measured_tokens_saved INTEGER NOT NULL DEFAULT 0,
      estimated_tokens_saved INTEGER NOT NULL DEFAULT 0,
      estimated_usd_saved REAL NOT NULL DEFAULT 0,
      measurement_mode TEXT NOT NULL DEFAULT 'estimated',
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_avoided_work",
    "measurement_mode",
    "TEXT NOT NULL DEFAULT 'estimated'",
    "UPDATE nuko_rsi_avoided_work SET measurement_mode = 'measured' WHERE measured_tokens_saved > 0 AND estimated_tokens_saved = 0 AND measurement_mode <> 'measured'",
  );
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_avoided_work_bot_time_idx
    ON nuko_rsi_avoided_work (bot_thread_id, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_recipes (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      current_version INTEGER NOT NULL DEFAULT 1,
      spec_json TEXT NOT NULL,
      last_snapshot_hash TEXT,
      last_snapshot_json TEXT,
      run_count INTEGER NOT NULL DEFAULT 0,
      unchanged_count INTEGER NOT NULL DEFAULT 0,
      estimated_tokens_saved INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      last_outcome TEXT,
      shadow_rejected_version INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* ensureTableColumn(sql, "nuko_rsi_recipes", "shadow_rejected_version", "INTEGER");
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_recipes_bot_status_idx
    ON nuko_rsi_recipes (bot_thread_id, status, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_recipe_versions (
      id TEXT PRIMARY KEY,
      recipe_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      spec_json TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS nuko_rsi_recipe_versions_unique_idx
    ON nuko_rsi_recipe_versions (recipe_id, version)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_recipe_runs (
      id TEXT PRIMARY KEY,
      recipe_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      mode TEXT NOT NULL,
      unchanged INTEGER NOT NULL DEFAULT 0,
      snapshot_hash TEXT,
      diff_summary TEXT NOT NULL DEFAULT '',
      output_chars INTEGER NOT NULL DEFAULT 0,
      estimated_tokens_saved INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_recipe_runs_recipe_time_idx
    ON nuko_rsi_recipe_runs (recipe_id, created_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_recipe_shadow_runs (
      id TEXT PRIMARY KEY,
      recipe_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      task_id TEXT,
      occurrence_id TEXT,
      recipe_version INTEGER NOT NULL,
      params_hash TEXT NOT NULL DEFAULT '',
      routine_definition_hash TEXT NOT NULL DEFAULT '',
      predicted_decision TEXT NOT NULL,
      actual_outcome TEXT NOT NULL,
      exact_match INTEGER NOT NULL,
      false_suppression INTEGER NOT NULL DEFAULT 0,
      snapshot_hash TEXT,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE (task_id, recipe_id, recipe_version, occurrence_id)
    )
  `;
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_recipe_shadow_runs",
    "params_hash",
    "TEXT NOT NULL DEFAULT ''",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_recipe_shadow_runs",
    "routine_definition_hash",
    "TEXT NOT NULL DEFAULT ''",
  );
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_recipe_shadow_runs_recipe_idx
    ON nuko_rsi_recipe_shadow_runs (recipe_id, recipe_version, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_recipe_shadow_runs_scope_idx
    ON nuko_rsi_recipe_shadow_runs (
      recipe_id,
      recipe_version,
      task_id,
      params_hash,
      routine_definition_hash,
      created_at DESC
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS nuko_rsi_recipe_shadow_runs_unique_occ_idx
    ON nuko_rsi_recipe_shadow_runs (task_id, recipe_id, recipe_version, occurrence_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_routine_precheck_bindings (
      task_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      pre_check_recipe_id TEXT NOT NULL,
      params_json TEXT NOT NULL DEFAULT '{}',
      params_hash TEXT NOT NULL DEFAULT '',
      routine_definition_hash TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      baseline_recipe_version INTEGER,
      baseline_params_hash TEXT,
      last_snapshot_hash TEXT,
      last_snapshot_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_routine_precheck_bindings",
    "params_hash",
    "TEXT NOT NULL DEFAULT ''",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_routine_precheck_bindings",
    "routine_definition_hash",
    "TEXT NOT NULL DEFAULT ''",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_routine_precheck_bindings",
    "baseline_recipe_version",
    "INTEGER",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_routine_precheck_bindings",
    "baseline_params_hash",
    "TEXT",
  );
  yield* ensureTableColumn(sql, "nuko_rsi_routine_precheck_bindings", "last_snapshot_hash", "TEXT");
  yield* ensureTableColumn(sql, "nuko_rsi_routine_precheck_bindings", "last_snapshot_json", "TEXT");
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_routine_precheck_bindings_bot_idx
    ON nuko_rsi_routine_precheck_bindings (bot_thread_id, enabled)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_routine_precheck_pending_snapshots (
      occurrence_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      recipe_id TEXT NOT NULL,
      recipe_version INTEGER NOT NULL,
      params_hash TEXT NOT NULL,
      routine_definition_hash TEXT NOT NULL DEFAULT '',
      snapshot_hash TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_routine_precheck_pending_snapshots",
    "routine_definition_hash",
    "TEXT NOT NULL DEFAULT ''",
  );
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_routine_precheck_pending_task_idx
    ON nuko_rsi_routine_precheck_pending_snapshots (task_id, created_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_routine_precheck_shadow_watches (
      task_id TEXT NOT NULL,
      recipe_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      recipe_version INTEGER NOT NULL,
      params_json TEXT NOT NULL DEFAULT '{}',
      params_hash TEXT NOT NULL DEFAULT '',
      routine_definition_hash TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_snapshot_hash TEXT,
      last_snapshot_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, recipe_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_routine_precheck_shadow_watches_task_idx
    ON nuko_rsi_routine_precheck_shadow_watches (task_id, enabled)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_routine_precheck_shadow_pending (
      occurrence_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      recipe_id TEXT NOT NULL,
      recipe_version INTEGER NOT NULL,
      params_hash TEXT NOT NULL,
      routine_definition_hash TEXT NOT NULL,
      predicted_decision TEXT NOT NULL,
      snapshot_hash TEXT,
      snapshot_json TEXT,
      detail TEXT NOT NULL DEFAULT '',
      settled_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (occurrence_id, recipe_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_routine_precheck_shadow_pending_task_idx
    ON nuko_rsi_routine_precheck_shadow_pending (task_id, occurrence_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_weaknesses (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      domain TEXT NOT NULL,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      evidence TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      frequency INTEGER NOT NULL DEFAULT 1,
      severity INTEGER NOT NULL DEFAULT 2,
      priority_score REAL NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      cooldown_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS nuko_rsi_weaknesses_bot_fp_idx
    ON nuko_rsi_weaknesses (bot_thread_id, fingerprint)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_weaknesses_bot_status_idx
    ON nuko_rsi_weaknesses (bot_thread_id, status, priority_score DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_improvements (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      weakness_id TEXT,
      domain TEXT NOT NULL,
      stage TEXT NOT NULL,
      risk_tier TEXT NOT NULL,
      requires_owner_approval INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      hypothesis TEXT NOT NULL,
      target_artifact TEXT NOT NULL,
      change_summary TEXT NOT NULL,
      change_payload_json TEXT NOT NULL,
      baseline_metrics_json TEXT,
      candidate_metrics_json TEXT,
      baseline_score REAL,
      candidate_score REAL,
      delta_score REAL,
      holdout_passed INTEGER,
      verifier_thread_id TEXT,
      verifier_model TEXT,
      verifier_verdict TEXT NOT NULL DEFAULT 'pending',
      verifier_notes TEXT,
      worker_thread_id TEXT,
      worktree_path TEXT,
      pr_url TEXT,
      commit_sha TEXT,
      rollback_snapshot_json TEXT,
      decision_reason TEXT,
      approval_question_id TEXT,
      rollback_question_id TEXT,
      approval_revision INTEGER NOT NULL DEFAULT 1,
      rollback_revision INTEGER NOT NULL DEFAULT 1,
      verifier_run_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_at TEXT
    )
  `;
  yield* ensureTableColumn(sql, "nuko_rsi_improvements", "approval_question_id", "TEXT");
  yield* ensureTableColumn(sql, "nuko_rsi_improvements", "rollback_question_id", "TEXT");
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_improvements",
    "approval_revision",
    "INTEGER NOT NULL DEFAULT 1",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_improvements",
    "rollback_revision",
    "INTEGER NOT NULL DEFAULT 1",
  );
  yield* ensureTableColumn(sql, "nuko_rsi_improvements", "verifier_run_id", "TEXT");
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_improvements_bot_stage_idx
    ON nuko_rsi_improvements (bot_thread_id, stage, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_evaluations (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      improvement_id TEXT,
      suite TEXT NOT NULL,
      split TEXT NOT NULL,
      baseline_score REAL NOT NULL,
      candidate_score REAL NOT NULL,
      delta_score REAL NOT NULL,
      passed INTEGER NOT NULL,
      cases_passed INTEGER NOT NULL,
      cases_total INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      summary TEXT NOT NULL,
      token_cost INTEGER NOT NULL DEFAULT 0,
      usd_cost REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_evaluations_bot_time_idx
    ON nuko_rsi_evaluations (bot_thread_id, created_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_knowledge (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      project_id TEXT,
      topic TEXT NOT NULL,
      claim TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_ref TEXT,
      confidence REAL NOT NULL,
      freshness_days INTEGER NOT NULL DEFAULT 30,
      verified_at TEXT NOT NULL,
      expires_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active',
      contradicts_id TEXT,
      shared_from_bot_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_knowledge_bot_scope_idx
    ON nuko_rsi_knowledge (bot_thread_id, scope, status, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_knowledge_scope_project_idx
    ON nuko_rsi_knowledge (scope, project_id, status)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_knowledge_active_private_idx
    ON nuko_rsi_knowledge (bot_thread_id, scope, status, expires_at)
    WHERE scope = 'private' AND status = 'active'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_knowledge_active_shared_idx
    ON nuko_rsi_knowledge (scope, status, expires_at)
    WHERE scope = 'shared' AND status = 'active'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_knowledge_active_project_idx
    ON nuko_rsi_knowledge (scope, project_id, status, expires_at)
    WHERE scope = 'project' AND status = 'active'
  `;
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_knowledge",
    "origin_class",
    "TEXT NOT NULL DEFAULT 'bot_derived'",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_knowledge",
    "session_kind",
    "TEXT NOT NULL DEFAULT 'interactive'",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_knowledge",
    "tainted_by_external",
    "INTEGER NOT NULL DEFAULT 0",
  );
  yield* ensureTableColumn(sql, "nuko_rsi_knowledge", "aliases_json", "TEXT NOT NULL DEFAULT '[]'");
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_knowledge",
    "sensitivity",
    "TEXT NOT NULL DEFAULT 'internal'",
  );
  yield* ensureTableColumn(
    sql,
    "nuko_rsi_knowledge",
    "audience",
    "TEXT NOT NULL DEFAULT 'owner_only'",
  );

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_knowledge_versions (
      id TEXT PRIMARY KEY,
      knowledge_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      claim TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      confidence REAL NOT NULL,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_knowledge_versions_kid_idx
    ON nuko_rsi_knowledge_versions (knowledge_id, version DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_policy_versions (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      policy_kind TEXT NOT NULL,
      version INTEGER NOT NULL,
      policy_json TEXT NOT NULL,
      improvement_id TEXT,
      reason TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS nuko_rsi_policy_versions_unique_idx
    ON nuko_rsi_policy_versions (bot_thread_id, policy_kind, version)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_policy_versions_legacy_owner_budget_idx
    ON nuko_rsi_policy_versions (id)
    WHERE json_valid(policy_json) AND json_type(policy_json, '$.aboutJulioBudgetChars') IS NOT NULL
  `;
  // Memory policies from before the owner setting name the owner's budget after the first owner.
  yield* migrateLegacyOwnerBudget(sql);

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_dream_reports (
      occurrence_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      status TEXT NOT NULL,
      skip_reason TEXT,
      exchanges_reviewed INTEGER NOT NULL DEFAULT 0,
      worker_threads_reviewed INTEGER NOT NULL DEFAULT 0,
      learned_count INTEGER NOT NULL DEFAULT 0,
      outdated_count INTEGER NOT NULL DEFAULT 0,
      ideas_count INTEGER NOT NULL DEFAULT 0,
      hypotheses_count INTEGER NOT NULL DEFAULT 0,
      weaknesses_count INTEGER NOT NULL DEFAULT 0,
      rejected_count INTEGER NOT NULL DEFAULT 0,
      rejected_reasons_json TEXT NOT NULL DEFAULT '[]',
      applied_count INTEGER NOT NULL DEFAULT 0,
      usefulness_score REAL,
      token_cost INTEGER NOT NULL DEFAULT 0,
      usd_cost REAL NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      fingerprints_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_dream_reports_bot_time_idx
    ON nuko_rsi_dream_reports (bot_thread_id, created_at DESC)
  `;
  yield* ensureTableColumn(sql, "nuko_rsi_dream_reports", "surprise_tier", "TEXT");
  yield* ensureTableColumn(sql, "nuko_rsi_dream_reports", "surprise_signals_json", "TEXT");

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_budgets (
      bot_thread_id TEXT PRIMARY KEY,
      daily_token_budget INTEGER NOT NULL,
      daily_usd_budget REAL NOT NULL,
      max_concurrent_experiments INTEGER NOT NULL,
      max_daily_adoptions INTEGER NOT NULL,
      max_recursion_depth INTEGER NOT NULL,
      max_bot_ping_pong_per_hour INTEGER NOT NULL,
      autonomous_enabled INTEGER NOT NULL DEFAULT 1,
      auto_apply_memory_knowledge INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_ping_pong_events (
      id TEXT PRIMARY KEY,
      pair_key TEXT NOT NULL,
      sender_bot_id TEXT NOT NULL,
      target_bot_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_ping_pong_pair_time_idx
    ON nuko_rsi_ping_pong_events (pair_key, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_rsi_live_eval_cases (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      domain TEXT NOT NULL,
      source TEXT NOT NULL,
      split TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      occurrences INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS nuko_rsi_live_eval_cases_bot_fp_idx
    ON nuko_rsi_live_eval_cases (bot_thread_id, fingerprint)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_rsi_live_eval_cases_bot_domain_split_idx
    ON nuko_rsi_live_eval_cases (bot_thread_id, domain, split, updated_at DESC)
  `;
  ensuredRsiClients.add(sql);
});

interface BudgetRow {
  readonly bot_thread_id: string;
  readonly daily_token_budget: number;
  readonly daily_usd_budget: number;
  readonly max_concurrent_experiments: number;
  readonly max_daily_adoptions: number;
  readonly max_recursion_depth: number;
  readonly max_bot_ping_pong_per_hour: number;
  readonly autonomous_enabled: number;
  readonly auto_apply_memory_knowledge: number;
  readonly updated_at: string;
}

const budgetFromRow = (row: BudgetRow): RsiBudgetConfig => ({
  botThreadId: ThreadId.make(row.bot_thread_id),
  dailyTokenBudget: row.daily_token_budget,
  dailyUsdBudget: row.daily_usd_budget,
  maxConcurrentExperiments: row.max_concurrent_experiments,
  maxDailyAdoptions: row.max_daily_adoptions,
  maxRecursionDepth: row.max_recursion_depth,
  maxBotPingPongPerHour: row.max_bot_ping_pong_per_hour,
  autonomousEnabled: row.autonomous_enabled === 1,
  autoApplyMemoryKnowledge: row.auto_apply_memory_knowledge === 1,
  updatedAt: row.updated_at,
});

const DEFAULT_BUDGET_UPDATED_AT = "1970-01-01T00:00:00.000Z";

export const getRsiBudget = Effect.fn("NukoRsi.getBudget")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
) {
  const rows = yield* sql<BudgetRow>`
    SELECT * FROM nuko_rsi_budgets WHERE bot_thread_id = ${botThreadId} LIMIT 1
  `;
  const existing = rows[0];
  if (existing !== undefined) return budgetFromRow(existing);
  return {
    botThreadId,
    ...DEFAULT_RSI_BUDGET_VALUES,
    updatedAt: DEFAULT_BUDGET_UPDATED_AT,
  } satisfies RsiBudgetConfig;
}, NodeSqliteClient.readOnly);

export const upsertRsiBudget = Effect.fn("NukoRsi.upsertBudget")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  patch: Partial<Omit<RsiBudgetConfig, "botThreadId" | "updatedAt">>,
) {
  const current = yield* getRsiBudget(sql, botThreadId);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const next: RsiBudgetConfig = {
    botThreadId,
    dailyTokenBudget: patch.dailyTokenBudget ?? current.dailyTokenBudget,
    dailyUsdBudget: patch.dailyUsdBudget ?? current.dailyUsdBudget,
    maxConcurrentExperiments: patch.maxConcurrentExperiments ?? current.maxConcurrentExperiments,
    maxDailyAdoptions: patch.maxDailyAdoptions ?? current.maxDailyAdoptions,
    maxRecursionDepth: patch.maxRecursionDepth ?? current.maxRecursionDepth,
    maxBotPingPongPerHour: patch.maxBotPingPongPerHour ?? current.maxBotPingPongPerHour,
    autonomousEnabled: patch.autonomousEnabled ?? current.autonomousEnabled,
    autoApplyMemoryKnowledge: patch.autoApplyMemoryKnowledge ?? current.autoApplyMemoryKnowledge,
    updatedAt: nowIso,
  };
  yield* sql`
    INSERT INTO nuko_rsi_budgets (
      bot_thread_id, daily_token_budget, daily_usd_budget, max_concurrent_experiments,
      max_daily_adoptions, max_recursion_depth, max_bot_ping_pong_per_hour,
      autonomous_enabled, auto_apply_memory_knowledge, updated_at
    ) VALUES (
      ${next.botThreadId}, ${next.dailyTokenBudget}, ${next.dailyUsdBudget},
      ${next.maxConcurrentExperiments}, ${next.maxDailyAdoptions}, ${next.maxRecursionDepth},
      ${next.maxBotPingPongPerHour}, ${next.autonomousEnabled ? 1 : 0},
      ${next.autoApplyMemoryKnowledge ? 1 : 0}, ${next.updatedAt}
    )
    ON CONFLICT (bot_thread_id) DO UPDATE SET
      daily_token_budget = excluded.daily_token_budget,
      daily_usd_budget = excluded.daily_usd_budget,
      max_concurrent_experiments = excluded.max_concurrent_experiments,
      max_daily_adoptions = excluded.max_daily_adoptions,
      max_recursion_depth = excluded.max_recursion_depth,
      max_bot_ping_pong_per_hour = excluded.max_bot_ping_pong_per_hour,
      autonomous_enabled = excluded.autonomous_enabled,
      auto_apply_memory_knowledge = excluded.auto_apply_memory_knowledge,
      updated_at = excluded.updated_at
  `;
  return next;
});

interface WeaknessRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly domain: string;
  readonly source: string;
  readonly title: string;
  readonly evidence: string;
  readonly fingerprint: string;
  readonly frequency: number;
  readonly severity: number;
  readonly priority_score: number;
  readonly failure_count: number;
  readonly status: string;
  readonly cooldown_until: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const weaknessFromRow = (row: WeaknessRow): RsiWeakness => ({
  id: row.id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  domain: row.domain as RsiDomain,
  source: row.source as RsiWeaknessSource,
  title: row.title,
  evidence: row.evidence,
  fingerprint: row.fingerprint,
  frequency: row.frequency,
  severity: Math.min(5, Math.max(1, row.severity)),
  priorityScore: row.priority_score,
  failureCount: row.failure_count,
  status: row.status as RsiWeaknessStatus,
  cooldownUntil: row.cooldown_until,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const DOMAIN_WEIGHTS: Record<RsiDomain, number> = {
  software: 1.25,
  memory: 1.15,
  behavior: 1.15,
  knowledge: 1.05,
  dreaming: 1.0,
  meta_rsi: 1.2,
};

export const computeWeaknessPriority = (input: {
  readonly domain: RsiDomain;
  readonly severity: number;
  readonly frequency: number;
  readonly failureCount: number;
  /** Optional estimated weekly USD spend drain for ROI-weighted prioritization. */
  readonly estimatedWeeklyUsdDrain?: number | undefined;
}): number => {
  const base = input.severity * Math.log2(2 + Math.max(0, input.frequency));
  const weighted = base * (DOMAIN_WEIGHTS[input.domain] ?? 1);
  const roiBoost =
    input.estimatedWeeklyUsdDrain !== undefined && input.estimatedWeeklyUsdDrain > 0
      ? 1 + Math.min(2, Math.log1p(input.estimatedWeeklyUsdDrain) * 0.5)
      : 1;
  // Decay priority on repeated failed attempts so bots stop unproductive approaches.
  const penalty = Math.pow(0.6, Math.max(0, input.failureCount));
  return Math.round(weighted * roiBoost * penalty * 100) / 100;
};

export const upsertWeakness = Effect.fn("NukoRsi.upsertWeakness")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly botThreadId: ThreadId;
    readonly domain: RsiDomain;
    readonly source: RsiWeaknessSource;
    readonly title: string;
    readonly evidence: string;
    readonly fingerprint: string;
    readonly severity: number;
    readonly nowIso: string;
    /**
     * nuko: an observation from an earlier record delivered late. It counts, but leaves the
     * weakness's status alone and never moves `updated_at` back.
     */
    readonly historical?: boolean;
  },
) {
  const severity = Math.min(5, Math.max(1, Math.round(input.severity)));
  const existing = yield* sql<WeaknessRow>`
    SELECT * FROM nuko_rsi_weaknesses
    WHERE bot_thread_id = ${input.botThreadId} AND fingerprint = ${input.fingerprint}
    LIMIT 1
  `;
  const row = existing[0];
  if (row !== undefined) {
    const frequency = row.frequency + 1;
    const nextSeverity = Math.max(row.severity, severity);
    const nextStatus: RsiWeaknessStatus =
      row.status === "resolved" && input.historical !== true
        ? "open"
        : (row.status as RsiWeaknessStatus);
    const updatedAt =
      input.historical === true && row.updated_at > input.nowIso ? row.updated_at : input.nowIso;
    const priorityScore = computeWeaknessPriority({
      domain: row.domain as RsiDomain,
      severity: nextSeverity,
      frequency,
      failureCount: row.failure_count,
    });
    const combinedEvidence =
      row.evidence.includes(input.evidence) || input.evidence.trim() === ""
        ? row.evidence
        : `${row.evidence}\n${input.evidence}`.slice(-3_800);
    yield* sql`
      UPDATE nuko_rsi_weaknesses
      SET frequency = ${frequency},
          severity = ${nextSeverity},
          priority_score = ${priorityScore},
          evidence = ${combinedEvidence},
          status = ${nextStatus},
          updated_at = ${updatedAt}
      WHERE id = ${row.id}
    `;
    return weaknessFromRow({
      ...row,
      frequency,
      severity: nextSeverity,
      priority_score: priorityScore,
      evidence: combinedEvidence,
      status: nextStatus,
      updated_at: updatedAt,
    });
  }

  const priorityScore = computeWeaknessPriority({
    domain: input.domain,
    severity,
    frequency: 1,
    failureCount: 0,
  });
  yield* sql`
    INSERT INTO nuko_rsi_weaknesses (
      id, bot_thread_id, domain, source, title, evidence, fingerprint,
      frequency, severity, priority_score, failure_count, status,
      cooldown_until, created_at, updated_at
    ) VALUES (
      ${input.id}, ${input.botThreadId}, ${input.domain}, ${input.source},
      ${input.title.slice(0, 320)}, ${input.evidence.slice(0, 4_000)},
      ${input.fingerprint.slice(0, 320)}, 1, ${severity}, ${priorityScore}, 0, 'open',
      NULL, ${input.nowIso}, ${input.nowIso}
    )
  `;
  return {
    id: input.id,
    botThreadId: input.botThreadId,
    domain: input.domain,
    source: input.source,
    title: input.title.slice(0, 320),
    evidence: input.evidence.slice(0, 4_000),
    fingerprint: input.fingerprint.slice(0, 320),
    frequency: 1,
    severity,
    priorityScore,
    failureCount: 0,
    status: "open",
    cooldownUntil: null,
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  } satisfies RsiWeakness;
});

export const listWeaknesses = Effect.fn("NukoRsi.listWeaknesses")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 60,
) {
  const rows = yield* sql<WeaknessRow>`
    SELECT * FROM nuko_rsi_weaknesses
    WHERE bot_thread_id = ${botThreadId}
    ORDER BY
      CASE status WHEN 'open' THEN 0 WHEN 'targeted' THEN 1 WHEN 'resolved' THEN 2 ELSE 3 END,
      priority_score DESC,
      updated_at DESC
    LIMIT ${limit}
  `;
  return rows.map(weaknessFromRow);
}, NodeSqliteClient.readOnly);

export const updateWeaknessStatus = Effect.fn("NukoRsi.updateWeaknessStatus")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly weaknessId: string;
    readonly status: RsiWeaknessStatus;
    readonly preserveDismissed?: boolean;
    readonly incrementFailure?: boolean;
    readonly cooldownUntil?: string | null;
    readonly nowIso: string;
  },
) {
  const rows = yield* sql<WeaknessRow>`
    SELECT * FROM nuko_rsi_weaknesses
    WHERE id = ${input.weaknessId} AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  const nextStatus: RsiWeaknessStatus =
    input.preserveDismissed === true && row.status === "dismissed" ? "dismissed" : input.status;
  const failureCount = row.failure_count + (input.incrementFailure ? 1 : 0);
  const priorityScore = computeWeaknessPriority({
    domain: row.domain as RsiDomain,
    severity: row.severity,
    frequency: row.frequency,
    failureCount,
  });
  const cooldownUntil =
    input.cooldownUntil === undefined ? row.cooldown_until : input.cooldownUntil;
  yield* sql`
    UPDATE nuko_rsi_weaknesses
    SET status = ${nextStatus},
        failure_count = ${failureCount},
        priority_score = ${priorityScore},
        cooldown_until = ${cooldownUntil},
        updated_at = ${input.nowIso}
    WHERE id = ${row.id}
  `;
  return weaknessFromRow({
    ...row,
    status: nextStatus,
    failure_count: failureCount,
    priority_score: priorityScore,
    cooldown_until: cooldownUntil,
    updated_at: input.nowIso,
  });
});

interface ImprovementRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly weakness_id: string | null;
  readonly domain: string;
  readonly stage: string;
  readonly risk_tier: string;
  readonly requires_owner_approval: number;
  readonly title: string;
  readonly hypothesis: string;
  readonly target_artifact: string;
  readonly change_summary: string;
  readonly change_payload_json: string;
  readonly baseline_metrics_json: string | null;
  readonly candidate_metrics_json: string | null;
  readonly baseline_score: number | null;
  readonly candidate_score: number | null;
  readonly delta_score: number | null;
  readonly holdout_passed: number | null;
  readonly verifier_thread_id: string | null;
  readonly verifier_model: string | null;
  readonly verifier_verdict: string;
  readonly verifier_notes: string | null;
  readonly worker_thread_id: string | null;
  readonly worktree_path: string | null;
  readonly pr_url: string | null;
  readonly commit_sha: string | null;
  readonly rollback_snapshot_json: string | null;
  readonly decision_reason: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly decided_at: string | null;
}

const improvementFromRow = (row: ImprovementRow): RsiImprovement => ({
  id: row.id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  weaknessId: row.weakness_id,
  domain: row.domain as RsiDomain,
  stage: row.stage as RsiStage,
  riskTier: row.risk_tier as RsiRiskTier,
  requiresOwnerApproval: row.requires_owner_approval === 1,
  title: row.title,
  hypothesis: row.hypothesis,
  targetArtifact: row.target_artifact,
  changeSummary: row.change_summary,
  changePayloadJson: row.change_payload_json,
  baselineMetrics:
    row.baseline_metrics_json === null
      ? null
      : parseJson<RsiMetricBag | null>(row.baseline_metrics_json, null),
  candidateMetrics:
    row.candidate_metrics_json === null
      ? null
      : parseJson<RsiMetricBag | null>(row.candidate_metrics_json, null),
  baselineScore: row.baseline_score,
  candidateScore: row.candidate_score,
  deltaScore: row.delta_score,
  holdoutPassed: row.holdout_passed === null ? null : row.holdout_passed === 1,
  verifierThreadId: row.verifier_thread_id,
  verifierModel: row.verifier_model,
  verifierVerdict: row.verifier_verdict as RsiVerifierVerdict,
  verifierNotes: row.verifier_notes,
  workerThreadId: row.worker_thread_id,
  worktreePath: row.worktree_path,
  prUrl: row.pr_url,
  commitSha: row.commit_sha,
  rollbackSnapshotJson: row.rollback_snapshot_json,
  decisionReason: row.decision_reason,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  decidedAt: row.decided_at,
});

export const insertImprovement = Effect.fn("NukoRsi.insertImprovement")(function* (
  sql: SqlClient.SqlClient,
  item: RsiImprovement,
) {
  yield* sql`
    INSERT INTO nuko_rsi_improvements (
      id, bot_thread_id, weakness_id, domain, stage, risk_tier, requires_owner_approval,
      title, hypothesis, target_artifact, change_summary, change_payload_json,
      baseline_metrics_json, candidate_metrics_json, baseline_score, candidate_score,
      delta_score, holdout_passed, verifier_thread_id, verifier_model, verifier_verdict,
      verifier_notes, worker_thread_id, worktree_path, pr_url, commit_sha,
      rollback_snapshot_json, decision_reason, created_at, updated_at, decided_at
    ) VALUES (
      ${item.id}, ${item.botThreadId}, ${item.weaknessId}, ${item.domain}, ${item.stage},
      ${item.riskTier}, ${item.requiresOwnerApproval ? 1 : 0}, ${item.title.slice(0, 320)},
      ${item.hypothesis.slice(0, 4_000)}, ${item.targetArtifact.slice(0, 320)},
      ${item.changeSummary.slice(0, 4_000)}, ${item.changePayloadJson},
      ${item.baselineMetrics === null ? null : encodeRsiJson(item.baselineMetrics)},
      ${item.candidateMetrics === null ? null : encodeRsiJson(item.candidateMetrics)},
      ${item.baselineScore}, ${item.candidateScore}, ${item.deltaScore},
      ${item.holdoutPassed === null ? null : item.holdoutPassed ? 1 : 0},
      ${item.verifierThreadId}, ${item.verifierModel}, ${item.verifierVerdict},
      ${item.verifierNotes}, ${item.workerThreadId}, ${item.worktreePath},
      ${item.prUrl}, ${item.commitSha}, ${item.rollbackSnapshotJson},
      ${item.decisionReason}, ${item.createdAt}, ${item.updatedAt}, ${item.decidedAt}
    )
  `;
  return item;
});

export const saveImprovement = Effect.fn("NukoRsi.saveImprovement")(function* (
  sql: SqlClient.SqlClient,
  item: RsiImprovement,
) {
  yield* sql`
    UPDATE nuko_rsi_improvements SET
      stage = ${item.stage},
      risk_tier = ${item.riskTier},
      requires_owner_approval = ${item.requiresOwnerApproval ? 1 : 0},
      change_summary = ${item.changeSummary.slice(0, 4_000)},
      change_payload_json = ${item.changePayloadJson},
      baseline_metrics_json = ${item.baselineMetrics === null ? null : encodeRsiJson(item.baselineMetrics)},
      candidate_metrics_json = ${item.candidateMetrics === null ? null : encodeRsiJson(item.candidateMetrics)},
      baseline_score = ${item.baselineScore},
      candidate_score = ${item.candidateScore},
      delta_score = ${item.deltaScore},
      holdout_passed = ${item.holdoutPassed === null ? null : item.holdoutPassed ? 1 : 0},
      verifier_thread_id = ${item.verifierThreadId},
      verifier_model = ${item.verifierModel},
      verifier_verdict = ${item.verifierVerdict},
      verifier_notes = ${item.verifierNotes},
      worker_thread_id = ${item.workerThreadId},
      worktree_path = ${item.worktreePath},
      pr_url = ${item.prUrl},
      commit_sha = ${item.commitSha},
      rollback_snapshot_json = ${item.rollbackSnapshotJson},
      decision_reason = ${item.decisionReason},
      updated_at = ${item.updatedAt},
      decided_at = ${item.decidedAt}
    WHERE id = ${item.id} AND bot_thread_id = ${item.botThreadId}
  `;
  return item;
});

export const getImprovement = Effect.fn("NukoRsi.getImprovement")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  improvementId: string,
) {
  const rows = yield* sql<ImprovementRow>`
    SELECT * FROM nuko_rsi_improvements
    WHERE id = ${improvementId} AND bot_thread_id = ${botThreadId}
    LIMIT 1
  `;
  return rows[0] === undefined ? null : improvementFromRow(rows[0]);
});

export interface ImprovementApprovalMeta {
  readonly approvalQuestionId: string | null;
  readonly rollbackQuestionId: string | null;
  readonly approvalRevision: number;
  readonly rollbackRevision: number;
  readonly verifierRunId: string | null;
}

export const getImprovementApprovalMeta = Effect.fn("NukoRsi.getImprovementApprovalMeta")(
  function* (sql: SqlClient.SqlClient, botThreadId: ThreadId, improvementId: string) {
    const rows = yield* sql<{
      readonly approval_question_id: string | null;
      readonly rollback_question_id: string | null;
      readonly approval_revision: number | null;
      readonly rollback_revision: number | null;
      readonly verifier_run_id: string | null;
    }>`
      SELECT approval_question_id, rollback_question_id, approval_revision, rollback_revision, verifier_run_id
      FROM nuko_rsi_improvements
      WHERE id = ${improvementId} AND bot_thread_id = ${botThreadId}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) return null;
    return {
      approvalQuestionId: row.approval_question_id,
      rollbackQuestionId: row.rollback_question_id,
      approvalRevision:
        typeof row.approval_revision === "number" && row.approval_revision >= 1
          ? row.approval_revision
          : 1,
      rollbackRevision:
        typeof row.rollback_revision === "number" && row.rollback_revision >= 1
          ? row.rollback_revision
          : 1,
      verifierRunId: row.verifier_run_id,
    } satisfies ImprovementApprovalMeta;
  },
);

export const setImprovementApprovalQuestionId = Effect.fn(
  "NukoRsi.setImprovementApprovalQuestionId",
)(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  improvementId: string,
  questionId: string | null,
  expectedRevision?: number,
) {
  if (expectedRevision === undefined) {
    const rows = yield* sql<{ readonly id: string }>`
      UPDATE nuko_rsi_improvements
      SET approval_question_id = ${questionId}
      WHERE id = ${improvementId} AND bot_thread_id = ${botThreadId}
      RETURNING id
    `;
    return rows.length > 0;
  }
  const rows = yield* sql<{ readonly id: string }>`
    UPDATE nuko_rsi_improvements
    SET approval_question_id = ${questionId}
    WHERE id = ${improvementId}
      AND bot_thread_id = ${botThreadId}
      AND approval_revision = ${expectedRevision}
      AND (${questionId} IS NULL OR (stage = 'verified' AND approval_question_id IS NULL))
    RETURNING id
  `;
  return rows.length > 0;
});

export const setImprovementRollbackQuestionId = Effect.fn(
  "NukoRsi.setImprovementRollbackQuestionId",
)(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  improvementId: string,
  questionId: string | null,
  expectedRevision?: number,
) {
  if (expectedRevision === undefined) {
    const rows = yield* sql<{ readonly id: string }>`
      UPDATE nuko_rsi_improvements
      SET rollback_question_id = ${questionId}
      WHERE id = ${improvementId} AND bot_thread_id = ${botThreadId}
      RETURNING id
    `;
    return rows.length > 0;
  }
  const rows = yield* sql<{ readonly id: string }>`
    UPDATE nuko_rsi_improvements
    SET rollback_question_id = ${questionId}
    WHERE id = ${improvementId}
      AND bot_thread_id = ${botThreadId}
      AND rollback_revision = ${expectedRevision}
      AND (${questionId} IS NULL OR (stage = 'adopted' AND rollback_question_id IS NULL))
    RETURNING id
  `;
  return rows.length > 0;
});

export const bumpImprovementApprovalRevision = Effect.fn("NukoRsi.bumpImprovementApprovalRevision")(
  function* (sql: SqlClient.SqlClient, botThreadId: ThreadId, improvementId: string) {
    yield* sql`
    UPDATE nuko_rsi_improvements
    SET approval_revision = COALESCE(approval_revision, 1) + 1,
        rollback_revision = COALESCE(rollback_revision, 1) + 1,
        approval_question_id = NULL,
        rollback_question_id = NULL,
        verifier_run_id = NULL
    WHERE id = ${improvementId} AND bot_thread_id = ${botThreadId}
  `;
  },
);

export const bumpImprovementRollbackRevision = Effect.fn("NukoRsi.bumpImprovementRollbackRevision")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly improvementId: string;
      readonly expectedRevision: number;
      readonly expectedQuestionId: string;
    },
  ) {
    const rows = yield* sql<{ readonly rollback_revision: number }>`
    UPDATE nuko_rsi_improvements
    SET rollback_revision = COALESCE(rollback_revision, 1) + 1,
        rollback_question_id = NULL
    WHERE id = ${input.improvementId}
      AND bot_thread_id = ${input.botThreadId}
      AND rollback_revision = ${input.expectedRevision}
      AND rollback_question_id = ${input.expectedQuestionId}
    RETURNING rollback_revision
  `;
    return rows[0]?.rollback_revision ?? null;
  },
);

export const attachImprovementVerifierThread = Effect.fn("NukoRsi.attachImprovementVerifierThread")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly improvementId: string;
      readonly verifierThreadId: string;
      readonly verifierRunId?: string | null | undefined;
      readonly verifierModel: string | null;
      readonly expectedApprovalRevision?: number | undefined;
    },
  ) {
    const runId = input.verifierRunId ?? null;
    const rows =
      input.expectedApprovalRevision === undefined
        ? yield* sql<{ readonly id: string }>`
            UPDATE nuko_rsi_improvements
            SET verifier_thread_id = ${input.verifierThreadId},
                verifier_run_id = COALESCE(${runId}, verifier_run_id),
                verifier_model = COALESCE(${input.verifierModel}, verifier_model)
            WHERE id = ${input.improvementId}
              AND bot_thread_id = ${input.botThreadId}
              AND stage = 'evaluated'
              AND verifier_verdict = 'pending'
              AND (verifier_run_id IS NULL OR verifier_run_id = ${runId})
            RETURNING id
          `
        : yield* sql<{ readonly id: string }>`
            UPDATE nuko_rsi_improvements
            SET verifier_thread_id = ${input.verifierThreadId},
                verifier_run_id = COALESCE(${runId}, verifier_run_id),
                verifier_model = COALESCE(${input.verifierModel}, verifier_model)
            WHERE id = ${input.improvementId}
              AND bot_thread_id = ${input.botThreadId}
              AND stage = 'evaluated'
              AND verifier_verdict = 'pending'
              AND approval_revision = ${input.expectedApprovalRevision}
              AND (verifier_run_id IS NULL OR verifier_run_id = ${runId})
            RETURNING id
          `;
    return rows.length > 0;
  },
);

export const listImprovements = Effect.fn("NukoRsi.listImprovements")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 60,
  withEveryRuleInUse = false,
) {
  const rows = yield* sql<ImprovementRow>`
    SELECT * FROM nuko_rsi_improvements
    WHERE bot_thread_id = ${botThreadId} AND (
      id IN (
        SELECT id FROM nuko_rsi_improvements
        WHERE bot_thread_id = ${botThreadId}
        ORDER BY updated_at DESC
        LIMIT ${limit}
      )
      OR (${withEveryRuleInUse ? 1 : 0} AND id IN (
        SELECT json_extract(rule.value, '$.id')
        FROM nuko_rsi_policy_versions policy, json_each(policy.policy_json, '$.strategies') rule
        WHERE policy.bot_thread_id = ${botThreadId} AND policy.policy_kind = 'behavior'
          AND policy.active = 1 AND json_extract(rule.value, '$.retiredAt') IS NULL
      ))
    )
    ORDER BY updated_at DESC
  `;
  return rows.map(improvementFromRow);
}, NodeSqliteClient.readOnly);

export const listActiveImprovementsAllBots = Effect.fn("NukoRsi.listActiveImprovementsAllBots")(
  function* (sql: SqlClient.SqlClient) {
    const rows = yield* sql<ImprovementRow>`
      SELECT * FROM nuko_rsi_improvements
      WHERE stage IN ('hypothesized', 'experimenting', 'evaluated', 'verified')
      ORDER BY updated_at ASC
    `;
    return rows.map(improvementFromRow);
  },
  NodeSqliteClient.readOnly,
);

/**
 * Selects the oldest hypothesized improvement eligible for deterministic offline evaluation
 * (auto_safe policy proposals first, then guarded behavior/dream hypotheses). Never selects
 * protected_control items or software changes requiring external repo test runs.
 */
export const findNextQueuedEvaluatableImprovement = Effect.fn(
  "NukoRsi.findNextQueuedEvaluatableImprovement",
)(function* (sql: SqlClient.SqlClient, botThreadId: ThreadId) {
  const rows = yield* sql<ImprovementRow>`
    SELECT * FROM nuko_rsi_improvements
    WHERE bot_thread_id = ${botThreadId}
      AND stage = 'hypothesized'
      AND risk_tier != 'protected_control'
      AND domain != 'software'
      AND (
        target_artifact IN ('policy:memory', 'policy:dream', 'policy:behavior')
        OR (
          domain = 'behavior'
          AND target_artifact LIKE 'hypothesis:%'
          AND TRIM(COALESCE(json_extract(change_payload_json, '$.text'), '')) != ''
          AND LENGTH(TRIM(COALESCE(json_extract(change_payload_json, '$.text'), ''))) <= 280
          AND instr(hypothesis, TRIM(COALESCE(json_extract(change_payload_json, '$.text'), ''))) > 0
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM nuko_rsi_improvements AS active
        WHERE active.bot_thread_id = nuko_rsi_improvements.bot_thread_id
          AND active.target_artifact = nuko_rsi_improvements.target_artifact
          AND active.stage = 'experimenting'
      )
    ORDER BY
      CASE WHEN risk_tier = 'auto_safe' THEN 0 ELSE 1 END ASC,
      created_at ASC
    LIMIT 1
  `;
  return rows[0] === undefined ? null : improvementFromRow(rows[0]);
}, NodeSqliteClient.readOnly);

export const countActiveExperiments = Effect.fn("NukoRsi.countActiveExperiments")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
) {
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM nuko_rsi_improvements
    WHERE bot_thread_id = ${botThreadId} AND stage = 'experimenting'
  `;
  return rows[0]?.count ?? 0;
});

export const hasConflictingExperiment = Effect.fn("NukoRsi.hasConflictingExperiment")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  targetArtifact: string,
  excludeId?: string,
) {
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM nuko_rsi_improvements
    WHERE bot_thread_id = ${botThreadId}
      AND target_artifact = ${targetArtifact}
      AND stage = 'experimenting'
      AND (${excludeId ?? null} IS NULL OR id != ${excludeId ?? ""})
  `;
  return (rows[0]?.count ?? 0) > 0;
});

export const countAdoptionsSince = Effect.fn("NukoRsi.countAdoptionsSince")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  sinceIso: string,
) {
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM nuko_rsi_improvements
    WHERE bot_thread_id = ${botThreadId}
      AND stage = 'adopted'
      AND decided_at IS NOT NULL
      AND decided_at >= ${sinceIso}
  `;
  return rows[0]?.count ?? 0;
});

interface PolicyRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly policy_kind: string;
  readonly version: number;
  readonly policy_json: string;
  readonly improvement_id: string | null;
  readonly reason: string;
  readonly active: number;
  readonly created_at: string;
}

const policyFromRow = (row: PolicyRow): RsiPolicyCheckpoint => ({
  botThreadId: ThreadId.make(row.bot_thread_id),
  policyKind: row.policy_kind as RsiPolicyKind,
  version: row.version,
  policyJson: row.policy_json,
  improvementId: row.improvement_id,
  reason: row.reason,
  active: row.active === 1,
  createdAt: row.created_at,
});

export const listPolicyCheckpoints = Effect.fn("NukoRsi.listPolicyCheckpoints")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 40,
) {
  const rows = yield* sql<PolicyRow>`
    SELECT * FROM nuko_rsi_policy_versions
    WHERE bot_thread_id = ${botThreadId} AND (active = 1 OR id IN (
      SELECT id FROM nuko_rsi_policy_versions
      WHERE bot_thread_id = ${botThreadId}
      ORDER BY created_at DESC, version DESC
      LIMIT ${limit}
    ))
    ORDER BY created_at DESC, version DESC
  `;
  return rows.map(policyFromRow);
}, NodeSqliteClient.readOnly);

const decodeMemoryPolicy = Schema.decodeUnknownOption(RsiMemoryPolicy);
const decodeDreamPolicy = Schema.decodeUnknownOption(RsiDreamPolicy);
const decodeBehaviorPolicy = Schema.decodeUnknownOption(RsiBehaviorPolicy);

const getActivePolicy = Effect.fn("NukoRsi.getActivePolicy")(function* <T>(
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  policyKind: RsiPolicyKind,
  fallback: T,
  decode: (value: unknown) => Option.Option<T>,
) {
  const rows = yield* sql<PolicyRow>`
    SELECT * FROM nuko_rsi_policy_versions
    WHERE bot_thread_id = ${botThreadId} AND policy_kind = ${policyKind} AND active = 1
    ORDER BY version DESC
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return { version: 0, policy: fallback };
  const merged = { ...fallback, ...parseJson<Partial<T>>(row.policy_json, {}) };
  return {
    version: row.version,
    policy: Option.getOrElse(decode(merged), () => fallback),
  };
});

export const getActiveMemoryPolicy = (sql: SqlClient.SqlClient, botThreadId: ThreadId) =>
  getActivePolicy<RsiMemoryPolicy>(
    sql,
    botThreadId,
    "memory",
    DEFAULT_RSI_MEMORY_POLICY,
    decodeMemoryPolicy,
  );

export const getActiveDreamPolicy = (sql: SqlClient.SqlClient, botThreadId: ThreadId) =>
  getActivePolicy<RsiDreamPolicy>(
    sql,
    botThreadId,
    "dream",
    DEFAULT_RSI_DREAM_POLICY,
    decodeDreamPolicy,
  );

export const getActiveBehaviorPolicy = (sql: SqlClient.SqlClient, botThreadId: ThreadId) =>
  getActivePolicy<RsiBehaviorPolicy>(
    sql,
    botThreadId,
    "behavior",
    DEFAULT_RSI_BEHAVIOR_POLICY,
    decodeBehaviorPolicy,
  );

export const getActivePolicyCheckpoint = Effect.fn("NukoRsi.getActivePolicyCheckpoint")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  policyKind: RsiPolicyKind,
) {
  const rows = yield* sql<PolicyRow>`
    SELECT * FROM nuko_rsi_policy_versions
    WHERE bot_thread_id = ${botThreadId} AND policy_kind = ${policyKind} AND active = 1
    ORDER BY version DESC
    LIMIT 1
  `;
  return rows[0] === undefined ? null : policyFromRow(rows[0]);
}, NodeSqliteClient.readOnly);

export const savePolicyCheckpoint = Effect.fn("NukoRsi.savePolicyCheckpoint")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly botThreadId: ThreadId;
    readonly policyKind: RsiPolicyKind;
    readonly policyJson: string;
    readonly improvementId: string | null;
    readonly reason: string;
    readonly nowIso: string;
  },
) {
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const maxRows = yield* sql<{ readonly max_ver: number | null }>`
        SELECT MAX(version) AS max_ver FROM nuko_rsi_policy_versions
        WHERE bot_thread_id = ${input.botThreadId} AND policy_kind = ${input.policyKind}
      `;
      const version = (maxRows[0]?.max_ver ?? 0) + 1;
      yield* sql`
        UPDATE nuko_rsi_policy_versions
        SET active = 0
        WHERE bot_thread_id = ${input.botThreadId} AND policy_kind = ${input.policyKind}
      `;
      yield* sql`
        INSERT INTO nuko_rsi_policy_versions (
          id, bot_thread_id, policy_kind, version, policy_json,
          improvement_id, reason, active, created_at
        ) VALUES (
          ${input.id}, ${input.botThreadId}, ${input.policyKind}, ${version},
          ${input.policyJson}, ${input.improvementId}, ${input.reason.slice(0, 320)},
          1, ${input.nowIso}
        )
      `;
      return {
        botThreadId: input.botThreadId,
        policyKind: input.policyKind,
        version,
        policyJson: input.policyJson,
        improvementId: input.improvementId,
        reason: input.reason.slice(0, 320),
        active: true,
        createdAt: input.nowIso,
      } satisfies RsiPolicyCheckpoint;
    }),
  );
});

export const updateActivePolicyJson = Effect.fn("NukoRsi.updateActivePolicyJson")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly policyKind: RsiPolicyKind;
    readonly expectedVersion: number;
    readonly policyJson: string;
  },
) {
  yield* sql`
    UPDATE nuko_rsi_policy_versions
    SET policy_json = ${input.policyJson}
    WHERE bot_thread_id = ${input.botThreadId}
      AND policy_kind = ${input.policyKind}
      AND version = ${input.expectedVersion}
      AND active = 1
  `;
});

export const recordCorrectionOnce = Effect.fn("NukoRsi.recordCorrectionOnce")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  messageId: string,
  nowIso: string,
) {
  const id = /^[a-zA-Z0-9:_-]{1,80}$/u.test(messageId)
    ? `corr-${messageId}`
    : `corr-sha256.${NodeCrypto.createHash("sha256").update(messageId).digest("hex")}`;
  const rows = yield* sql<{ readonly id: string }>`
    INSERT INTO nuko_rsi_telemetry (
      id, bot_thread_id, thread_id, category, correction_occurred, usd_pricing_available, started_at, created_at
    ) VALUES (
      ${id}, ${botThreadId}, ${botThreadId}, 'chat', 1, 1, ${nowIso}, ${nowIso}
    )
    ON CONFLICT (id) DO NOTHING RETURNING id
  `;
  return rows.length > 0;
});

export const activatePolicyVersion = Effect.fn("NukoRsi.activatePolicyVersion")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  policyKind: RsiPolicyKind,
  version: number,
) {
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<PolicyRow>`
        SELECT * FROM nuko_rsi_policy_versions
        WHERE bot_thread_id = ${botThreadId} AND policy_kind = ${policyKind} AND version = ${version}
        LIMIT 1
      `;
      const target = rows[0];
      if (target === undefined) return null;
      if (target.active === 1) {
        return policyFromRow(target);
      }
      yield* sql`
        UPDATE nuko_rsi_policy_versions
        SET active = 0
        WHERE bot_thread_id = ${botThreadId} AND policy_kind = ${policyKind} AND active = 1
      `;
      yield* sql`
        UPDATE nuko_rsi_policy_versions
        SET active = 1
        WHERE id = ${target.id}
      `;
      return policyFromRow({ ...target, active: 1 });
    }),
  );
});

interface EvaluationRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly improvement_id: string | null;
  readonly suite: string;
  readonly split: string;
  readonly baseline_score: number;
  readonly candidate_score: number;
  readonly delta_score: number;
  readonly passed: number;
  readonly cases_passed: number;
  readonly cases_total: number;
  readonly metrics_json: string;
  readonly summary: string;
  readonly token_cost: number;
  readonly usd_cost: number;
  readonly created_at: string;
}

const evaluationFromRow = (row: EvaluationRow): RsiEvaluationRun => ({
  id: row.id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  improvementId: row.improvement_id,
  suite: row.suite as RsiEvalSuite,
  split: row.split as RsiEvalSplit,
  baselineScore: row.baseline_score,
  candidateScore: row.candidate_score,
  deltaScore: row.delta_score,
  passed: row.passed === 1,
  casesPassed: row.cases_passed,
  casesTotal: row.cases_total,
  metrics: parseJson<RsiMetricBag>(row.metrics_json, {}),
  summary: row.summary,
  tokenCost: row.token_cost,
  usdCost: row.usd_cost,
  createdAt: row.created_at,
});

export const insertEvaluationRun = Effect.fn("NukoRsi.insertEvaluationRun")(function* (
  sql: SqlClient.SqlClient,
  run: RsiEvaluationRun,
) {
  yield* sql`
    INSERT INTO nuko_rsi_evaluations (
      id, bot_thread_id, improvement_id, suite, split, baseline_score,
      candidate_score, delta_score, passed, cases_passed, cases_total,
      metrics_json, summary, token_cost, usd_cost, created_at
    ) VALUES (
      ${run.id}, ${run.botThreadId}, ${run.improvementId}, ${run.suite}, ${run.split},
      ${run.baselineScore}, ${run.candidateScore}, ${run.deltaScore}, ${run.passed ? 1 : 0},
      ${run.casesPassed}, ${run.casesTotal}, ${encodeRsiJson(run.metrics)},
      ${run.summary.slice(0, 4_000)}, ${run.tokenCost}, ${run.usdCost}, ${run.createdAt}
    )
  `;
  return run;
});

export const listEvaluations = Effect.fn("NukoRsi.listEvaluations")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 60,
) {
  const rows = yield* sql<EvaluationRow>`
    SELECT * FROM nuko_rsi_evaluations
    WHERE bot_thread_id = ${botThreadId}
    ORDER BY created_at DESC
    LIMIT ${limit}
  `;
  return rows.map(evaluationFromRow);
}, NodeSqliteClient.readOnly);

export interface KnowledgeRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly scope: string;
  readonly project_id: string | null;
  readonly topic: string;
  readonly claim: string;
  readonly evidence_json: string;
  readonly source_type: string;
  readonly source_ref: string | null;
  readonly confidence: number;
  readonly freshness_days: number;
  readonly verified_at: string;
  readonly expires_at: string | null;
  readonly version: number;
  readonly status: string;
  readonly contradicts_id: string | null;
  readonly shared_from_bot_id: string | null;
  readonly origin_class?: string | null | undefined;
  readonly session_kind?: string | null | undefined;
  readonly tainted_by_external?: number | null | undefined;
  readonly aliases_json?: string | null | undefined;
  readonly sensitivity?: string | null | undefined;
  readonly audience?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

export const computeEffectiveConfidence = (input: {
  readonly confidence: number;
  readonly verifiedAt: string;
  readonly freshnessDays: number;
  readonly expiresAt: string | null;
  readonly status: RsiKnowledgeStatus;
  readonly nowMs: number;
}): number => {
  if (input.status === "retracted") return 0;
  if (input.expiresAt !== null) {
    const expMs = Date.parse(input.expiresAt);
    if (Number.isFinite(expMs) && expMs <= input.nowMs) return 0;
  }
  const verifiedMs = Date.parse(input.verifiedAt);
  const ageDays = Number.isFinite(verifiedMs)
    ? Math.max(0, (input.nowMs - verifiedMs) / 86_400_000)
    : 0;
  const halfLife = Math.max(1, input.freshnessDays);
  const decay = Math.exp((-Math.LN2 * ageDays) / halfLife);
  const statusFactor = input.status === "contradicted" ? 0.35 : input.status === "stale" ? 0.5 : 1;
  return (
    Math.round(Math.min(1, Math.max(0, input.confidence * decay * statusFactor)) * 1000) / 1000
  );
};

export const knowledgeFromRow = (row: KnowledgeRow, nowMs: number): RsiKnowledgeEntry => {
  const status = row.status as RsiKnowledgeStatus;
  return {
    id: row.id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    scope: row.scope as RsiKnowledgeScope,
    projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
    topic: row.topic,
    claim: row.claim,
    evidence: parseJson<ReadonlyArray<string>>(row.evidence_json, []),
    sourceType: row.source_type as RsiKnowledgeSourceType,
    sourceRef: row.source_ref,
    confidence: row.confidence,
    effectiveConfidence: computeEffectiveConfidence({
      confidence: row.confidence,
      verifiedAt: row.verified_at,
      freshnessDays: row.freshness_days,
      expiresAt: row.expires_at,
      status,
      nowMs,
    }),
    freshnessDays: row.freshness_days,
    verifiedAt: row.verified_at,
    expiresAt: row.expires_at,
    version: row.version,
    status,
    contradictsId: row.contradicts_id,
    sharedFromBotId: row.shared_from_bot_id === null ? null : ThreadId.make(row.shared_from_bot_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

interface DreamReportRow {
  readonly occurrence_id: string;
  readonly bot_thread_id: string;
  readonly status: string;
  readonly skip_reason: string | null;
  readonly exchanges_reviewed: number;
  readonly worker_threads_reviewed: number;
  readonly learned_count: number;
  readonly outdated_count: number;
  readonly ideas_count: number;
  readonly hypotheses_count: number;
  readonly weaknesses_count: number;
  readonly rejected_count: number;
  readonly rejected_reasons_json: string;
  readonly applied_count: number;
  readonly usefulness_score: number | null;
  readonly token_cost: number;
  readonly usd_cost: number;
  readonly summary: string;
  readonly fingerprints_json: string;
  readonly surprise_tier?: string | null;
  readonly surprise_signals_json?: string | null;
  readonly created_at: string;
}

const dreamReportFromRow = (row: DreamReportRow): RsiDreamReport => {
  const surpriseTier =
    row.surprise_tier === "skip" || row.surprise_tier === "micro" || row.surprise_tier === "full"
      ? row.surprise_tier
      : undefined;
  const surpriseSignals =
    row.surprise_signals_json != null && row.surprise_signals_json !== ""
      ? parseJson<Record<string, unknown> | null>(row.surprise_signals_json, null)
      : null;
  return {
    occurrenceId: row.occurrence_id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    status: row.status as RsiDreamReport["status"],
    skipReason: row.skip_reason,
    exchangesReviewed: row.exchanges_reviewed,
    workerThreadsReviewed: row.worker_threads_reviewed,
    learnedCount: row.learned_count,
    outdatedCount: row.outdated_count,
    ideasCount: row.ideas_count,
    hypothesesCount: row.hypotheses_count,
    weaknessesCount: row.weaknesses_count,
    rejectedCount: row.rejected_count,
    rejectedReasons: parseJson<ReadonlyArray<string>>(row.rejected_reasons_json, []),
    appliedCount: row.applied_count,
    usefulnessScore: row.usefulness_score,
    tokenCost: row.token_cost,
    usdCost: row.usd_cost,
    summary: row.summary,
    ...(surpriseTier !== undefined ? { surpriseTier } : {}),
    ...(surpriseSignals !== null ? { surpriseSignals } : {}),
    createdAt: row.created_at,
  };
};

export const listDreamReports = Effect.fn("NukoRsi.listDreamReports")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 30,
) {
  const rows = yield* sql<DreamReportRow>`
    SELECT * FROM nuko_rsi_dream_reports
    WHERE bot_thread_id = ${botThreadId}
    ORDER BY created_at DESC
    LIMIT ${limit}
  `;
  return rows.map(dreamReportFromRow);
}, NodeSqliteClient.readOnly);

export const recordTelemetryRow = Effect.fn("NukoRsi.recordTelemetryRow")(function* (
  sql: SqlClient.SqlClient,
  entry: {
    readonly id: string;
    readonly botThreadId: ThreadId;
    readonly threadId: ThreadId;
    readonly runId?: string | null;
    readonly providerTurnId?: string | null;
    readonly category: RsiTelemetryCategory;
    readonly triggerKind?: RsiTelemetryTriggerKind;
    readonly routineTaskId?: string | null;
    readonly routineTitle?: string | null;
    readonly provider?: string | null;
    readonly model?: string | null;
    readonly inputTokens: number;
    readonly cacheEligibleInputTokens?: number;
    readonly outputTokens: number;
    readonly cachedTokens?: number;
    readonly cacheCreationTokens?: number;
    readonly reasoningTokens?: number;
    readonly usdCost: number | null;
    readonly usdPricingAvailable?: boolean | undefined;
    readonly cacheSavingsUsd?: number;
    readonly durationMs?: number;
    readonly toolErrors?: number;
    readonly compactionOccurred?: boolean;
    readonly stallOccurred?: boolean;
    readonly correctionOccurred?: boolean;
    readonly recallInjectedChars?: number;
    readonly recallStaleFiltered?: number;
    readonly recallDuplicatesFiltered?: number;
    readonly outcome?: string;
    readonly startedAt?: string | null;
    readonly ignoreOnConflict?: boolean;
    readonly createdAt: string;
  },
) {
  const usdPricingAvailableDb =
    entry.usdPricingAvailable !== undefined
      ? entry.usdPricingAvailable
        ? 1
        : 0
      : entry.usdCost === null
        ? 0
        : 1;
  const normalizedUsdCost = entry.usdCost === null ? 0 : Math.max(0, entry.usdCost);
  if (entry.ignoreOnConflict === true) {
    yield* sql`
      INSERT OR IGNORE INTO nuko_rsi_telemetry (
        id, bot_thread_id, thread_id, run_id, provider_turn_id, category, trigger_kind, provider,
        model, input_tokens, cache_eligible_input_tokens, output_tokens, cached_tokens,
        cache_creation_tokens, reasoning_tokens,
        usd_cost, usd_pricing_available, cache_savings_usd, duration_ms, tool_errors, compaction_occurred, stall_occurred,
        correction_occurred, recall_injected_chars, recall_stale_filtered, recall_duplicates_filtered,
        outcome, started_at, created_at
      ) VALUES (
        ${entry.id}, ${entry.botThreadId}, ${entry.threadId}, ${entry.runId ?? null},
        ${entry.providerTurnId ?? null}, ${entry.category}, ${entry.triggerKind ?? "other"},
        ${entry.provider ?? null}, ${entry.model ?? null},
        ${Math.max(0, Math.round(entry.inputTokens))},
        ${
          entry.cacheEligibleInputTokens === undefined
            ? null
            : Math.max(0, Math.round(entry.cacheEligibleInputTokens))
        },
        ${Math.max(0, Math.round(entry.outputTokens))},
        ${Math.max(0, Math.round(entry.cachedTokens ?? 0))},
        ${Math.max(0, Math.round(entry.cacheCreationTokens ?? 0))},
        ${Math.max(0, Math.round(entry.reasoningTokens ?? 0))},
        ${normalizedUsdCost},
        ${usdPricingAvailableDb},
        ${Math.max(0, entry.cacheSavingsUsd ?? 0)},
        ${Math.max(0, Math.round(entry.durationMs ?? 0))},
        ${Math.max(0, Math.round(entry.toolErrors ?? 0))},
        ${entry.compactionOccurred ? 1 : 0},
        ${entry.stallOccurred ? 1 : 0},
        ${entry.correctionOccurred ? 1 : 0},
        ${Math.max(0, Math.round(entry.recallInjectedChars ?? 0))},
        ${Math.max(0, Math.round(entry.recallStaleFiltered ?? 0))},
        ${Math.max(0, Math.round(entry.recallDuplicatesFiltered ?? 0))},
        ${entry.outcome ?? "completed"},
        ${entry.startedAt ?? null},
        ${entry.createdAt}
      )
    `;
    return;
  }
  yield* sql`
    INSERT OR REPLACE INTO nuko_rsi_telemetry (
      id, bot_thread_id, thread_id, run_id, provider_turn_id, category, trigger_kind,
      routine_task_id, routine_title, provider,
      model, input_tokens, cache_eligible_input_tokens, output_tokens, cached_tokens,
      cache_creation_tokens, reasoning_tokens,
      usd_cost, usd_pricing_available, cache_savings_usd, duration_ms, tool_errors, compaction_occurred, stall_occurred,
      correction_occurred, recall_injected_chars, recall_stale_filtered, recall_duplicates_filtered,
      outcome, started_at, created_at
    ) VALUES (
      ${entry.id}, ${entry.botThreadId}, ${entry.threadId}, ${entry.runId ?? null},
      ${entry.providerTurnId ?? null}, ${entry.category}, ${entry.triggerKind ?? "other"},
      ${entry.routineTaskId ?? null}, ${entry.routineTitle ?? null},
      ${entry.provider ?? null}, ${entry.model ?? null},
      ${Math.max(0, Math.round(entry.inputTokens))},
      ${
        entry.cacheEligibleInputTokens === undefined
          ? null
          : Math.max(0, Math.round(entry.cacheEligibleInputTokens))
      },
      ${Math.max(0, Math.round(entry.outputTokens))},
      ${Math.max(0, Math.round(entry.cachedTokens ?? 0))},
      ${Math.max(0, Math.round(entry.cacheCreationTokens ?? 0))},
      ${Math.max(0, Math.round(entry.reasoningTokens ?? 0))},
      ${normalizedUsdCost},
      ${usdPricingAvailableDb},
      ${Math.max(0, entry.cacheSavingsUsd ?? 0)},
      ${Math.max(0, Math.round(entry.durationMs ?? 0))},
      ${Math.max(0, Math.round(entry.toolErrors ?? 0))},
      ${entry.compactionOccurred ? 1 : 0},
      ${entry.stallOccurred ? 1 : 0},
      ${entry.correctionOccurred ? 1 : 0},
      ${Math.max(0, Math.round(entry.recallInjectedChars ?? 0))},
      ${Math.max(0, Math.round(entry.recallStaleFiltered ?? 0))},
      ${Math.max(0, Math.round(entry.recallDuplicatesFiltered ?? 0))},
      ${entry.outcome ?? "completed"},
      ${entry.startedAt ?? null},
      ${entry.createdAt}
    )
  `;
});

const avoidedWorkListenersBySql = new WeakMap<
  SqlClient.SqlClient,
  Set<(botThreadId: ThreadId) => void>
>();

/**
 * Registers an in-process listener scoped to a `SqlClient` instance so live RSI subscriptions
 * refresh immediately even when avoided-work rows are persisted outside `RsiService` (e.g. timer skips).
 */
export function subscribeAvoidedWorkRecorded(
  sql: SqlClient.SqlClient,
  listener: (botThreadId: ThreadId) => void,
): () => void {
  let set = avoidedWorkListenersBySql.get(sql);
  if (set === undefined) {
    set = new Set();
    avoidedWorkListenersBySql.set(sql, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

export type AvoidedWorkMeasurementMode = "measured" | "estimated";

export const recordAvoidedWorkRow = Effect.fn("NukoRsi.recordAvoidedWorkRow")(function* (
  sql: SqlClient.SqlClient,
  entry: {
    readonly id: string;
    readonly botThreadId: ThreadId;
    readonly kind: RsiAvoidedWorkKind;
    readonly measuredTokensSaved?: number;
    readonly estimatedTokensSaved?: number;
    readonly estimatedUsdSaved?: number;
    readonly measurementMode?: AvoidedWorkMeasurementMode | undefined;
    readonly detail?: string;
    readonly createdAt: string;
  },
) {
  const measuredTokens = Math.max(0, Math.round(entry.measuredTokensSaved ?? 0));
  const estimatedTokens = Math.max(0, Math.round(entry.estimatedTokensSaved ?? 0));
  const measurementMode: AvoidedWorkMeasurementMode =
    entry.measurementMode ??
    (measuredTokens > 0 && estimatedTokens === 0 ? "measured" : "estimated");
  const inserted = yield* sql<{ readonly id: string }>`
    INSERT OR IGNORE INTO nuko_rsi_avoided_work (
      id, bot_thread_id, kind, measured_tokens_saved, estimated_tokens_saved,
      estimated_usd_saved, measurement_mode, detail, created_at
    ) VALUES (
      ${entry.id},
      ${entry.botThreadId},
      ${entry.kind},
      ${measuredTokens},
      ${estimatedTokens},
      ${Math.max(0, entry.estimatedUsdSaved ?? 0)},
      ${measurementMode},
      ${(entry.detail ?? "").slice(0, 320)},
      ${entry.createdAt}
    )
    RETURNING id
  `;
  if (inserted.length > 0) {
    const listeners = avoidedWorkListenersBySql.get(sql);
    if (listeners !== undefined) {
      for (const listener of listeners) {
        listener(entry.botThreadId);
      }
    }
  }
});

interface TelemetryAggRow {
  readonly category: string;
  readonly turns: number;
  readonly input_tokens: number;
  readonly cache_eligible_input_tokens: number;
  readonly output_tokens: number;
  readonly cached_tokens: number;
  readonly cache_creation_tokens: number;
  readonly reasoning_tokens: number;
  readonly usd_cost: number;
  readonly cache_savings_usd: number;
  readonly duration_ms_sum: number;
  readonly tool_errors: number;
  readonly compactions: number;
  readonly stalls: number;
  readonly recall_count: number;
  readonly recall_chars_sum: number;
  readonly recall_stale: number;
  readonly recall_dups: number;
}

const VALID_TRIGGER_KINDS: ReadonlySet<string> = new Set<RsiTelemetryTriggerKind>([
  "user",
  "wake",
  "heartbeat",
  "routine",
  "dream",
  "compaction",
  "worker",
  "rsi_experiment",
  "rsi_verifier",
  "other",
]);

const VALID_AVOIDED_WORK_KINDS: ReadonlySet<string> = new Set<RsiAvoidedWorkKind>([
  "heartbeat_skip",
  "voice_skip",
  "dream_skip",
  "wake_coalesced",
  "wake_superseded",
  "routine_dedup",
  "recall_dedup",
  "skills_note_dedup",
  "graphiti_dedup",
  "recipe_unchanged",
]);

const roundUsd4 = (value: number): number => Math.round(Math.max(0, value) * 10_000) / 10_000;

export const readTelemetrySummary = Effect.fn("NukoRsi.readTelemetrySummary")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  windowHours = 168,
) {
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const windowSince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - windowHours * 3_600_000));
  const daySince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 24 * 3_600_000));

  const [rows, dayRows, triggerRows, modelRows, dailyTelRows, avoidedRows, dailyAvoidedRows] =
    yield* Effect.all([
      sql<TelemetryAggRow>`
        SELECT
          category,
          COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE 1 END), 0) AS turns,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(CASE
            WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
            WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
            ELSE 0
          END), 0) AS cache_eligible_input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
          COALESCE(SUM(usd_cost), 0) AS usd_cost,
          COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd,
          COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE duration_ms END), 0) AS duration_ms_sum,
          COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE tool_errors END), 0) AS tool_errors,
          COALESCE(SUM(compaction_occurred), 0) AS compactions,
          COALESCE(SUM(stall_occurred), 0) AS stalls,
          COALESCE(SUM(CASE WHEN recall_injected_chars > 0 THEN 1 ELSE 0 END), 0) AS recall_count,
          COALESCE(SUM(recall_injected_chars), 0) AS recall_chars_sum,
          COALESCE(SUM(recall_stale_filtered), 0) AS recall_stale,
          COALESCE(SUM(recall_duplicates_filtered), 0) AS recall_dups
        FROM nuko_rsi_telemetry
        WHERE bot_thread_id = ${botThreadId} AND created_at >= ${windowSince}
        GROUP BY category
      `,
      sql<{
        readonly tokens: number;
        readonly usd: number;
      }>`
        SELECT
          COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
          COALESCE(SUM(usd_cost), 0) AS usd
        FROM nuko_rsi_telemetry
        WHERE bot_thread_id = ${botThreadId} AND created_at >= ${daySince}
      `,
      sql<{
        readonly trigger_kind: string;
        readonly turns: number;
        readonly input_tokens: number;
        readonly cache_eligible_input_tokens: number;
        readonly output_tokens: number;
        readonly cached_tokens: number;
        readonly cache_creation_tokens: number;
        readonly usd_cost: number;
        readonly cache_savings_usd: number;
      }>`
        SELECT
          COALESCE(NULLIF(trigger_kind, ''), 'other') AS trigger_kind,
          COUNT(*) AS turns,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(CASE
            WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
            WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
            ELSE 0
          END), 0) AS cache_eligible_input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
          COALESCE(SUM(usd_cost), 0) AS usd_cost,
          COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd
        FROM nuko_rsi_telemetry
        WHERE bot_thread_id = ${botThreadId}
          AND created_at >= ${windowSince}
          AND id NOT LIKE 'rec-%'
          AND id NOT LIKE 'stall-%'
          AND id NOT LIKE 'corr-%'
          AND id NOT LIKE 'verif-%'
        GROUP BY COALESCE(NULLIF(trigger_kind, ''), 'other')
        ORDER BY usd_cost DESC, turns DESC
      `,
      sql<{
        readonly model: string;
        readonly turns: number;
        readonly input_tokens: number;
        readonly cache_eligible_input_tokens: number;
        readonly output_tokens: number;
        readonly cached_tokens: number;
        readonly usd_cost: number;
        readonly cache_savings_usd: number;
      }>`
        SELECT
          COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model,
          COUNT(*) AS turns,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(CASE
            WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
            WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
            ELSE 0
          END), 0) AS cache_eligible_input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(usd_cost), 0) AS usd_cost,
          COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd
        FROM nuko_rsi_telemetry
        WHERE bot_thread_id = ${botThreadId}
          AND created_at >= ${windowSince}
          AND id NOT LIKE 'rec-%'
          AND id NOT LIKE 'stall-%'
          AND id NOT LIKE 'corr-%'
          AND id NOT LIKE 'verif-%'
        GROUP BY COALESCE(NULLIF(TRIM(model), ''), 'unknown')
        ORDER BY usd_cost DESC, turns DESC
        LIMIT 12
      `,
      sql<{
        readonly day: string;
        readonly turns: number;
        readonly input_tokens: number;
        readonly cache_eligible_input_tokens: number;
        readonly output_tokens: number;
        readonly cached_tokens: number;
        readonly usd_cost: number;
        readonly cache_savings_usd: number;
      }>`
        SELECT
          substr(created_at, 1, 10) AS day,
          COUNT(*) AS turns,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(CASE
            WHEN cache_eligible_input_tokens IS NOT NULL THEN cache_eligible_input_tokens
            WHEN cached_tokens > 0 OR cache_creation_tokens > 0 THEN input_tokens
            ELSE 0
          END), 0) AS cache_eligible_input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(usd_cost), 0) AS usd_cost,
          COALESCE(SUM(cache_savings_usd), 0) AS cache_savings_usd
        FROM nuko_rsi_telemetry
        WHERE bot_thread_id = ${botThreadId}
          AND created_at >= ${windowSince}
          AND id NOT LIKE 'rec-%'
          AND id NOT LIKE 'stall-%'
          AND id NOT LIKE 'corr-%'
          AND id NOT LIKE 'verif-%'
        GROUP BY substr(created_at, 1, 10)
        ORDER BY day ASC
        LIMIT 14
      `,
      sql<{
        readonly kind: string;
        readonly count: number;
        readonly measured_tokens_saved: number;
        readonly estimated_tokens_saved: number;
        readonly estimated_usd_saved: number;
      }>`
        SELECT
          kind,
          COUNT(*) AS count,
          COALESCE(SUM(measured_tokens_saved), 0) AS measured_tokens_saved,
          COALESCE(SUM(estimated_tokens_saved), 0) AS estimated_tokens_saved,
          COALESCE(SUM(estimated_usd_saved), 0) AS estimated_usd_saved
        FROM nuko_rsi_avoided_work
        WHERE bot_thread_id = ${botThreadId} AND created_at >= ${windowSince}
        GROUP BY kind
        ORDER BY count DESC
      `,
      sql<{
        readonly day: string;
        readonly avoided_count: number;
      }>`
        SELECT
          substr(created_at, 1, 10) AS day,
          COUNT(*) AS avoided_count
        FROM nuko_rsi_avoided_work
        WHERE bot_thread_id = ${botThreadId} AND created_at >= ${windowSince}
        GROUP BY substr(created_at, 1, 10)
      `,
    ]);

  let totalTurns = 0;
  let totalCacheEligibleInputTokens = 0;
  let totalTokens = 0;
  let totalCachedTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalReasoningTokens = 0;
  let totalUsdCost = 0;
  let totalCacheSavingsUsd = 0;
  let totalDurationMs = 0;
  let totalToolErrors = 0;
  let compactionCount = 0;
  let stallCount = 0;
  let recallCount = 0;
  let recallCharsSum = 0;
  let recallStaleFiltered = 0;
  let recallDuplicatesFiltered = 0;

  const byCategory: Array<RsiTelemetrySummary["byCategory"][number]> = [];
  for (const row of rows) {
    totalTurns += row.turns;
    totalCacheEligibleInputTokens += row.cache_eligible_input_tokens;
    totalTokens += row.input_tokens + row.output_tokens;
    totalCachedTokens += row.cached_tokens;
    totalCacheCreationTokens += row.cache_creation_tokens;
    totalReasoningTokens += row.reasoning_tokens;
    totalUsdCost += row.usd_cost;
    totalCacheSavingsUsd += row.cache_savings_usd;
    totalDurationMs += row.duration_ms_sum;
    totalToolErrors += row.tool_errors;
    compactionCount += row.compactions;
    stallCount += row.stalls;
    recallCount += row.recall_count;
    recallCharsSum += row.recall_chars_sum;
    recallStaleFiltered += row.recall_stale;
    recallDuplicatesFiltered += row.recall_dups;
    if (row.turns > 0) {
      byCategory.push({
        category: row.category as RsiTelemetryCategory,
        turns: row.turns,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cachedTokens: row.cached_tokens,
        usdCost: roundUsd4(row.usd_cost),
        toolErrors: row.tool_errors,
      });
    }
  }

  const byTrigger: Array<RsiTelemetryTriggerSummary> = triggerRows.map((row) => ({
    triggerKind: (VALID_TRIGGER_KINDS.has(row.trigger_kind)
      ? row.trigger_kind
      : "other") as RsiTelemetryTriggerKind,
    turns: row.turns,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    cacheCreationTokens: row.cache_creation_tokens,
    ...(row.cache_eligible_input_tokens > 0
      ? {
          cacheHitRate: Math.min(
            1,
            Math.round((row.cached_tokens / row.cache_eligible_input_tokens) * 10_000) / 10_000,
          ),
        }
      : {}),
    usdCost: roundUsd4(row.usd_cost),
    cacheSavingsUsd: roundUsd4(row.cache_savings_usd),
  }));

  const byModel: Array<RsiTelemetryModelSummary> = modelRows.map((row) => ({
    model: row.model.slice(0, 320),
    turns: row.turns,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    ...(row.cache_eligible_input_tokens > 0
      ? {
          cacheHitRate: Math.min(
            1,
            Math.round((row.cached_tokens / row.cache_eligible_input_tokens) * 10_000) / 10_000,
          ),
        }
      : {}),
    usdCost: roundUsd4(row.usd_cost),
    cacheSavingsUsd: roundUsd4(row.cache_savings_usd),
  }));

  const avoidedByDay = new Map(dailyAvoidedRows.map((r) => [r.day, r.avoided_count]));
  const allDays = new Set([
    ...dailyTelRows.map((r) => r.day),
    ...dailyAvoidedRows.map((r) => r.day),
  ]);
  const telByDay = new Map(dailyTelRows.map((r) => [r.day, r]));
  const dailyTrend: Array<RsiTelemetryDailyPoint> = [...allDays].toSorted().map((day) => {
    const t = telByDay.get(day);
    const input = t?.input_tokens ?? 0;
    const cacheEligible = t?.cache_eligible_input_tokens ?? 0;
    const cached = t?.cached_tokens ?? 0;
    return {
      day,
      turns: t?.turns ?? 0,
      totalTokens: input + (t?.output_tokens ?? 0),
      cachedTokens: cached,
      ...(cacheEligible > 0
        ? { cacheHitRate: Math.min(1, Math.round((cached / cacheEligible) * 10_000) / 10_000) }
        : {}),
      usdCost: roundUsd4(t?.usd_cost ?? 0),
      cacheSavingsUsd: roundUsd4(t?.cache_savings_usd ?? 0),
      avoidedCount: avoidedByDay.get(day) ?? 0,
    };
  });

  let avoidedTotal = 0;
  let avoidedMeasured = 0;
  let avoidedEstimated = 0;
  let avoidedUsd = 0;
  const avoidedByKind: Array<RsiAvoidedWorkKindSummary> = [];
  for (const row of avoidedRows) {
    if (!VALID_AVOIDED_WORK_KINDS.has(row.kind)) continue;
    avoidedTotal += row.count;
    avoidedMeasured += row.measured_tokens_saved;
    avoidedEstimated += row.estimated_tokens_saved;
    avoidedUsd += row.estimated_usd_saved;
    avoidedByKind.push({
      kind: row.kind as RsiAvoidedWorkKind,
      count: row.count,
      measuredTokensSaved: row.measured_tokens_saved,
      estimatedTokensSaved: row.estimated_tokens_saved,
      estimatedUsdSaved: roundUsd4(row.estimated_usd_saved),
    });
  }
  const avoidedWork: RsiAvoidedWorkSummary = {
    totalEvents: avoidedTotal,
    measuredTokensSaved: avoidedMeasured,
    estimatedTokensSaved: avoidedEstimated,
    estimatedUsdSaved: roundUsd4(avoidedUsd),
    byKind: avoidedByKind,
  };

  const cacheHitRate =
    totalCacheEligibleInputTokens === 0
      ? undefined
      : Math.min(
          1,
          Math.round((totalCachedTokens / totalCacheEligibleInputTokens) * 10_000) / 10_000,
        );

  return {
    windowHours,
    totalTurns,
    totalTokens,
    totalUsdCost: roundUsd4(totalUsdCost),
    todayTokens: dayRows[0]?.tokens ?? 0,
    todayUsdCost: roundUsd4(dayRows[0]?.usd ?? 0),
    avgTurnDurationMs: totalTurns === 0 ? 0 : Math.round(totalDurationMs / totalTurns),
    toolErrorRate: totalTurns === 0 ? 0 : Math.round((totalToolErrors / totalTurns) * 1000) / 1000,
    compactionCount,
    stallCount,
    recallCount,
    recallAvgInjectedChars: recallCount === 0 ? 0 : Math.round(recallCharsSum / recallCount),
    recallStaleFiltered,
    recallDuplicatesFiltered,
    byCategory,
    cachedTokens: totalCachedTokens,
    cacheCreationTokens: totalCacheCreationTokens,
    reasoningTokens: totalReasoningTokens,
    ...(cacheHitRate === undefined ? {} : { cacheHitRate }),
    cacheSavingsUsd: roundUsd4(totalCacheSavingsUsd),
    byTrigger,
    byModel,
    dailyTrend,
    avoidedWork,
  } satisfies RsiTelemetrySummary;
}, NodeSqliteClient.readOnly);

interface RecipeSummaryRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly name: string;
  readonly description: string;
  readonly status: string;
  readonly current_version: number;
  readonly spec_json: string;
  readonly run_count: number;
  readonly unchanged_count: number;
  readonly estimated_tokens_saved: number;
  readonly last_run_at: string | null;
  readonly last_outcome: string | null;
  readonly updated_at: string;
}

export const readRsiExperimentTelemetry24h = Effect.fn("NukoRsi.readExperimentTelemetry24h")(
  function* (sql: SqlClient.SqlClient, botThreadId: ThreadId) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const daySince = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 24 * 3_600_000));
    const rows = yield* sql<{
      readonly tokens: number;
      readonly usd: number;
      readonly unpriced: number;
    }>`
      SELECT
        COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
        COALESCE(SUM(usd_cost), 0) AS usd,
        COALESCE(SUM(CASE WHEN usd_pricing_available = 0 THEN 1 ELSE 0 END), 0) AS unpriced
      FROM nuko_rsi_telemetry
      WHERE created_at >= ${daySince}
        AND (
          (
            bot_thread_id = ${botThreadId}
            AND (
              category IN ('experiment', 'eval')
              OR trigger_kind IN ('rsi_experiment', 'rsi_verifier')
            )
          )
          OR thread_id IN (
            SELECT worker_thread_id FROM nuko_rsi_improvements
            WHERE bot_thread_id = ${botThreadId} AND worker_thread_id IS NOT NULL
          )
          OR (
            (category IN ('experiment', 'eval') OR trigger_kind = 'rsi_verifier')
            AND thread_id IN (
              SELECT verifier_thread_id FROM nuko_rsi_improvements
              WHERE bot_thread_id = ${botThreadId} AND verifier_thread_id IS NOT NULL
            )
          )
        )
    `;
    return {
      todayTokens: rows[0]?.tokens ?? 0,
      todayUsdCost: roundUsd4(rows[0]?.usd ?? 0),
      /** Turns whose model has no known USD rate; their spend is missing from todayUsdCost. */
      todayUnpricedTurns: rows[0]?.unpriced ?? 0,
    };
  },
);

export const listRecipeSummaries = Effect.fn("NukoRsi.listRecipeSummaries")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  limit = 40,
) {
  const rows = yield* sql<RecipeSummaryRow>`
    SELECT id, bot_thread_id, name, description, status, current_version, spec_json,
           run_count, unchanged_count, estimated_tokens_saved, last_run_at, last_outcome, updated_at
    FROM nuko_rsi_recipes
    WHERE bot_thread_id = ${botThreadId}
    ORDER BY
      CASE status WHEN 'adopted' THEN 0 WHEN 'tested' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END,
      updated_at DESC
    LIMIT ${limit}
  `;
  return rows.map((row): RsiRecipeSummary => {
    const parsed = parseRsiJsonObject(row.spec_json);
    const steps = Array.isArray(parsed?.["steps"]) ? parsed["steps"].length : 0;
    return {
      id: row.id,
      botThreadId: ThreadId.make(row.bot_thread_id),
      name: row.name,
      description: row.description,
      status: row.status as RsiRecipeStatus,
      version: row.current_version,
      stepCount: steps,
      runCount: row.run_count,
      unchangedCount: row.unchanged_count,
      estimatedTokensSaved: row.estimated_tokens_saved,
      lastRunAt: row.last_run_at,
      lastOutcome: row.last_outcome,
      updatedAt: row.updated_at,
    };
  });
}, NodeSqliteClient.readOnly);

export const readRecipeTotals = Effect.fn("NukoRsi.readRecipeTotals")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
) {
  const rows = yield* sql<{
    readonly total_count: number;
    readonly adopted_count: number;
    readonly unchanged_count: number;
  }>`
    SELECT
      COUNT(*) AS total_count,
      COALESCE(SUM(CASE WHEN status = 'adopted' THEN 1 ELSE 0 END), 0) AS adopted_count,
      COALESCE(SUM(unchanged_count), 0) AS unchanged_count
    FROM nuko_rsi_recipes
    WHERE bot_thread_id = ${botThreadId}
  `;
  const row = rows[0];
  return {
    totalCount: row?.total_count ?? 0,
    adoptedCount: row?.adopted_count ?? 0,
    unchangedCount: row?.unchanged_count ?? 0,
  };
}, NodeSqliteClient.readOnly);

export const listKnownRsiBotIds = Effect.fn("NukoRsi.listKnownBotIds")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{ readonly bot_thread_id: string }>`
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_budgets
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_weaknesses
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_improvements
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_telemetry
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_knowledge
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_dream_reports
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_avoided_work
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_recipes
    UNION
    SELECT DISTINCT bot_thread_id FROM nuko_rsi_live_eval_cases
  `;
  return rows.map((row) => ThreadId.make(row.bot_thread_id));
}, NodeSqliteClient.readOnly);

const roundRate3 = (value: number): number => Math.round(Math.max(0, value) * 1000) / 1000;

export const readTelemetryWindowMetrics = Effect.fn("NukoRsi.readTelemetryWindowMetrics")(
  function* (
    sql: SqlClient.SqlClient,
    botThreadId: ThreadId,
    window: {
      readonly sinceIso: string;
      readonly untilIso?: string | undefined;
      readonly exclusiveStart?: boolean | undefined;
    },
  ) {
    const rows =
      window.untilIso !== undefined
        ? window.exclusiveStart === true
          ? yield* sql<{
              readonly turns: number;
              readonly tool_errors: number;
              readonly compactions: number;
              readonly usd_cost: number;
              readonly corrections: number;
            }>`
              SELECT
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE 1 END), 0) AS turns,
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE tool_errors END), 0) AS tool_errors,
                COALESCE(SUM(compaction_occurred), 0) AS compactions,
                COALESCE(SUM(usd_cost), 0) AS usd_cost,
                COALESCE(SUM(correction_occurred), 0) AS corrections
              FROM nuko_rsi_telemetry
              WHERE bot_thread_id = ${botThreadId}
                AND COALESCE(started_at, created_at) > ${window.sinceIso}
                AND created_at <= ${window.untilIso}
            `
          : yield* sql<{
              readonly turns: number;
              readonly tool_errors: number;
              readonly compactions: number;
              readonly usd_cost: number;
              readonly corrections: number;
            }>`
              SELECT
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE 1 END), 0) AS turns,
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE tool_errors END), 0) AS tool_errors,
                COALESCE(SUM(compaction_occurred), 0) AS compactions,
                COALESCE(SUM(usd_cost), 0) AS usd_cost,
                COALESCE(SUM(correction_occurred), 0) AS corrections
              FROM nuko_rsi_telemetry
              WHERE bot_thread_id = ${botThreadId}
                AND COALESCE(started_at, created_at) >= ${window.sinceIso}
                AND created_at <= ${window.untilIso}
            `
        : window.exclusiveStart === true
          ? yield* sql<{
              readonly turns: number;
              readonly tool_errors: number;
              readonly compactions: number;
              readonly usd_cost: number;
              readonly corrections: number;
            }>`
              SELECT
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE 1 END), 0) AS turns,
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE tool_errors END), 0) AS tool_errors,
                COALESCE(SUM(compaction_occurred), 0) AS compactions,
                COALESCE(SUM(usd_cost), 0) AS usd_cost,
                COALESCE(SUM(correction_occurred), 0) AS corrections
              FROM nuko_rsi_telemetry
              WHERE bot_thread_id = ${botThreadId}
                AND COALESCE(started_at, created_at) > ${window.sinceIso}
            `
          : yield* sql<{
              readonly turns: number;
              readonly tool_errors: number;
              readonly compactions: number;
              readonly usd_cost: number;
              readonly corrections: number;
            }>`
              SELECT
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE 1 END), 0) AS turns,
                COALESCE(SUM(CASE WHEN id LIKE 'rec-%' OR id LIKE 'stall-%' OR id LIKE 'corr-%' OR id LIKE 'verif-%' THEN 0 ELSE tool_errors END), 0) AS tool_errors,
                COALESCE(SUM(compaction_occurred), 0) AS compactions,
                COALESCE(SUM(usd_cost), 0) AS usd_cost,
                COALESCE(SUM(correction_occurred), 0) AS corrections
              FROM nuko_rsi_telemetry
              WHERE bot_thread_id = ${botThreadId}
                AND COALESCE(started_at, created_at) >= ${window.sinceIso}
            `;

    const row = rows[0];
    const totalTurns = row?.turns ?? 0;
    const toolErrors = row?.tool_errors ?? 0;
    const compactions = row?.compactions ?? 0;
    const totalUsdCost = roundUsd4(row?.usd_cost ?? 0);
    const corrections = row?.corrections ?? 0;

    return {
      totalTurns,
      toolErrors,
      toolErrorRate: totalTurns === 0 ? 0 : roundRate3(toolErrors / totalTurns),
      compactions,
      compactionRate: totalTurns === 0 ? 0 : roundRate3(compactions / totalTurns),
      totalUsdCost,
      usdPerTurn: totalTurns === 0 ? 0 : roundUsd4(totalUsdCost / totalTurns),
      corrections,
      correctionRate: totalTurns === 0 ? 0 : roundRate3(corrections / totalTurns),
    } satisfies RsiTelemetryWindowMetrics;
  },
);

interface LiveEvalCaseRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly domain: string;
  readonly source: string;
  readonly split: string;
  readonly fingerprint: string;
  readonly summary: string;
  readonly payload_json: string;
  readonly occurrences: number;
  readonly created_at: string;
  readonly updated_at: string;
}

const liveEvalCaseFromRow = (row: LiveEvalCaseRow): RsiLiveEvalCase | null => {
  const payload = parseJson<RsiLiveEvalPayload | null>(row.payload_json, null);
  if (payload === null || typeof payload !== "object" || typeof payload.kind !== "string") {
    return null;
  }
  return {
    id: row.id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    domain: row.domain as RsiBenchmarkDomain,
    source: row.source as RsiLiveEvalSource,
    split: row.split === "train" ? "train" : "holdout",
    fingerprint: row.fingerprint,
    summary: row.summary,
    payload,
    occurrences: row.occurrences,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

const MAX_LIVE_EVAL_CASES_PER_BOT_DOMAIN = 100;

export const upsertLiveEvalCase = Effect.fn("NukoRsi.upsertLiveEvalCase")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly botThreadId: ThreadId;
    readonly domain: RsiBenchmarkDomain;
    readonly source: RsiLiveEvalSource;
    readonly fingerprint: string;
    readonly summary: string;
    readonly payload: RsiLiveEvalPayload;
    readonly nowIso: string;
  },
) {
  const fingerprint = input.fingerprint.slice(0, 240);
  const summary = input.summary.slice(0, 320);
  const payloadJson = encodeRsiJson(input.payload);
  const split = assignLiveEvalSplit(input.botThreadId, input.domain, fingerprint);

  const upserted = yield* sql<LiveEvalCaseRow>`
    INSERT INTO nuko_rsi_live_eval_cases (
      id, bot_thread_id, domain, source, split, fingerprint, summary,
      payload_json, occurrences, created_at, updated_at
    ) VALUES (
      ${input.id}, ${input.botThreadId}, ${input.domain}, ${input.source}, ${split},
      ${fingerprint}, ${summary}, ${payloadJson}, 1, ${input.nowIso}, ${input.nowIso}
    )
    ON CONFLICT (bot_thread_id, fingerprint) DO UPDATE SET
      summary = excluded.summary,
      payload_json = excluded.payload_json,
      occurrences = nuko_rsi_live_eval_cases.occurrences + 1,
      updated_at = excluded.updated_at
    RETURNING *
  `;

  // Keep the live replay pool bounded per bot + domain, retaining high-occurrence & recent cases.
  yield* sql`
    DELETE FROM nuko_rsi_live_eval_cases
    WHERE bot_thread_id = ${input.botThreadId}
      AND domain = ${input.domain}
      AND id NOT IN (
        SELECT id FROM nuko_rsi_live_eval_cases
        WHERE bot_thread_id = ${input.botThreadId} AND domain = ${input.domain}
        ORDER BY occurrences DESC, updated_at DESC
        LIMIT ${MAX_LIVE_EVAL_CASES_PER_BOT_DOMAIN}
      )
  `;

  const row = upserted[0];
  if (row !== undefined) {
    const parsed = liveEvalCaseFromRow(row);
    if (parsed !== null) return parsed;
  }

  return {
    id: input.id,
    botThreadId: input.botThreadId,
    domain: input.domain,
    source: input.source,
    split,
    fingerprint,
    summary,
    payload: input.payload,
    occurrences: 1,
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  } satisfies RsiLiveEvalCase;
});

export const listLiveEvalCases = Effect.fn("NukoRsi.listLiveEvalCases")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly domain?: RsiBenchmarkDomain | undefined;
    readonly split?: RsiEvalSplit | undefined;
    readonly limit?: number | undefined;
  },
) {
  const limit = input.limit ?? 50;
  const rows =
    input.domain !== undefined && input.split !== undefined
      ? yield* sql<LiveEvalCaseRow>`
          SELECT * FROM nuko_rsi_live_eval_cases
          WHERE bot_thread_id = ${input.botThreadId}
            AND domain = ${input.domain}
            AND split = ${input.split}
          ORDER BY occurrences DESC, updated_at DESC
          LIMIT ${limit}
        `
      : input.domain !== undefined
        ? yield* sql<LiveEvalCaseRow>`
            SELECT * FROM nuko_rsi_live_eval_cases
            WHERE bot_thread_id = ${input.botThreadId}
              AND domain = ${input.domain}
            ORDER BY occurrences DESC, updated_at DESC
            LIMIT ${limit}
          `
        : input.split !== undefined
          ? yield* sql<LiveEvalCaseRow>`
              SELECT * FROM nuko_rsi_live_eval_cases
              WHERE bot_thread_id = ${input.botThreadId}
                AND split = ${input.split}
              ORDER BY occurrences DESC, updated_at DESC
              LIMIT ${limit}
            `
          : yield* sql<LiveEvalCaseRow>`
              SELECT * FROM nuko_rsi_live_eval_cases
              WHERE bot_thread_id = ${input.botThreadId}
              ORDER BY occurrences DESC, updated_at DESC
              LIMIT ${limit}
            `;
  const parsed: RsiLiveEvalCase[] = [];
  for (const row of rows) {
    const item = liveEvalCaseFromRow(row);
    if (item !== null) parsed.push(item);
  }
  return parsed;
});

export const deleteForgottenRecallCases = Effect.fn("NukoRsi.deleteForgottenRecallCases")(
  function* (
    sql: SqlClient.SqlClient,
    botThreadId: ThreadId,
    statesForgotten: (text: string, cutAt: number) => boolean,
  ) {
    const rows = yield* sql<LiveEvalCaseRow>`
      SELECT * FROM nuko_rsi_live_eval_cases WHERE bot_thread_id = ${botThreadId}
    `;
    const matching = rows.filter((row) => {
      const payload = liveEvalCaseFromRow(row)?.payload;
      return (
        payload?.kind === "memory_recall" &&
        row.source !== "owner_correction" &&
        (statesForgotten(payload.query, LIVE_RECALL_QUERY_CHARS) ||
          payload.candidates.some(({ text }) => statesForgotten(text, LIVE_RECALL_LINE_CHARS)))
      );
    });
    for (const row of matching) {
      yield* sql`
        DELETE FROM nuko_rsi_live_eval_cases
        WHERE id = ${row.id} AND bot_thread_id = ${botThreadId}
          AND payload_json = ${row.payload_json}
      `;
    }
  },
);

export const readLiveEvalPoolWatermark = Effect.fn("NukoRsi.readLiveEvalPoolWatermark")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  split: RsiEvalSplit,
  domain?: RsiBenchmarkDomain | undefined,
) {
  const rows =
    domain !== undefined
      ? yield* sql<{
          readonly count: number;
          readonly occ_sum: number;
          readonly max_updated_at: string | null;
        }>`
          SELECT
            COUNT(*) AS count,
            COALESCE(SUM(occurrences), 0) AS occ_sum,
            MAX(updated_at) AS max_updated_at
          FROM nuko_rsi_live_eval_cases
          WHERE bot_thread_id = ${botThreadId} AND split = ${split} AND domain = ${domain}
        `
      : yield* sql<{
          readonly count: number;
          readonly occ_sum: number;
          readonly max_updated_at: string | null;
        }>`
          SELECT
            COUNT(*) AS count,
            COALESCE(SUM(occurrences), 0) AS occ_sum,
            MAX(updated_at) AS max_updated_at
          FROM nuko_rsi_live_eval_cases
          WHERE bot_thread_id = ${botThreadId} AND split = ${split}
        `;
  const row = rows[0];
  return `${row?.count ?? 0}:${row?.occ_sum ?? 0}:${row?.max_updated_at ?? ""}`;
});

export const MIN_SHADOW_PROMOTION_RUNS = 5;

export type ShadowPredictedDecision = "skip" | "run_llm" | "fallback_llm";
export type ShadowActualOutcome = "nothing_to_report" | "actionable" | "failed";
export type ShadowPromotionState = "pending" | "promotion_ready" | "rejected";

export function classifyShadowComparison(
  predictedDecision: ShadowPredictedDecision,
  actualOutcome: ShadowActualOutcome,
): { readonly exactMatch: boolean; readonly falseSuppression: boolean } {
  // Predicting skip when the live LLM found actionable work (or failed) is a hard false suppression.
  const falseSuppression = predictedDecision === "skip" && actualOutcome !== "nothing_to_report";
  const exactMatch =
    (predictedDecision === "skip" && actualOutcome === "nothing_to_report") ||
    (predictedDecision === "run_llm" && actualOutcome === "actionable") ||
    (predictedDecision === "fallback_llm" && actualOutcome === "failed");
  return { exactMatch, falseSuppression };
}

export function mapRoutineResultKindToShadowOutcome(
  resultKind: string | null | undefined,
): ShadowActualOutcome | null {
  if (resultKind === "nothing") return "nothing_to_report";
  if (resultKind === "attention") return "actionable";
  if (resultKind === "failed") return "failed";
  return null;
}

export interface ShadowRunRecord {
  readonly id: string;
  readonly recipeId: string;
  readonly botThreadId: ThreadId;
  readonly taskId: string | null;
  readonly occurrenceId: string | null;
  readonly recipeVersion: number;
  readonly paramsHash: string;
  readonly routineDefinitionHash: string;
  readonly predictedDecision: ShadowPredictedDecision;
  readonly actualOutcome: ShadowActualOutcome;
  readonly exactMatch: boolean;
  readonly falseSuppression: boolean;
  readonly snapshotHash: string | null;
  readonly detail: string;
  readonly createdAt: string;
}

export interface ShadowPromotionEvaluation {
  readonly state: ShadowPromotionState;
  readonly canPromote: boolean;
  readonly recipeId: string;
  readonly recipeVersion: number;
  readonly taskId: string | null;
  readonly paramsHash: string | null;
  readonly routineDefinitionHash: string | null;
  readonly totalShadowRuns: number;
  readonly exactMatchCount: number;
  readonly consecutiveExactMatches: number;
  readonly requiredConsecutiveMatches: number;
  readonly falseSuppressions: number;
  readonly skipCount: number;
  readonly exactMatchRate: number;
  readonly reason: string;
}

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

export const shadowRunFromRow = (row: ShadowRunRow): ShadowRunRecord => ({
  id: row.id,
  recipeId: row.recipe_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  taskId: row.task_id,
  occurrenceId: row.occurrence_id,
  recipeVersion: row.recipe_version,
  paramsHash: row.params_hash ?? "",
  routineDefinitionHash: row.routine_definition_hash ?? "",
  predictedDecision: row.predicted_decision as ShadowPredictedDecision,
  actualOutcome: row.actual_outcome as ShadowActualOutcome,
  exactMatch: row.exact_match === 1,
  falseSuppression: row.false_suppression === 1,
  snapshotHash: row.snapshot_hash,
  detail: row.detail,
  createdAt: row.created_at,
});

export const hasShadowRejectionForVersion = Effect.fn("NukoRsi.hasShadowRejectionForVersion")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
      readonly recipeVersion: number;
    },
  ) {
    const rows = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit
      FROM nuko_rsi_recipe_shadow_runs
      WHERE recipe_id = ${input.recipeId}
        AND bot_thread_id = ${input.botThreadId}
        AND recipe_version = ${input.recipeVersion}
        AND false_suppression = 1
      LIMIT 1
    `;
    return rows.length > 0;
  },
);

export const readShadowPromotionEvaluation = Effect.fn("NukoRsi.readShadowPromotionEvaluation")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly recipeId: string;
      readonly taskId?: string | undefined;
      readonly recipeVersion?: number | undefined;
      readonly paramsHash?: string | undefined;
      readonly routineDefinitionHash?: string | undefined;
      readonly minConsecutiveMatches?: number | undefined;
    },
  ) {
    const rawMin = input.minConsecutiveMatches;
    const requiredConsecutiveMatches = Math.max(
      MIN_SHADOW_PROMOTION_RUNS,
      rawMin !== undefined && Number.isFinite(rawMin)
        ? Math.round(rawMin)
        : MIN_SHADOW_PROMOTION_RUNS,
    );

    let recipeVersion = input.recipeVersion;
    if (recipeVersion === undefined) {
      const recipeRows = yield* sql<{ readonly current_version: number }>`
        SELECT current_version FROM nuko_rsi_recipes
        WHERE id = ${input.recipeId} AND bot_thread_id = ${input.botThreadId}
        LIMIT 1
      `;
      recipeVersion = recipeRows[0]?.current_version ?? 1;
    }

    const routineRunsTable = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'nuko_routine_runs'
    `;
    const hasRoutineRuns = routineRunsTable.length > 0;
    const requestedTaskId = input.taskId?.trim() || undefined;
    const requestedParamsHash = input.paramsHash?.trim() || undefined;
    const requestedRoutineDefHash = input.routineDefinitionHash?.trim() || undefined;

    const whereClauses: Array<string> = [
      "s.recipe_id = ?",
      "s.bot_thread_id = ?",
      "s.recipe_version = ?",
    ];
    const queryParams: Array<string | number> = [input.recipeId, input.botThreadId, recipeVersion];
    if (requestedTaskId !== undefined) {
      whereClauses.push("s.task_id = ?");
      queryParams.push(requestedTaskId);
    }
    if (requestedParamsHash !== undefined) {
      whereClauses.push("s.params_hash = ?");
      queryParams.push(requestedParamsHash);
    }
    if (requestedRoutineDefHash !== undefined) {
      whereClauses.push("s.routine_definition_hash = ?");
      queryParams.push(requestedRoutineDefHash);
    }
    const whereSql = whereClauses.join(" AND ");

    const rawRows = hasRoutineRuns
      ? yield* sql.unsafe<ShadowRunRow>(
          `SELECT s.*
           FROM nuko_rsi_recipe_shadow_runs AS s
           LEFT JOIN nuko_routine_runs AS rr
             ON rr.occurrence_id = s.occurrence_id AND rr.task_id = s.task_id
           WHERE ${whereSql}
           ORDER BY COALESCE(rr.started_at, s.created_at) ASC, s.created_at ASC, s.occurrence_id ASC, s.rowid ASC`,
          queryParams,
        )
      : yield* sql.unsafe<ShadowRunRow>(
          `SELECT s.*
           FROM nuko_rsi_recipe_shadow_runs AS s
           WHERE ${whereSql}
           ORDER BY s.created_at ASC, s.occurrence_id ASC, s.rowid ASC`,
          queryParams,
        );

    const distinctTaskIds = new Set<string>();
    const distinctParamsHashes = new Set<string>();
    const distinctRoutineDefHashes = new Set<string>();
    for (const row of rawRows) {
      if (row.task_id !== null && row.task_id.trim() !== "") {
        distinctTaskIds.add(row.task_id);
      }
      if (row.params_hash != null && row.params_hash.trim() !== "") {
        distinctParamsHashes.add(row.params_hash);
      }
      if (row.routine_definition_hash != null && row.routine_definition_hash.trim() !== "") {
        distinctRoutineDefHashes.add(row.routine_definition_hash);
      }
    }

    // Deduplicate strictly by (task_id, occurrence_id) so duplicate submissions can never inflate K.
    const seenOccurrences = new Set<string>();
    const rows: Array<ShadowRunRow> = [];
    let anyFalseSuppression = 0;
    for (const row of rawRows) {
      if (row.false_suppression === 1) {
        anyFalseSuppression += 1;
      }
      if (
        row.task_id === null ||
        row.task_id.trim() === "" ||
        row.occurrence_id === null ||
        row.occurrence_id.trim() === ""
      ) {
        continue;
      }
      const key = `${row.task_id}::${row.occurrence_id}`;
      if (seenOccurrences.has(key)) continue;
      seenOccurrences.add(key);
      rows.push(row);
    }

    const resolvedTaskId =
      requestedTaskId ?? (distinctTaskIds.size === 1 ? [...distinctTaskIds][0]! : null);
    const resolvedParamsHash =
      requestedParamsHash ??
      (distinctParamsHashes.size === 1 ? [...distinctParamsHashes][0]! : null);
    const resolvedRoutineDefHash =
      requestedRoutineDefHash ??
      (distinctRoutineDefHashes.size === 1 ? [...distinctRoutineDefHashes][0]! : null);

    let exactMatchCount = 0;
    let consecutiveExactMatches = 0;
    let falseSuppressions = 0;
    let skipCount = 0;

    for (const row of rows) {
      if (row.false_suppression === 1) {
        falseSuppressions += 1;
        consecutiveExactMatches = 0;
      } else if (row.exact_match === 1) {
        exactMatchCount += 1;
        consecutiveExactMatches += 1;
        if (row.predicted_decision === "skip" && row.actual_outcome === "nothing_to_report") {
          skipCount += 1;
        }
      } else {
        consecutiveExactMatches = 0;
      }
    }
    if (anyFalseSuppression > falseSuppressions) {
      falseSuppressions = anyFalseSuppression;
    }

    const totalShadowRuns = rows.length;
    const exactMatchRate =
      totalShadowRuns === 0 ? 0 : Math.round((exactMatchCount / totalShadowRuns) * 10_000) / 10_000;

    if (falseSuppressions > 0) {
      return {
        state: "rejected",
        canPromote: false,
        recipeId: input.recipeId,
        recipeVersion,
        taskId: resolvedTaskId,
        paramsHash: resolvedParamsHash,
        routineDefinitionHash: resolvedRoutineDefHash,
        totalShadowRuns,
        exactMatchCount,
        consecutiveExactMatches: 0,
        requiredConsecutiveMatches,
        falseSuppressions,
        skipCount,
        exactMatchRate,
        reason: `Rejected: ${falseSuppressions} false suppression${falseSuppressions === 1 ? "" : "s"} detected during shadow verification.`,
      };
    }

    if (requestedTaskId === undefined && distinctTaskIds.size > 1) {
      return {
        state: "pending",
        canPromote: false,
        recipeId: input.recipeId,
        recipeVersion,
        taskId: null,
        paramsHash: resolvedParamsHash,
        routineDefinitionHash: resolvedRoutineDefHash,
        totalShadowRuns,
        exactMatchCount,
        consecutiveExactMatches: 0,
        requiredConsecutiveMatches,
        falseSuppressions: 0,
        skipCount,
        exactMatchRate,
        reason: `Shadow verification spans ${distinctTaskIds.size} routines; specify taskId to evaluate per-(taskId, recipeVersion, paramsHash, routineDefinitionHash) promotion.`,
      };
    }

    if (requestedParamsHash === undefined && distinctParamsHashes.size > 1) {
      return {
        state: "pending",
        canPromote: false,
        recipeId: input.recipeId,
        recipeVersion,
        taskId: resolvedTaskId,
        paramsHash: null,
        routineDefinitionHash: resolvedRoutineDefHash,
        totalShadowRuns,
        exactMatchCount,
        consecutiveExactMatches: 0,
        requiredConsecutiveMatches,
        falseSuppressions: 0,
        skipCount,
        exactMatchRate,
        reason: `Shadow verification spans ${distinctParamsHashes.size} parameter bindings; specify params to evaluate per-(taskId, recipeVersion, paramsHash, routineDefinitionHash) promotion.`,
      };
    }

    if (requestedRoutineDefHash === undefined && distinctRoutineDefHashes.size > 1) {
      return {
        state: "pending",
        canPromote: false,
        recipeId: input.recipeId,
        recipeVersion,
        taskId: resolvedTaskId,
        paramsHash: resolvedParamsHash,
        routineDefinitionHash: null,
        totalShadowRuns,
        exactMatchCount,
        consecutiveExactMatches: 0,
        requiredConsecutiveMatches,
        falseSuppressions: 0,
        skipCount,
        exactMatchRate,
        reason: `Shadow verification spans ${distinctRoutineDefHashes.size} routine definitions; verify against the current routine definition before promoting.`,
      };
    }

    if (resolvedTaskId === null) {
      return {
        state: "pending",
        canPromote: false,
        recipeId: input.recipeId,
        recipeVersion,
        taskId: null,
        paramsHash: resolvedParamsHash,
        routineDefinitionHash: resolvedRoutineDefHash,
        totalShadowRuns,
        exactMatchCount,
        consecutiveExactMatches,
        requiredConsecutiveMatches,
        falseSuppressions: 0,
        skipCount,
        exactMatchRate,
        reason: `Shadow verification in progress: 0/${requiredConsecutiveMatches} consecutive unique matches (taskId required).`,
      };
    }

    if (consecutiveExactMatches >= requiredConsecutiveMatches && skipCount >= 1) {
      return {
        state: "promotion_ready",
        canPromote: true,
        recipeId: input.recipeId,
        recipeVersion,
        taskId: resolvedTaskId,
        paramsHash: resolvedParamsHash,
        routineDefinitionHash: resolvedRoutineDefHash,
        totalShadowRuns,
        exactMatchCount,
        consecutiveExactMatches,
        requiredConsecutiveMatches,
        falseSuppressions: 0,
        skipCount,
        exactMatchRate,
        reason: `Promotion ready: ${consecutiveExactMatches}/${requiredConsecutiveMatches} consecutive unique exact shadow matches (${skipCount} verified skip${skipCount === 1 ? "" : "s"}, 0 false suppressions).`,
      };
    }

    if (consecutiveExactMatches >= requiredConsecutiveMatches && skipCount === 0) {
      return {
        state: "pending",
        canPromote: false,
        recipeId: input.recipeId,
        recipeVersion,
        taskId: resolvedTaskId,
        paramsHash: resolvedParamsHash,
        routineDefinitionHash: resolvedRoutineDefHash,
        totalShadowRuns,
        exactMatchCount,
        consecutiveExactMatches,
        requiredConsecutiveMatches,
        falseSuppressions: 0,
        skipCount: 0,
        exactMatchRate,
        reason: `Shadow verification requires at least 1 verified skip (skipCount=0) alongside ${consecutiveExactMatches}/${requiredConsecutiveMatches} consecutive unique exact matches.`,
      };
    }

    return {
      state: "pending",
      canPromote: false,
      recipeId: input.recipeId,
      recipeVersion,
      taskId: resolvedTaskId,
      paramsHash: resolvedParamsHash,
      routineDefinitionHash: resolvedRoutineDefHash,
      totalShadowRuns,
      exactMatchCount,
      consecutiveExactMatches,
      requiredConsecutiveMatches,
      falseSuppressions: 0,
      skipCount,
      exactMatchRate,
      reason: `Shadow verification in progress: ${consecutiveExactMatches}/${requiredConsecutiveMatches} consecutive unique exact matches (${skipCount} verified skip${skipCount === 1 ? "" : "s"}, 0 false suppressions).`,
    };
  },
);

export interface RoutinePreCheckBinding {
  readonly taskId: string;
  readonly botThreadId: ThreadId;
  readonly preCheckRecipeId: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly paramsHash: string;
  readonly routineDefinitionHash: string;
  readonly enabled: boolean;
  readonly baselineRecipeVersion: number | null;
  readonly baselineParamsHash: string | null;
  readonly lastSnapshotHash: string | null;
  readonly lastSnapshotJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RoutinePreCheckBindingRow {
  readonly task_id: string;
  readonly bot_thread_id: string;
  readonly pre_check_recipe_id: string;
  readonly params_json: string;
  readonly params_hash: string;
  readonly routine_definition_hash?: string | null;
  readonly enabled: number;
  readonly baseline_recipe_version: number | null;
  readonly baseline_params_hash: string | null;
  readonly last_snapshot_hash: string | null;
  readonly last_snapshot_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const bindingFromRow = (row: RoutinePreCheckBindingRow): RoutinePreCheckBinding => {
  const params = parseRsiJsonObject(row.params_json) ?? {};
  const paramsHash = row.params_hash !== "" ? row.params_hash : computeCanonicalJsonHash(params);
  return {
    taskId: row.task_id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    preCheckRecipeId: row.pre_check_recipe_id,
    params,
    paramsHash,
    routineDefinitionHash: row.routine_definition_hash ?? "",
    enabled: row.enabled === 1,
    baselineRecipeVersion: row.baseline_recipe_version ?? null,
    baselineParamsHash: row.baseline_params_hash ?? null,
    lastSnapshotHash: row.last_snapshot_hash ?? null,
    lastSnapshotJson: row.last_snapshot_json ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

export const upsertRoutinePreCheckBindingInTx = Effect.fn(
  "NukoRsi.upsertRoutinePreCheckBindingInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly taskId: string;
    readonly botThreadId: ThreadId;
    readonly preCheckRecipeId: string;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly routineDefinitionHash?: string | undefined;
    readonly enabled?: boolean | undefined;
    readonly nowIso: string;
  },
) {
  const normalizedParams = input.params ?? {};
  const paramsJson = encodeRsiJson(normalizedParams);
  const paramsHash = computeCanonicalJsonHash(normalizedParams);
  const routineDefinitionHash =
    input.routineDefinitionHash ?? (yield* readRoutineDefinitionHash(sql, input.taskId));
  const enabled = input.enabled === false ? 0 : 1;

  const existingRows = yield* sql<RoutinePreCheckBindingRow>`
    SELECT * FROM nuko_rsi_routine_precheck_bindings
    WHERE task_id = ${input.taskId}
    LIMIT 1
  `;
  const existing = existingRows[0];
  const bindingChanged =
    existing === undefined ||
    existing.bot_thread_id !== input.botThreadId ||
    existing.pre_check_recipe_id !== input.preCheckRecipeId ||
    (existing.params_hash !== ""
      ? existing.params_hash
      : computeCanonicalJsonHash(parseRsiJsonObject(existing.params_json) ?? {})) !== paramsHash ||
    (existing.routine_definition_hash ?? "") !== routineDefinitionHash;

  if (bindingChanged) {
    yield* sql`
      DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
      WHERE task_id = ${input.taskId}
    `;
  }

  yield* sql`
    INSERT INTO nuko_rsi_routine_precheck_bindings (
      task_id, bot_thread_id, pre_check_recipe_id, params_json, params_hash,
      routine_definition_hash, enabled,
      baseline_recipe_version, baseline_params_hash, last_snapshot_hash, last_snapshot_json,
      created_at, updated_at
    ) VALUES (
      ${input.taskId}, ${input.botThreadId}, ${input.preCheckRecipeId},
      ${paramsJson}, ${paramsHash}, ${routineDefinitionHash}, ${enabled},
      NULL, NULL, NULL, NULL,
      ${input.nowIso}, ${input.nowIso}
    )
    ON CONFLICT (task_id) DO UPDATE SET
      bot_thread_id = excluded.bot_thread_id,
      pre_check_recipe_id = excluded.pre_check_recipe_id,
      params_json = excluded.params_json,
      params_hash = excluded.params_hash,
      routine_definition_hash = excluded.routine_definition_hash,
      enabled = excluded.enabled,
      baseline_recipe_version = CASE
        WHEN ${bindingChanged ? 1 : 0} = 1 THEN NULL
        ELSE nuko_rsi_routine_precheck_bindings.baseline_recipe_version
      END,
      baseline_params_hash = CASE
        WHEN ${bindingChanged ? 1 : 0} = 1 THEN NULL
        ELSE nuko_rsi_routine_precheck_bindings.baseline_params_hash
      END,
      last_snapshot_hash = CASE
        WHEN ${bindingChanged ? 1 : 0} = 1 THEN NULL
        ELSE nuko_rsi_routine_precheck_bindings.last_snapshot_hash
      END,
      last_snapshot_json = CASE
        WHEN ${bindingChanged ? 1 : 0} = 1 THEN NULL
        ELSE nuko_rsi_routine_precheck_bindings.last_snapshot_json
      END,
      updated_at = excluded.updated_at
  `;

  const rows = yield* sql<RoutinePreCheckBindingRow>`
    SELECT * FROM nuko_rsi_routine_precheck_bindings
    WHERE task_id = ${input.taskId}
    LIMIT 1
  `;
  const row = rows[0];
  return row !== undefined
    ? bindingFromRow(row)
    : {
        taskId: input.taskId,
        botThreadId: input.botThreadId,
        preCheckRecipeId: input.preCheckRecipeId,
        params: normalizedParams,
        paramsHash,
        routineDefinitionHash,
        enabled: enabled === 1,
        baselineRecipeVersion: null,
        baselineParamsHash: null,
        lastSnapshotHash: null,
        lastSnapshotJson: null,
        createdAt: input.nowIso,
        updatedAt: input.nowIso,
      };
});

export const upsertRoutinePreCheckBinding = Effect.fn("NukoRsi.upsertRoutinePreCheckBinding")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly taskId: string;
      readonly botThreadId: ThreadId;
      readonly preCheckRecipeId: string;
      readonly params?: Readonly<Record<string, unknown>> | undefined;
      readonly routineDefinitionHash?: string | undefined;
      readonly enabled?: boolean | undefined;
    },
  ) {
    yield* ensureRsiTables(sql);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    return yield* sql.withTransaction(upsertRoutinePreCheckBindingInTx(sql, { ...input, nowIso }));
  },
);

export const getRoutinePreCheckBinding = Effect.fn("NukoRsi.getRoutinePreCheckBinding")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
) {
  yield* ensureRsiTables(sql);
  const rows = yield* sql<RoutinePreCheckBindingRow>`
    SELECT * FROM nuko_rsi_routine_precheck_bindings
    WHERE task_id = ${taskId}
    LIMIT 1
  `;
  const row = rows[0];
  return row === undefined ? null : bindingFromRow(row);
});

export const listEnabledRoutinePreCheckBindings = Effect.fn(
  "NukoRsi.listEnabledRoutinePreCheckBindings",
)(function* (sql: SqlClient.SqlClient, botThreadId?: ThreadId | undefined) {
  yield* ensureRsiTables(sql);
  const rows =
    botThreadId !== undefined
      ? yield* sql<RoutinePreCheckBindingRow>`
          SELECT * FROM nuko_rsi_routine_precheck_bindings
          WHERE bot_thread_id = ${botThreadId} AND enabled = 1
          ORDER BY updated_at DESC
        `
      : yield* sql<RoutinePreCheckBindingRow>`
          SELECT * FROM nuko_rsi_routine_precheck_bindings
          WHERE enabled = 1
          ORDER BY updated_at DESC
        `;
  return rows.map(bindingFromRow);
});

export const removeRoutinePreCheckBinding = Effect.fn("NukoRsi.removeRoutinePreCheckBinding")(
  function* (sql: SqlClient.SqlClient, taskId: string) {
    yield* ensureRsiTables(sql);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
          WHERE task_id = ${taskId}
        `;
        yield* sql`
          DELETE FROM nuko_rsi_routine_precheck_bindings
          WHERE task_id = ${taskId}
        `;
        yield* sql`
          DELETE FROM nuko_rsi_routine_precheck_shadow_pending
          WHERE task_id = ${taskId}
        `;
        yield* sql`
          DELETE FROM nuko_rsi_routine_precheck_shadow_watches
          WHERE task_id = ${taskId}
        `;
      }),
    );
  },
);

const hasPreCheckBaselineTables = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name IN ('nuko_rsi_routine_precheck_bindings', 'nuko_rsi_routine_precheck_pending_snapshots')
  `.pipe(Effect.map((rows) => rows.length === 2));

const hasShadowWatchTables = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name IN (
        'nuko_rsi_routine_precheck_shadow_watches',
        'nuko_rsi_routine_precheck_shadow_pending',
        'nuko_rsi_recipe_shadow_runs',
        'nuko_rsi_recipes'
      )
  `.pipe(Effect.map((rows) => rows.length === 4));

export const recordPendingRoutinePreCheckSnapshot = Effect.fn(
  "NukoRsi.recordPendingRoutinePreCheckSnapshot",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly occurrenceId: string;
    readonly taskId: string;
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly recipeVersion: number;
    readonly paramsHash: string;
    readonly routineDefinitionHash?: string | undefined;
    readonly snapshotHash: string;
    readonly snapshotJson: string;
    readonly createdAt: string;
  },
) {
  const routineDefinitionHash = input.routineDefinitionHash ?? "";
  yield* sql`
    INSERT INTO nuko_rsi_routine_precheck_pending_snapshots (
      occurrence_id, task_id, bot_thread_id, recipe_id, recipe_version,
      params_hash, routine_definition_hash, snapshot_hash, snapshot_json, created_at
    ) VALUES (
      ${input.occurrenceId}, ${input.taskId}, ${input.botThreadId}, ${input.recipeId},
      ${input.recipeVersion}, ${input.paramsHash}, ${routineDefinitionHash},
      ${input.snapshotHash}, ${input.snapshotJson}, ${input.createdAt}
    )
    ON CONFLICT (occurrence_id) DO UPDATE SET
      task_id = excluded.task_id,
      bot_thread_id = excluded.bot_thread_id,
      recipe_id = excluded.recipe_id,
      recipe_version = excluded.recipe_version,
      params_hash = excluded.params_hash,
      routine_definition_hash = excluded.routine_definition_hash,
      snapshot_hash = excluded.snapshot_hash,
      snapshot_json = excluded.snapshot_json,
      created_at = excluded.created_at
  `;
});

export const discardPendingRoutinePreCheckSnapshot = Effect.fn(
  "NukoRsi.discardPendingRoutinePreCheckSnapshot",
)(function* (sql: SqlClient.SqlClient, occurrenceId: string) {
  if (!(yield* hasPreCheckBaselineTables(sql))) return;
  yield* sql`
    DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
    WHERE occurrence_id = ${occurrenceId}
  `;
});

export const clearRoutinePreCheckBaseline = Effect.fn("NukoRsi.clearRoutinePreCheckBaseline")(
  function* (sql: SqlClient.SqlClient, taskId: string, nowIso?: string | undefined) {
    if (!(yield* hasPreCheckBaselineTables(sql))) return;
    const at = nowIso ?? DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
      WHERE task_id = ${taskId}
    `;
    yield* sql`
      UPDATE nuko_rsi_routine_precheck_bindings
      SET baseline_recipe_version = NULL,
          baseline_params_hash = NULL,
          last_snapshot_hash = NULL,
          last_snapshot_json = NULL,
          updated_at = ${at}
      WHERE task_id = ${taskId}
    `;
  },
);

/**
 * Disables any active pre-check binding or shadow watch for `taskId` whose recorded
 * `routine_definition_hash` no longer matches `currentRoutineDefinitionHash`, and clears
 * any stale baselines or pending snapshots so an edited routine always runs the live LLM first.
 */
export const invalidatePreCheckBindingsForDefinitionChange = Effect.fn(
  "NukoRsi.invalidatePreCheckBindingsForDefinitionChange",
)(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
  currentRoutineDefinitionHash?: string | undefined,
  nowIso?: string | undefined,
) {
  const hasBaseline = yield* hasPreCheckBaselineTables(sql);
  const hasShadow = yield* hasShadowWatchTables(sql);
  if (!hasBaseline && !hasShadow) return;
  const expectedHash =
    currentRoutineDefinitionHash ?? (yield* readRoutineDefinitionHash(sql, taskId));
  const at = nowIso ?? DateTime.formatIso(yield* DateTime.now);
  if (hasBaseline) {
    yield* sql`
      DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
      WHERE task_id = ${taskId}
        AND routine_definition_hash <> ${expectedHash}
    `;
    yield* sql`
      UPDATE nuko_rsi_routine_precheck_bindings
      SET enabled = 0,
          baseline_recipe_version = NULL,
          baseline_params_hash = NULL,
          last_snapshot_hash = NULL,
          last_snapshot_json = NULL,
          updated_at = ${at}
      WHERE task_id = ${taskId}
        AND routine_definition_hash <> ${expectedHash}
    `;
  }
  if (hasShadow) {
    yield* sql`
      DELETE FROM nuko_rsi_routine_precheck_shadow_pending
      WHERE task_id = ${taskId}
        AND settled_at IS NULL
        AND routine_definition_hash <> ${expectedHash}
    `;
    yield* sql`
      UPDATE nuko_rsi_routine_precheck_shadow_watches
      SET enabled = 0,
          last_snapshot_hash = NULL,
          last_snapshot_json = NULL,
          updated_at = ${at}
      WHERE task_id = ${taskId}
        AND routine_definition_hash <> ${expectedHash}
    `;
  }
});

export const disablePreCheckBindingsForRecipe = Effect.fn(
  "NukoRsi.disablePreCheckBindingsForRecipe",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly nowIso: string;
    readonly taskId?: string | undefined;
  },
) {
  const hasBaseline = yield* hasPreCheckBaselineTables(sql);
  const hasShadow = yield* hasShadowWatchTables(sql);
  if (hasBaseline) {
    if (input.taskId !== undefined) {
      yield* sql`
        DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
        WHERE bot_thread_id = ${input.botThreadId}
          AND recipe_id = ${input.recipeId}
          AND task_id = ${input.taskId}
      `;
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_bindings
        SET enabled = 0,
            baseline_recipe_version = NULL,
            baseline_params_hash = NULL,
            last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            updated_at = ${input.nowIso}
        WHERE bot_thread_id = ${input.botThreadId}
          AND pre_check_recipe_id = ${input.recipeId}
          AND task_id = ${input.taskId}
      `;
    } else {
      yield* sql`
        DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
        WHERE bot_thread_id = ${input.botThreadId}
          AND recipe_id = ${input.recipeId}
      `;
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_bindings
        SET enabled = 0,
            baseline_recipe_version = NULL,
            baseline_params_hash = NULL,
            last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            updated_at = ${input.nowIso}
        WHERE bot_thread_id = ${input.botThreadId}
          AND pre_check_recipe_id = ${input.recipeId}
      `;
    }
  }
  if (hasShadow) {
    if (input.taskId !== undefined) {
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_shadow_watches
        SET enabled = 0,
            last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            updated_at = ${input.nowIso}
        WHERE bot_thread_id = ${input.botThreadId}
          AND recipe_id = ${input.recipeId}
          AND task_id = ${input.taskId}
      `;
    } else {
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_shadow_watches
        SET enabled = 0,
            last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            updated_at = ${input.nowIso}
        WHERE bot_thread_id = ${input.botThreadId}
          AND recipe_id = ${input.recipeId}
      `;
    }
  }
});

/**
 * Advances or clears a routine's scoped pre-check digest baseline ONLY after the routine
 * occurrence settles (matching heartbeat's settlement contract: advance on non-failed,
 * clear on failed, never advance before settlement).
 */
export const settleRoutinePreCheckSnapshot = Effect.fn("NukoRsi.settleRoutinePreCheckSnapshot")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly taskId: string;
      readonly occurrenceId: string;
      readonly resultKind: string | null;
      readonly settledAt: string;
      readonly isLatest?: boolean | undefined;
    },
  ) {
    if (!(yield* hasPreCheckBaselineTables(sql))) return;
    const pendingRows = yield* sql<{
      readonly occurrence_id: string;
      readonly task_id: string;
      readonly recipe_id: string;
      readonly recipe_version: number;
      readonly params_hash: string;
      readonly routine_definition_hash?: string | null;
      readonly snapshot_hash: string;
      readonly snapshot_json: string;
    }>`
      SELECT occurrence_id, task_id, recipe_id, recipe_version, params_hash,
             routine_definition_hash, snapshot_hash, snapshot_json
      FROM nuko_rsi_routine_precheck_pending_snapshots
      WHERE occurrence_id = ${input.occurrenceId}
        AND task_id = ${input.taskId}
      LIMIT 1
    `;
    const pending = pendingRows[0];

    if (input.resultKind === "failed") {
      if (input.isLatest !== false) {
        yield* sql`
          UPDATE nuko_rsi_routine_precheck_bindings
          SET baseline_recipe_version = NULL,
              baseline_params_hash = NULL,
              last_snapshot_hash = NULL,
              last_snapshot_json = NULL,
              updated_at = ${input.settledAt}
          WHERE task_id = ${input.taskId}
        `;
      }
      if (pending !== undefined) {
        yield* sql`
          DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
          WHERE occurrence_id = ${input.occurrenceId}
        `;
      }
      return;
    }

    if (pending === undefined) return;
    if (input.isLatest !== false) {
      const pendingDefHash = pending.routine_definition_hash ?? "";
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_bindings
        SET baseline_recipe_version = ${pending.recipe_version},
            baseline_params_hash = ${pending.params_hash},
            last_snapshot_hash = ${pending.snapshot_hash},
            last_snapshot_json = ${pending.snapshot_json},
            updated_at = ${input.settledAt}
        WHERE task_id = ${pending.task_id}
          AND pre_check_recipe_id = ${pending.recipe_id}
          AND (params_hash = ${pending.params_hash} OR params_hash = '')
          AND (${pendingDefHash} = '' OR routine_definition_hash = ${pendingDefHash} OR routine_definition_hash = '')
      `;
    }
    yield* sql`
      DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
      WHERE occurrence_id = ${input.occurrenceId}
    `;
  },
);

export interface RoutinePreCheckShadowWatch {
  readonly taskId: string;
  readonly recipeId: string;
  readonly botThreadId: ThreadId;
  readonly recipeVersion: number;
  readonly params: Readonly<Record<string, unknown>>;
  readonly paramsHash: string;
  readonly routineDefinitionHash: string;
  readonly enabled: boolean;
  readonly lastSnapshotHash: string | null;
  readonly lastSnapshotJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RoutinePreCheckShadowWatchRow {
  readonly task_id: string;
  readonly recipe_id: string;
  readonly bot_thread_id: string;
  readonly recipe_version: number;
  readonly params_json: string;
  readonly params_hash: string;
  readonly routine_definition_hash: string;
  readonly enabled: number;
  readonly last_snapshot_hash: string | null;
  readonly last_snapshot_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const shadowWatchFromRow = (row: RoutinePreCheckShadowWatchRow): RoutinePreCheckShadowWatch => {
  const params = parseRsiJsonObject(row.params_json) ?? {};
  const paramsHash = row.params_hash !== "" ? row.params_hash : computeCanonicalJsonHash(params);
  return {
    taskId: row.task_id,
    recipeId: row.recipe_id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    recipeVersion: row.recipe_version,
    params,
    paramsHash,
    routineDefinitionHash: row.routine_definition_hash,
    enabled: row.enabled === 1,
    lastSnapshotHash: row.last_snapshot_hash ?? null,
    lastSnapshotJson: row.last_snapshot_json ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

export const registerRoutinePreCheckShadowWatch = Effect.fn(
  "NukoRsi.registerRoutinePreCheckShadowWatch",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly taskId: string;
    readonly recipeId: string;
    readonly botThreadId: ThreadId;
    readonly recipeVersion: number;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly routineDefinitionHash?: string | undefined;
    readonly enabled?: boolean | undefined;
  },
) {
  yield* ensureRsiTables(sql);
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  const normalizedParams = input.params ?? {};
  const paramsJson = encodeRsiJson(normalizedParams);
  const paramsHash = computeCanonicalJsonHash(normalizedParams);
  const routineDefinitionHash =
    input.routineDefinitionHash ?? (yield* readRoutineDefinitionHash(sql, input.taskId));
  const enabled = input.enabled === false ? 0 : 1;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const existingRows = yield* sql<RoutinePreCheckShadowWatchRow>`
        SELECT * FROM nuko_rsi_routine_precheck_shadow_watches
        WHERE task_id = ${input.taskId} AND recipe_id = ${input.recipeId}
        LIMIT 1
      `;
      const existing = existingRows[0];
      const changed =
        existing === undefined ||
        existing.bot_thread_id !== input.botThreadId ||
        existing.recipe_version !== input.recipeVersion ||
        existing.params_hash !== paramsHash ||
        existing.routine_definition_hash !== routineDefinitionHash;

      if (changed) {
        yield* sql`
          DELETE FROM nuko_rsi_routine_precheck_shadow_pending
          WHERE task_id = ${input.taskId}
            AND recipe_id = ${input.recipeId}
            AND settled_at IS NULL
        `;
      }

      yield* sql`
        INSERT INTO nuko_rsi_routine_precheck_shadow_watches (
          task_id, recipe_id, bot_thread_id, recipe_version, params_json, params_hash,
          routine_definition_hash, enabled, last_snapshot_hash, last_snapshot_json,
          created_at, updated_at
        ) VALUES (
          ${input.taskId}, ${input.recipeId}, ${input.botThreadId}, ${input.recipeVersion},
          ${paramsJson}, ${paramsHash}, ${routineDefinitionHash}, ${enabled},
          NULL, NULL, ${nowIso}, ${nowIso}
        )
        ON CONFLICT (task_id, recipe_id) DO UPDATE SET
          bot_thread_id = excluded.bot_thread_id,
          recipe_version = excluded.recipe_version,
          params_json = excluded.params_json,
          params_hash = excluded.params_hash,
          routine_definition_hash = excluded.routine_definition_hash,
          enabled = excluded.enabled,
          last_snapshot_hash = CASE
            WHEN ${changed ? 1 : 0} = 1 THEN NULL
            ELSE nuko_rsi_routine_precheck_shadow_watches.last_snapshot_hash
          END,
          last_snapshot_json = CASE
            WHEN ${changed ? 1 : 0} = 1 THEN NULL
            ELSE nuko_rsi_routine_precheck_shadow_watches.last_snapshot_json
          END,
          updated_at = excluded.updated_at
      `;
    }),
  );

  const rows = yield* sql<RoutinePreCheckShadowWatchRow>`
    SELECT * FROM nuko_rsi_routine_precheck_shadow_watches
    WHERE task_id = ${input.taskId} AND recipe_id = ${input.recipeId}
    LIMIT 1
  `;
  return shadowWatchFromRow(rows[0]!);
});

export const listEnabledRoutinePreCheckShadowWatches = Effect.fn(
  "NukoRsi.listEnabledRoutinePreCheckShadowWatches",
)(function* (sql: SqlClient.SqlClient, taskId: string, botThreadId: ThreadId) {
  if (!(yield* hasShadowWatchTables(sql))) return [];
  const rows = yield* sql<RoutinePreCheckShadowWatchRow>`
    SELECT * FROM nuko_rsi_routine_precheck_shadow_watches
    WHERE task_id = ${taskId}
      AND bot_thread_id = ${botThreadId}
      AND enabled = 1
    ORDER BY created_at ASC, recipe_id ASC
  `;
  return rows.map(shadowWatchFromRow);
});

export interface PendingRoutineShadowPrediction {
  readonly occurrenceId: string;
  readonly taskId: string;
  readonly botThreadId: ThreadId;
  readonly recipeId: string;
  readonly recipeVersion: number;
  readonly paramsHash: string;
  readonly routineDefinitionHash: string;
  readonly predictedDecision: ShadowPredictedDecision;
  readonly snapshotHash: string | null;
  readonly snapshotJson: string | null;
  readonly detail: string;
  readonly settledAt: string | null;
  readonly createdAt: string;
}

interface PendingRoutineShadowPredictionRow {
  readonly occurrence_id: string;
  readonly task_id: string;
  readonly bot_thread_id: string;
  readonly recipe_id: string;
  readonly recipe_version: number;
  readonly params_hash: string;
  readonly routine_definition_hash: string;
  readonly predicted_decision: string;
  readonly snapshot_hash: string | null;
  readonly snapshot_json: string | null;
  readonly detail: string;
  readonly settled_at: string | null;
  readonly created_at: string;
}

const pendingShadowFromRow = (
  row: PendingRoutineShadowPredictionRow,
): PendingRoutineShadowPrediction => ({
  occurrenceId: row.occurrence_id,
  taskId: row.task_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  recipeId: row.recipe_id,
  recipeVersion: row.recipe_version,
  paramsHash: row.params_hash,
  routineDefinitionHash: row.routine_definition_hash,
  predictedDecision: row.predicted_decision as ShadowPredictedDecision,
  snapshotHash: row.snapshot_hash,
  snapshotJson: row.snapshot_json,
  detail: row.detail,
  settledAt: row.settled_at,
  createdAt: row.created_at,
});

export const recordPendingRoutineShadowPrediction = Effect.fn(
  "NukoRsi.recordPendingRoutineShadowPrediction",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly occurrenceId: string;
    readonly taskId: string;
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly recipeVersion: number;
    readonly paramsHash: string;
    readonly routineDefinitionHash: string;
    readonly predictedDecision: ShadowPredictedDecision;
    readonly snapshotHash: string | null;
    readonly snapshotJson: string | null;
    readonly detail: string;
    readonly createdAt: string;
  },
) {
  yield* ensureRsiTables(sql);
  yield* sql`
    INSERT INTO nuko_rsi_routine_precheck_shadow_pending (
      occurrence_id, task_id, bot_thread_id, recipe_id, recipe_version,
      params_hash, routine_definition_hash, predicted_decision,
      snapshot_hash, snapshot_json, detail, settled_at, created_at
    ) VALUES (
      ${input.occurrenceId}, ${input.taskId}, ${input.botThreadId}, ${input.recipeId},
      ${input.recipeVersion}, ${input.paramsHash}, ${input.routineDefinitionHash},
      ${input.predictedDecision}, ${input.snapshotHash}, ${input.snapshotJson},
      ${input.detail.slice(0, 320)}, NULL, ${input.createdAt}
    )
    ON CONFLICT (occurrence_id, recipe_id) DO NOTHING
  `;
});

export const findPendingRoutineShadowPrediction = Effect.fn(
  "NukoRsi.findPendingRoutineShadowPrediction",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly occurrenceId: string;
    readonly taskId: string;
    readonly recipeId: string;
    readonly botThreadId: ThreadId;
  },
) {
  if (!(yield* hasShadowWatchTables(sql))) return null;
  const rows = yield* sql<PendingRoutineShadowPredictionRow>`
    SELECT * FROM nuko_rsi_routine_precheck_shadow_pending
    WHERE occurrence_id = ${input.occurrenceId}
      AND task_id = ${input.taskId}
      AND recipe_id = ${input.recipeId}
      AND bot_thread_id = ${input.botThreadId}
    LIMIT 1
  `;
  return rows[0] === undefined ? null : pendingShadowFromRow(rows[0]);
});

export const discardPendingRoutineShadowPredictions = Effect.fn(
  "NukoRsi.discardPendingRoutineShadowPredictions",
)(function* (sql: SqlClient.SqlClient, occurrenceId: string) {
  if (!(yield* hasShadowWatchTables(sql))) return;
  yield* sql`
    DELETE FROM nuko_rsi_routine_precheck_shadow_pending
    WHERE occurrence_id = ${occurrenceId}
      AND settled_at IS NULL
  `;
});

/**
 * Server-owned shadow settlement hook called inside `settleOccurrence`.
 * Evaluates pending launch predictions and re-evaluates existing shadow runs on result replacement.
 */
export const settleRoutinePreCheckShadowPredictions = Effect.fn(
  "NukoRsi.settleRoutinePreCheckShadowPredictions",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly taskId: string;
    readonly occurrenceId: string;
    readonly resultKind: string | null;
    readonly settledAt: string;
    readonly isLatest?: boolean | undefined;
  },
) {
  if (!(yield* hasShadowWatchTables(sql))) return;
  const actualOutcome = mapRoutineResultKindToShadowOutcome(input.resultKind);
  if (actualOutcome === null) return;

  const pendingRows = yield* sql<PendingRoutineShadowPredictionRow>`
    SELECT * FROM nuko_rsi_routine_precheck_shadow_pending
    WHERE occurrence_id = ${input.occurrenceId}
      AND task_id = ${input.taskId}
      AND settled_at IS NULL
  `;
  const existingShadowRuns = yield* sql<ShadowRunRow>`
    SELECT * FROM nuko_rsi_recipe_shadow_runs
    WHERE occurrence_id = ${input.occurrenceId}
      AND task_id = ${input.taskId}
  `;
  if (pendingRows.length === 0 && existingShadowRuns.length === 0) return;

  const reconcileRecipeFromShadowEvaluation = Effect.fn(
    "NukoRsi.reconcileRecipeFromShadowEvaluation",
  )(function* (args: {
    readonly botThreadId: ThreadId;
    readonly recipeId: string;
    readonly taskId: string;
    readonly recipeVersion: number;
    readonly paramsHash: string;
    readonly routineDefinitionHash: string;
  }) {
    const recipeRows = yield* sql<{
      readonly id: string;
      readonly current_version: number;
      readonly status: string;
      readonly last_outcome: string | null;
      readonly shadow_rejected_version: number | null;
    }>`
      SELECT id, current_version, status, last_outcome, shadow_rejected_version
      FROM nuko_rsi_recipes
      WHERE id = ${args.recipeId} AND bot_thread_id = ${args.botThreadId}
      LIMIT 1
    `;
    const recipeRow = recipeRows[0];
    if (recipeRow === undefined || args.recipeVersion !== recipeRow.current_version) return;

    const evaluation = yield* readShadowPromotionEvaluation(sql, {
      botThreadId: args.botThreadId,
      recipeId: args.recipeId,
      taskId: args.taskId,
      recipeVersion: args.recipeVersion,
      paramsHash: args.paramsHash,
      routineDefinitionHash: args.routineDefinitionHash,
    });

    if (evaluation.state === "rejected") {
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
            shadow_rejected_version = ${args.recipeVersion},
            updated_at = ${input.settledAt}
        WHERE id = ${recipeRow.id}
          AND current_version = ${recipeRow.current_version}
      `;
      yield* disablePreCheckBindingsForRecipe(sql, {
        botThreadId: args.botThreadId,
        recipeId: recipeRow.id,
        nowIso: input.settledAt,
      });
    } else if (evaluation.state === "promotion_ready" && recipeRow.status !== "adopted") {
      const versionRejected =
        recipeRow.shadow_rejected_version === args.recipeVersion ||
        (yield* hasShadowRejectionForVersion(sql, {
          botThreadId: args.botThreadId,
          recipeId: recipeRow.id,
          recipeVersion: args.recipeVersion,
        }));
      if (!versionRejected) {
        yield* sql`
          UPDATE nuko_rsi_recipes
          SET last_outcome = 'promotion_ready',
              updated_at = ${input.settledAt}
          WHERE id = ${recipeRow.id}
            AND current_version = ${recipeRow.current_version}
        `;
      }
    } else if (evaluation.state === "pending" && recipeRow.last_outcome === "promotion_ready") {
      yield* sql`
        UPDATE nuko_rsi_recipes
        SET last_outcome = NULL,
            updated_at = ${input.settledAt}
        WHERE id = ${recipeRow.id}
          AND current_version = ${recipeRow.current_version}
      `;
    }
  });

  const processedRecipeVersions = new Set<string>();

  for (const pending of pendingRows) {
    processedRecipeVersions.add(`${pending.recipe_id}:${pending.recipe_version}`);
    const recipeRows = yield* sql<{ readonly id: string }>`
      SELECT id
      FROM nuko_rsi_recipes
      WHERE id = ${pending.recipe_id} AND bot_thread_id = ${pending.bot_thread_id}
      LIMIT 1
    `;
    if (recipeRows[0] === undefined) {
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_shadow_pending
        SET settled_at = ${input.settledAt}
        WHERE occurrence_id = ${pending.occurrence_id} AND recipe_id = ${pending.recipe_id}
      `;
      continue;
    }

    const predictedDecision = pending.predicted_decision as ShadowPredictedDecision;
    const { exactMatch, falseSuppression } = classifyShadowComparison(
      predictedDecision,
      actualOutcome,
    );
    const id = `shd-${NodeCrypto.createHash("sha256")
      .update(
        `${pending.task_id}:${pending.recipe_id}:${pending.recipe_version}:${pending.occurrence_id}`,
      )
      .digest("hex")
      .slice(0, 12)}`;

    yield* sql`
      INSERT INTO nuko_rsi_recipe_shadow_runs (
        id, recipe_id, bot_thread_id, task_id, occurrence_id, recipe_version,
        params_hash, routine_definition_hash,
        predicted_decision, actual_outcome, exact_match, false_suppression,
        snapshot_hash, detail, created_at
      ) VALUES (
        ${id},
        ${pending.recipe_id},
        ${pending.bot_thread_id},
        ${pending.task_id},
        ${pending.occurrence_id},
        ${pending.recipe_version},
        ${pending.params_hash},
        ${pending.routine_definition_hash},
        ${predictedDecision},
        ${actualOutcome},
        ${exactMatch ? 1 : 0},
        ${falseSuppression ? 1 : 0},
        ${pending.snapshot_hash},
        ${pending.detail.slice(0, 320)},
        ${input.settledAt}
      )
      ON CONFLICT (task_id, recipe_id, recipe_version, occurrence_id) DO UPDATE SET
        actual_outcome = excluded.actual_outcome,
        exact_match = excluded.exact_match,
        false_suppression = excluded.false_suppression
    `;

    // Advance or clear the server-owned shadow watch baseline (matching pre-check settlement rules).
    if (input.resultKind === "failed") {
      if (input.isLatest !== false) {
        yield* sql`
          UPDATE nuko_rsi_routine_precheck_shadow_watches
          SET last_snapshot_hash = NULL,
              last_snapshot_json = NULL,
              updated_at = ${input.settledAt}
          WHERE task_id = ${pending.task_id}
            AND recipe_id = ${pending.recipe_id}
        `;
      }
    } else if (
      input.isLatest !== false &&
      pending.snapshot_hash !== null &&
      pending.snapshot_json !== null
    ) {
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_shadow_watches
        SET last_snapshot_hash = ${pending.snapshot_hash},
            last_snapshot_json = ${pending.snapshot_json},
            updated_at = ${input.settledAt}
        WHERE task_id = ${pending.task_id}
          AND recipe_id = ${pending.recipe_id}
          AND recipe_version = ${pending.recipe_version}
          AND params_hash = ${pending.params_hash}
          AND routine_definition_hash = ${pending.routine_definition_hash}
      `;
    }

    yield* reconcileRecipeFromShadowEvaluation({
      botThreadId: ThreadId.make(pending.bot_thread_id),
      recipeId: pending.recipe_id,
      taskId: pending.task_id,
      recipeVersion: pending.recipe_version,
      paramsHash: pending.params_hash,
      routineDefinitionHash: pending.routine_definition_hash,
    });

    yield* sql`
      UPDATE nuko_rsi_routine_precheck_shadow_pending
      SET settled_at = ${input.settledAt}
      WHERE occurrence_id = ${pending.occurrence_id} AND recipe_id = ${pending.recipe_id}
    `;
  }

  // On occurrence result replacement (e.g. a delegated follow-up report changes an already-settled
  // run from `nothing` to `attention` or `failed`), pending rows were already consumed on the
  // initial settlement. Re-evaluate every existing shadow run recorded for this occurrence against
  // the new authoritative outcome inside the same settlement transaction.
  for (const existing of existingShadowRuns) {
    const key = `${existing.recipe_id}:${existing.recipe_version}`;
    if (processedRecipeVersions.has(key)) continue;

    const predictedDecision = existing.predicted_decision as ShadowPredictedDecision;
    const { exactMatch, falseSuppression } = classifyShadowComparison(
      predictedDecision,
      actualOutcome,
    );

    yield* sql`
      UPDATE nuko_rsi_recipe_shadow_runs
      SET actual_outcome = ${actualOutcome},
          exact_match = ${exactMatch ? 1 : 0},
          false_suppression = ${falseSuppression ? 1 : 0}
      WHERE id = ${existing.id}
    `;

    if (input.resultKind === "failed" && input.isLatest !== false) {
      yield* sql`
        UPDATE nuko_rsi_routine_precheck_shadow_watches
        SET last_snapshot_hash = NULL,
            last_snapshot_json = NULL,
            updated_at = ${input.settledAt}
        WHERE task_id = ${input.taskId}
          AND recipe_id = ${existing.recipe_id}
      `;
    }

    yield* reconcileRecipeFromShadowEvaluation({
      botThreadId: ThreadId.make(existing.bot_thread_id),
      recipeId: existing.recipe_id,
      taskId: existing.task_id ?? input.taskId,
      recipeVersion: existing.recipe_version,
      paramsHash: existing.params_hash ?? "",
      routineDefinitionHash: existing.routine_definition_hash ?? "",
    });
  }
});

/**
 * Reconciles any pending pre-check snapshots whose routine occurrence has already transitioned
 * to `settled` or `abandoned` in `nuko_routine_runs`.
 */
export const reconcilePendingRoutinePreCheckSnapshots = Effect.fn(
  "NukoRsi.reconcilePendingRoutinePreCheckSnapshots",
)(function* (sql: SqlClient.SqlClient, taskId: string) {
  const tableRows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name = 'nuko_routine_runs'
  `;
  if (tableRows.length === 0) return;

  const terminalPending = yield* sql<{
    readonly occurrence_id: string;
    readonly state: string;
    readonly result_kind: string | null;
    readonly settled_at: string | null;
    readonly started_at: string;
  }>`
    SELECT p.occurrence_id, rr.state, rr.result_kind, rr.settled_at, rr.started_at
    FROM nuko_rsi_routine_precheck_pending_snapshots AS p
    INNER JOIN nuko_routine_runs AS rr ON rr.occurrence_id = p.occurrence_id
    WHERE p.task_id = ${taskId}
      AND rr.state IN ('settled', 'abandoned')
    ORDER BY rr.started_at ASC, p.created_at ASC
  `;
  if (terminalPending.length === 0) return;

  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const row of terminalPending) {
        if (row.state === "abandoned") {
          yield* sql`
            DELETE FROM nuko_rsi_routine_precheck_pending_snapshots
            WHERE occurrence_id = ${row.occurrence_id}
          `;
        } else {
          yield* settleRoutinePreCheckSnapshot(sql, {
            taskId,
            occurrenceId: row.occurrence_id,
            resultKind: row.result_kind,
            settledAt: row.settled_at ?? nowIso,
          });
        }
      }
    }),
  );
});

export interface RoutineTrailingCostEstimate {
  readonly sampleCount: number;
  readonly avgTokens: number;
  readonly avgUsdCost: number;
}

export const readRoutineTrailingAverageCost = Effect.fn("NukoRsi.readRoutineTrailingAverageCost")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly botThreadId: ThreadId;
      readonly taskId: string;
      readonly windowHours?: number | undefined;
      readonly maxSamples?: number | undefined;
    },
  ) {
    yield* ensureRsiTables(sql);
    const windowHours = Math.max(1, Math.round(input.windowHours ?? 336));
    const maxSamples = Math.min(100, Math.max(1, Math.round(input.maxSamples ?? 20)));
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const sinceIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs - windowHours * 3_600_000));

    const tableRows = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'nuko_routine_runs'
    `;
    const hasRoutineRuns = tableRows.length > 0;

    // Sample ONLY comparable settled scheduled occurrences (excluding manual, webhook, and failed runs),
    // grouped by occurrence_id so multi-turn occurrences are summed into a single comparable run.
    const perRunRows = hasRoutineRuns
      ? yield* sql<{ readonly run_tokens: number; readonly run_usd: number }>`
          SELECT
            COALESCE(SUM(t.input_tokens + t.output_tokens), 0) AS run_tokens,
            COALESCE(SUM(t.usd_cost), 0) AS run_usd
          FROM nuko_routine_runs AS rr
          INNER JOIN nuko_rsi_telemetry AS t
            ON t.bot_thread_id = ${input.botThreadId}
            AND t.thread_id = rr.thread_id
            AND t.created_at >= ${sinceIso}
            AND t.id NOT LIKE 'rec-%'
            AND t.id NOT LIKE 'stall-%'
            AND t.id NOT LIKE 'corr-%'
            AND t.id NOT LIKE 'verif-%'
            AND (t.routine_task_id IS NULL OR t.routine_task_id = ${input.taskId})
          WHERE rr.task_id = ${input.taskId}
            AND rr.state = 'settled'
            AND rr.thread_id IS NOT NULL
            AND COALESCE(rr.result_kind, '') <> 'failed'
            AND rr.occurrence_id NOT LIKE '%:manual'
            AND rr.occurrence_id NOT LIKE '%:webhook:%'
            AND rr.started_at >= ${sinceIso}
          GROUP BY rr.occurrence_id
          ORDER BY MAX(rr.started_at) DESC
          LIMIT ${maxSamples}
        `
      : yield* sql<{ readonly run_tokens: number; readonly run_usd: number }>`
          SELECT
            COALESCE(SUM(t.input_tokens + t.output_tokens), 0) AS run_tokens,
            COALESCE(SUM(t.usd_cost), 0) AS run_usd
          FROM nuko_rsi_telemetry AS t
          WHERE t.bot_thread_id = ${input.botThreadId}
            AND t.created_at >= ${sinceIso}
            AND t.id NOT LIKE 'rec-%'
            AND t.id NOT LIKE 'stall-%'
            AND t.id NOT LIKE 'corr-%'
            AND t.id NOT LIKE 'verif-%'
            AND t.outcome = 'completed'
            AND t.routine_task_id = ${input.taskId}
          GROUP BY COALESCE(NULLIF(t.run_id, ''), t.thread_id)
          ORDER BY MAX(t.created_at) DESC
          LIMIT ${maxSamples}
        `;

    if (perRunRows.length === 0) {
      return { sampleCount: 0, avgTokens: 0, avgUsdCost: 0 };
    }
    let totalTokens = 0;
    let totalUsd = 0;
    for (const row of perRunRows) {
      totalTokens += Math.max(0, row.run_tokens);
      totalUsd += Math.max(0, row.run_usd);
    }
    const sampleCount = perRunRows.length;
    return {
      sampleCount,
      avgTokens: Math.round(totalTokens / sampleCount),
      avgUsdCost: roundUsd4(totalUsd / sampleCount),
    };
  },
);
