import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Counts confirmed compaction items on a thread (manual `/compact`, server idle compaction,
 * and provider-initiated auto-compaction). Any increment invalidates per-context dedup caches.
 */
export const nukoReadCompactionGeneration = Effect.fn("Nuko.readCompactionGeneration")(function* (
  sql: SqlClient.SqlClient | undefined,
  threadId: ThreadId,
) {
  if (sql === undefined) return 0;
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} AND type = 'compaction' AND status = 'completed'
  `.pipe(Effect.orElseSucceed(() => []));
  return rows[0]?.count ?? 0;
});

/**
 * Identifies the live native provider context window (provider session + native thread + compaction
 * generation). Returns `undefined` when no loaded native context can be proven, failing safe.
 */
export const nukoContextGenerationKey = (
  providerSessionId: string | undefined,
  nativeThreadId: string | null | undefined,
  compactionCount: number,
): string | undefined =>
  providerSessionId === undefined || nativeThreadId == null || nativeThreadId === ""
    ? undefined
    : `${providerSessionId}\0${nativeThreadId}\0c${compactionCount}`;
