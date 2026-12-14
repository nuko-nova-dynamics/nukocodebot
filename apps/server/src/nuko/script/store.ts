// oxlint-disable effecttsgo/node-builtin-import -- Synchronous SHA-256 of a routine prompt, the same hashing heartbeat.ts uses.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Where NukoScript keeps a routine's program, the program's own memory between ticks, and what it
 * decided on each tick next to what the model reported on the same tick.
 */

export interface ScriptProgram {
  readonly taskId: string;
  readonly botThreadId: string;
  readonly source: string;
  /** Goes up on every save; shadow evidence counts for one version only. */
  readonly version: number;
  /** Hash of the routine prompt the program was written for. A changed prompt stops it. */
  readonly promptHash: string;
  readonly state: unknown;
  readonly consecutiveFailures: number;
  readonly disabledReason: string | null;
}

/** How a tick ran the program. `shadow`: the model ran too. `on`: the program's answer stood. */
export type ScriptTickMode = "shadow" | "on" | "audit";

/** What the program said. `nothing`: no model needed. `model`: run the model. `failed`: it broke. */
export type ScriptVerdict = "nothing" | "model" | "failed";

export interface ScriptEvidence {
  /** Ticks of this version where the model also ran and settled. */
  readonly compared: number;
  /** Of those, ticks where both found nothing: the only ones that count toward promotion. */
  readonly agreements: number;
  /** Of those, ticks where the program said nothing and the model reported something. */
  readonly misses: number;
  /** Of those, ticks where the program asked for the model and the model found nothing. */
  readonly extraModelRuns: number;
}

const ensureScriptTables = (sql: SqlClient.SqlClient) =>
  Effect.all([
    sql`
      CREATE TABLE IF NOT EXISTS nuko_script_programs (
        task_id TEXT PRIMARY KEY,
        bot_thread_id TEXT NOT NULL,
        source TEXT NOT NULL,
        version INTEGER NOT NULL,
        prompt_hash TEXT NOT NULL,
        state_json TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        disabled_reason TEXT,
        cleared INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `,
    sql`
      CREATE TABLE IF NOT EXISTS nuko_script_ticks (
        occurrence_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        mode TEXT NOT NULL,
        verdict TEXT NOT NULL,
        evidence_complete INTEGER NOT NULL,
        failure_kind TEXT,
        failure_message TEXT,
        wall_ms INTEGER NOT NULL,
        host_calls INTEGER NOT NULL,
        model_kind TEXT,
        created_at TEXT NOT NULL
      )
    `,
    sql`CREATE INDEX IF NOT EXISTS nuko_script_ticks_task ON nuko_script_ticks (task_id, version)`,
  ]).pipe(Effect.asVoid);

/** Names the checklist a program was written for. */
export const scriptPromptHash = (prompt: string) =>
  NodeCrypto.createHash("sha256").update(prompt.trim()).digest("hex");

