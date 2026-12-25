import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Reads a thread's context-reset generation from SQLite: both confirmed compaction items
 * (manual `/compact`, server idle compaction, provider-initiated auto-compaction) and
 * rolled-back runs (`CheckpointRollbackService`). Any increment invalidates per-context caches.
 */
export const nukoReadContextGeneration = Effect.fn("Nuko.readContextGeneration")(function* (
  sql: SqlClient.SqlClient | undefined,
  threadId: ThreadId,
) {
  if (sql === undefined) return "0:0";
  const compactions = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} AND type = 'compaction' AND status = 'completed'
  `.pipe(Effect.orElseSucceed(() => []));
  const rollbacks = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND status = 'rolled_back'
  `.pipe(Effect.orElseSucceed(() => []));
  return `${compactions[0]?.count ?? 0}:${rollbacks[0]?.count ?? 0}`;
});

/**
 * Identifies the live native provider context window (provider session + native thread + context
 * reset generation). Returns `undefined` when no loaded native context can be proven, failing safe.
 */
export const nukoContextGenerationKey = (
  providerSessionId: string | undefined,
  nativeThreadId: string | null | undefined,
  generation: string,
): string | undefined =>
  providerSessionId === undefined || nativeThreadId == null || nativeThreadId === ""
    ? undefined
    : `${providerSessionId}\0${nativeThreadId}\0g${generation}`;
