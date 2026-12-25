import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoOwnerStopped } from "./ownerRunsNext.ts";
import { NUKO_UPDATE_PREFIX } from "./waitingUpdate.ts";
import { NEWS_BEFORE_STOP, noticeForLater } from "./wakeNews.ts";

const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));

const ownerStopped = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  runId: RunId,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const now = events.flatMap(({ event }) =>
    event.type === "turn-item.updated" && event.payload.runId === runId ? [event.payload] : [],
  );
  if (nukoOwnerStopped(now)) return true;
  const stored = yield* sql<{ readonly payload: string }>`
    SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
    WHERE run_id = ${runId} AND type IN ('run_interrupt_request', 'run_interrupt_result')
  `;
  return nukoOwnerStopped(yield* Effect.forEach(stored, ({ payload }) => decodeItem(payload)));
});

export const nukoKeepNewsBeforeStop = Effect.fn("Nuko.keepNewsBeforeStop")(function* (
  sql: SqlClient.SqlClient,
  run: { readonly id: RunId; readonly threadId: ThreadId },
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  if (!(yield* ownerStopped(sql, run.id, events))) return;
  const news = yield* sql<{ readonly key: string; readonly text: string }>`
    WITH RECURSIVE turn(run_id) AS (
      SELECT ${run.id}
      UNION
      SELECT COALESCE(
        json_extract(later.payload_json, '$.restartContinuationOfRunId'),
        json_extract(later.payload_json, '$.usageLimitContinuationOfRunId'),
        json_extract(later.payload_json, '$.manualContinuationOfRunId')
      )
      FROM turn CROSS JOIN orchestration_v2_projection_runs AS later ON later.run_id = turn.run_id
    )
    SELECT wake.wake_key AS key, wake.text AS text FROM nuko_bot_wakes AS wake
    WHERE wake.bot_thread_id = ${run.threadId} AND wake.sent_at IS NOT NULL AND wake.text <> ''
      AND (
        wake.told_in_run IN (SELECT run_id FROM turn)
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS message
          WHERE message.message_id = ${NUKO_UPDATE_PREFIX} || wake.batch_id
            AND message.run_id IN (SELECT run_id FROM turn)
        )
      )
    ORDER BY wake.queued_at, wake.rowid
  `;
  if (news.length === 0) return;
  for (const { key, text } of news)
    yield* noticeForLater(
      sql,
      run.threadId,
      `${NEWS_BEFORE_STOP}${key}`,
      `From before the owner's Stop: ${text}`,
    );
  yield* sql`
    UPDATE nuko_bot_wakes SET text = '', notification_json = '{}'
    WHERE bot_thread_id = ${run.threadId} AND ${sql.in(
      "wake_key",
      news.map(({ key }) => key),
    )}
  `;
});
