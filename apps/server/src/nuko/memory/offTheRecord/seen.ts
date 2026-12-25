import { MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const encodeAsked = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, item: Schema.String }))),
);

export const messagesTheTurnSaw = Effect.fn("Nuko.messagesTheTurnSaw")(
  function* (sql: SqlClient.SqlClient, runId: RunId, messageIds: ReadonlyArray<string>) {
    if (messageIds.length === 0) return new Set<string>();
    const asked = yield* encodeAsked(
      messageIds.map((id) => ({
        id,
        item: IdAllocator.derive.userTurnItem({ messageId: MessageId.make(id) }),
      })),
    );
    const rows = yield* sql<{ readonly id: string }>`
      SELECT m.message_id AS id
      FROM json_each(${asked}) asked
      CROSS JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(asked.value, '$.id')
      WHERE NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items compaction
        WHERE compaction.thread_id = m.thread_id AND compaction.type = 'compaction'
          AND compaction.status = 'completed' AND compaction.updated_at >= m.created_at
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs stopped
        CROSS JOIN orchestration_v2_projection_runs this
        CROSS JOIN orchestration_v2_projection_runs fresh
        WHERE stopped.run_id = m.run_id AND this.run_id = ${runId}
          AND fresh.thread_id = this.thread_id
          AND fresh.ordinal > stopped.ordinal AND fresh.ordinal <= this.ordinal
          AND json_extract(fresh.payload_json, '$.freshContext') = 1
      ) AND EXISTS (
        SELECT 1 FROM (
          SELECT json_extract(payload_json, '$.nativeThreadId') AS session
          FROM orchestration_v2_projection_run_attempts WHERE run_id = ${runId}
        ) now
        WHERE EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts attempt
          JOIN orchestration_v2_projection_provider_turns turn
            ON turn.run_attempt_id = attempt.attempt_id
          JOIN orchestration_v2_projection_turn_items item
            ON item.turn_item_id = json_extract(asked.value, '$.item')
          WHERE attempt.run_id = m.run_id AND item.status = 'completed'
            AND json_extract(attempt.payload_json, '$.nativeThreadId') = now.session
            AND turn.status <> 'pending'
            AND json_extract(turn.payload_json, '$.promptDropped') IS NOT 1
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_context_handoffs handoff
          WHERE handoff.thread_id = m.thread_id
            AND json_extract(handoff.payload_json, '$.delivery.nativeThreadId') = now.session
            AND json_extract(handoff.payload_json, '$.delivery.status') <> 'pending'
            AND EXISTS (
              SELECT 1 FROM json_each(handoff.payload_json, '$.delivery.itemIds') given
              WHERE given.value = json_extract(asked.value, '$.item')
            )
        )
      )
    `;
    return new Set(rows.map(({ id }) => id));
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell what the turn saw; the stopped messages stay out.", {
      cause,
    }).pipe(Effect.as(new Set<string>())),
  ),
);