const hasScriptTables = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('nuko_script_programs', 'nuko_script_ticks')
  `.pipe(Effect.map((rows) => rows.length === 2));

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeState = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const parseState = (text: string | null): unknown =>
  text === null ? null : Option.getOrNull(decodeState(text));

export const findScriptProgram = Effect.fn("NukoScript.findProgram")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
) {
  if (!(yield* hasScriptTables(sql))) return null;
  const rows = yield* sql<{
    readonly task_id: string;
    readonly bot_thread_id: string;
    readonly source: string;
    readonly version: number;
    readonly prompt_hash: string;
    readonly state_json: string | null;
    readonly consecutive_failures: number;
    readonly disabled_reason: string | null;
    readonly cleared: number;
  }>`SELECT * FROM nuko_script_programs WHERE task_id = ${taskId}`;
  const row = rows[0];
  if (row === undefined || row.cleared !== 0) return null;
  return {
    taskId: row.task_id,
    botThreadId: row.bot_thread_id,
    source: row.source,
    version: row.version,
    promptHash: row.prompt_hash,
    state: parseState(row.state_json),
    consecutiveFailures: row.consecutive_failures,
    disabledReason: row.disabled_reason,
  } satisfies ScriptProgram;
});

/**
 * Saves a new version of a routine's program. Its state and failure count start over. Versions
 * are never reused, even after `clear`, so no evidence or state crosses from one program to another.
 */
export const saveScriptProgram = Effect.fn("NukoScript.saveProgram")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly taskId: string;
    readonly botThreadId: string;
    readonly source: string;
    readonly promptHash: string;
    readonly at: string;
  },
) {
  yield* ensureScriptTables(sql);
  const rows = yield* sql<{ readonly version: number }>`
      INSERT INTO nuko_script_programs
        (task_id, bot_thread_id, source, version, prompt_hash, state_json,
         consecutive_failures, disabled_reason, updated_at)
      VALUES (${input.taskId}, ${input.botThreadId}, ${input.source}, 1, ${input.promptHash},
              NULL, 0, NULL, ${input.at})
      ON CONFLICT (task_id) DO UPDATE SET
        bot_thread_id = excluded.bot_thread_id, source = excluded.source,
        version = nuko_script_programs.version + 1, prompt_hash = excluded.prompt_hash,
        state_json = NULL, consecutive_failures = 0, disabled_reason = NULL, cleared = 0,
        updated_at = excluded.updated_at
      RETURNING version
    `;
  return rows[0]?.version ?? 1;
});

export const deleteScriptProgram = Effect.fn("NukoScript.deleteProgram")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
) {
  if (!(yield* hasScriptTables(sql))) return false;
  // Kept as a cleared row whose version moves on, so a run still in flight commits nothing.
  const rows = yield* sql<{ readonly task_id: string }>`
      UPDATE nuko_script_programs
      SET cleared = 1, version = version + 1, state_json = NULL
      WHERE task_id = ${taskId} AND cleared = 0
      RETURNING task_id
    `;
  return rows.length > 0;
});

/** After this many failures in a row a program stops running until it is saved again. */
export const SCRIPT_MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Records one tick and returns the mode that stands. A tick commits the program's state only if
 * its version is still the live one. An "on" tick stands only if, inside this transaction, the
 * version is still live, enabled and promoted; otherwise it is recorded as shadow and the model runs.
 */
export const recordScriptTick = Effect.fn("NukoScript.recordTick")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly occurrenceId: string;
    readonly taskId: string;
    readonly version: number;
    /** The checklist hash the program was written for; an "on" tick needs the live one to match. */
    readonly promptHash: string;
    readonly mode: ScriptTickMode;
    readonly verdict: ScriptVerdict;
    readonly evidenceComplete: boolean;
    readonly failure: { readonly kind: string; readonly message: string } | null;
    readonly wallMs: number;
    readonly hostCalls: number;
    /** The program's state after the run; undefined when it did not finish. */
    readonly state: unknown;
    readonly at: string;
  },
) {
  const stateJson = input.state === undefined ? null : yield* encodeState(input.state ?? null);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const live = yield* sql<{ readonly task_id: string }>`
        SELECT task_id FROM nuko_script_programs
        WHERE task_id = ${input.taskId} AND version = ${input.version}
          AND cleared = 0 AND disabled_reason IS NULL
      `;
      const prompts = yield* sql<{ readonly prompt: string }>`
        SELECT prompt FROM scheduled_tasks WHERE task_id = ${input.taskId}
      `;
      const checklistLive =
        prompts[0] !== undefined && scriptPromptHash(prompts[0].prompt) === input.promptHash;
      const mode: ScriptTickMode =
        input.mode === "on" &&
        (live.length === 0 ||
          !checklistLive ||
          !isPromoted(yield* scriptEvidence(sql, input.taskId, input.version)))
          ? "shadow"
          : input.mode;
      yield* sql`
        INSERT OR IGNORE INTO nuko_script_ticks
          (occurrence_id, task_id, version, mode, verdict, evidence_complete, failure_kind,
           failure_message, wall_ms, host_calls, model_kind, created_at)
        VALUES (${input.occurrenceId}, ${input.taskId}, ${input.version}, ${mode},
                ${input.verdict}, ${input.evidenceComplete ? 1 : 0},
                ${input.failure?.kind ?? null}, ${input.failure?.message.slice(0, 500) ?? null},
                ${Math.round(input.wallMs)}, ${input.hostCalls}, NULL, ${input.at})
      `;
      if (input.verdict === "failed") {
        yield* sql`
          UPDATE nuko_script_programs
          SET consecutive_failures = consecutive_failures + 1,
              disabled_reason = CASE
                WHEN consecutive_failures + 1 >= ${SCRIPT_MAX_CONSECUTIVE_FAILURES}
                  THEN ${`It failed ${SCRIPT_MAX_CONSECUTIVE_FAILURES} times in a row; the last: ${input.failure?.message.slice(0, 300) ?? "unknown"}`}
                ELSE disabled_reason END
          WHERE task_id = ${input.taskId} AND version = ${input.version}
        `;
        return mode;
      }
      yield* sql`
        UPDATE nuko_script_programs
        SET consecutive_failures = 0,
            state_json = ${stateJson}
        WHERE task_id = ${input.taskId} AND version = ${input.version} AND cleared = 0
      `;
      return mode;
    }),
  );
});

/**
 * The model's result for a tick the program also judged: called when the routine's run settles,
 * inside the settlement's transaction. A routine without NukoScript has no tables and no rows.
 */
export const settleScriptTick = Effect.fn("NukoScript.settleTick")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly occurrenceId: string; readonly resultKind: string },
) {
  if (!(yield* hasScriptTables(sql))) return;
  // A later turn can replace a run's result; a recorded miss is never undone by it.
  yield* sql`
      UPDATE nuko_script_ticks
      SET model_kind = CASE WHEN model_kind = 'attention' THEN model_kind ELSE ${input.resultKind} END
      WHERE occurrence_id = ${input.occurrenceId}
    `;
});

/** What the model said on the ticks where this version also ran. */
export const scriptEvidence = Effect.fn("NukoScript.evidence")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
  version: number,
) {
  if (!(yield* hasScriptTables(sql)))
    return { compared: 0, agreements: 0, misses: 0, extraModelRuns: 0 } satisfies ScriptEvidence;
  const rows = yield* sql<{
    readonly compared: number;
    readonly agreements: number | null;
    readonly misses: number | null;
    readonly extra: number | null;
  }>`
      SELECT COUNT(*) AS compared,
             SUM(CASE WHEN verdict = 'nothing' AND model_kind = 'nothing' THEN 1 ELSE 0 END) AS agreements,
             SUM(CASE WHEN verdict = 'nothing' AND model_kind = 'attention' THEN 1 ELSE 0 END) AS misses,
             SUM(CASE WHEN verdict = 'model' AND model_kind = 'nothing' THEN 1 ELSE 0 END) AS extra
      FROM nuko_script_ticks
      WHERE task_id = ${taskId} AND version = ${version}
        AND model_kind IS NOT NULL AND verdict <> 'failed'
    `;
  const row = rows[0];
  return {
    compared: row?.compared ?? 0,
    agreements: row?.agreements ?? 0,
    misses: row?.misses ?? 0,
    extraModelRuns: row?.extra ?? 0,
  } satisfies ScriptEvidence;
});

/** Ticks where the program and the model both found nothing, with no miss, before "nothing" stands. */
export const SCRIPT_PROMOTION_TICKS = 10;

export const isPromoted = (evidence: ScriptEvidence) =>
  evidence.misses === 0 && evidence.agreements >= SCRIPT_PROMOTION_TICKS;
