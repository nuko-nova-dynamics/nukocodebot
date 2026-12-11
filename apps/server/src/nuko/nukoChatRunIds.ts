import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

const MAX_CONTINUATION_HOPS = 20;
const encodeRunIds = (runIds: ReadonlyArray<RunId>): string => JSON.stringify(runIds);

/**
 * Returns the subset of `wantedRunIds` whose final assistant reply belongs in a Bot's main chat:
 * runs directly started or joined by a human chat message, plus runs that continue (after a server
 * restart, usage limit, or manual/backup retry) a human chat run. Mirrors `isBotChatMessage`.
 */
export const readNukoChatRunIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  wantedRunIds: ReadonlyArray<RunId>,
) {
  if (wantedRunIds.length === 0) return [] as ReadonlyArray<RunId>;
  const encodedRunIds = encodeRunIds(wantedRunIds);
  const rows = yield* sql<{ readonly run_id: RunId }>`
    WITH RECURSIVE continuation_ancestors(target_run_id, ancestor_run_id, depth) AS (
      SELECT value, value, 0
      FROM json_each(${encodedRunIds})
      UNION ALL
      SELECT
        ca.target_run_id,
        COALESCE(
          json_extract(r.payload_json, '$.restartContinuationOfRunId'),
          json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(r.payload_json, '$.manualContinuationOfRunId'),
          json_extract(r.payload_json, '$.backgroundContinuationOfRunId')
        ),
        ca.depth + 1
      FROM continuation_ancestors AS ca
      JOIN orchestration_v2_projection_runs AS r
        ON r.thread_id = ${threadId} AND r.run_id = ca.ancestor_run_id
      WHERE ca.depth < ${MAX_CONTINUATION_HOPS}
        AND COALESCE(
          json_extract(r.payload_json, '$.restartContinuationOfRunId'),
          json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(r.payload_json, '$.manualContinuationOfRunId'),
          json_extract(r.payload_json, '$.backgroundContinuationOfRunId')
        ) IS NOT NULL
    )
    SELECT DISTINCT ca.target_run_id AS run_id
    FROM continuation_ancestors AS ca
    JOIN orchestration_v2_projection_runs AS r
      ON r.thread_id = ${threadId} AND r.run_id = ca.ancestor_run_id
    WHERE json_extract(r.payload_json, '$.nukoBotChatOwned') = 1
    UNION
    SELECT DISTINCT ca.target_run_id AS run_id
    FROM continuation_ancestors AS ca
    JOIN orchestration_v2_projection_messages AS message
      ON message.thread_id = ${threadId} AND message.run_id = ca.ancestor_run_id
    WHERE message.role = 'user'
      AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
      AND json_extract(message.payload_json, '$.idleCompaction') IS NULL
      AND message.message_id NOT LIKE 'pre-compact-flush:%'
      AND message.message_id NOT LIKE 'idle-compact:%'
      AND json_extract(message.payload_json, '$.createdBy') = 'user'
      AND json_extract(message.payload_json, '$.senderThreadId') IS NULL
      AND (
        json_extract(message.payload_json, '$.linkedSender') IS NULL
        OR message.message_id LIKE 'thread:import:%:continue'
      )
    UNION
    SELECT DISTINCT ca.target_run_id AS run_id
    FROM continuation_ancestors AS ca
    JOIN orchestration_v2_projection_turn_items AS ti
      ON ti.thread_id = ${threadId} AND ti.run_id = ca.ancestor_run_id
    WHERE ti.type = 'user_input_request'
      AND json_extract(ti.payload_json, '$.questionAnswer') IS NOT NULL
      AND COALESCE(json_extract(ti.payload_json, '$.responseMode'), '') != 'message'
  `;
  return rows.map((row) => row.run_id);
});
