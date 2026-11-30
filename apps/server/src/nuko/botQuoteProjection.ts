import { MessageId, RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export interface NukoBotQuoteFilter {
  readonly nukoQuoteTimeRange?: { readonly from: string; readonly before: string };
  readonly nukoQuotePreviousRun?: { readonly at: string; readonly exclude: RunId | null };
}

export const nukoResolveBotQuoteFilter = Effect.fn("Nuko.resolveBotQuoteFilter")(function* <
  F extends NukoBotQuoteFilter,
>(sql: SqlClient.SqlClient, threadId: ThreadId, filter: F | undefined) {
  const range = filter?.nukoQuoteTimeRange;
  if (range !== undefined) {
    // Include queued messages. The caller checks their author and orders them by send time.
    const rows = yield* sql<{ message_id: string }>`
      SELECT message_id FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND role = 'user'
        AND created_at >= ${range.from} AND created_at < ${range.before}
    `;
    return { ...filter, messageIds: rows.map(({ message_id }) => MessageId.make(message_id)) };
  }
  const previous = filter?.nukoQuotePreviousRun;
  if (previous === undefined) return filter;
  const rows = yield* sql<{ run_id: string }>`
    SELECT run_id FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId}
      AND (${previous.exclude} IS NULL OR run_id <> ${previous.exclude})
      AND json_extract(payload_json, '$.startedAt') < ${previous.at}
    ORDER BY json_extract(payload_json, '$.startedAt') DESC, ordinal DESC LIMIT 1
  `;
  return { ...filter, runIds: rows.map(({ run_id }) => RunId.make(run_id)) };
});
