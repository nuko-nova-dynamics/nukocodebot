import { EventId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

type TurnUpdate = Extract<OrchestrationV2DomainEvent, { readonly type: "provider-turn.updated" }>;

export const nukoCameWithTheStart = (item: OrchestrationV2TurnItem | null | undefined): boolean =>
  item?.type === "user_message" &&
  item.inputIntent === "promoted_queued_to_steer" &&
  item.status === "pending" &&
  item.providerTurnId === null;

const readAt = (item: OrchestrationV2TurnItem, at: DateTime.Utc) => ({
  ...item,
  status: "completed" as const,
  completedAt: at,
  updatedAt: at,
});

export const makeNukoReadWithTheStart = (
  sql: SqlClient.SqlClient,
  store: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getTurnItem">,
) => {
  const unreadIds = ({ threadId, runId, payload }: TurnUpdate) =>
    sql<{ readonly id: string }>`
      SELECT item.turn_item_id AS id
      FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
      WHERE item.thread_id = ${threadId} AND item.run_id = ${runId}
        AND item.status IN ('pending', 'running', 'waiting')
        AND item.status = 'pending' AND item.type = 'user_message'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
          WHERE attempt.attempt_id = ${payload.runAttemptId}
            AND json_extract(attempt.payload_json, '$.reason') <> 'steering_restart'
        )
      ORDER BY item.ordinal
    `;
  const readBy = Effect.fnUntraced(
    function* (event: TurnUpdate) {
      const read: Array<OrchestrationV2DomainEvent> = [];
      for (const { id } of yield* unreadIds(event)) {
        const item = yield* store.getTurnItem({
          threadId: event.threadId,
          itemId: TurnItemId.make(id),
        });
        if (item === null || !nukoCameWithTheStart(item)) continue;
        read.push({
          id: EventId.make(`${event.id}:nuko-read:${id}`),
          type: "turn-item.updated",
          threadId: event.threadId,
          ...(event.runId === undefined ? {} : { runId: event.runId }),
          occurredAt: event.occurredAt,
          payload: readAt(item, event.occurredAt),
        });
      }
      return read;
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("The next update of this turn marks its messages as read.", {
            cause,
          }).pipe(Effect.as([])),
        ),
      ),
  );
  return Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
    const out: Array<OrchestrationV2DomainEvent> = [];
    for (const event of events) {
      out.push(event);
      if (
        event.type === "provider-turn.updated" &&
        event.runId !== undefined &&
        event.payload.runAttemptId !== null &&
        event.payload.status !== "pending" &&
        event.payload.promptDropped !== true
      )
        out.push(...(yield* readBy(event)));
    }
    return out;
  });
};

type ReadEvent = Omit<Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>, "id">;

export const makeNukoStillUnread = <E>(
  sql: SqlClient.SqlClient,
  write: (events: ReadonlyArray<ReadEvent>) => Effect.Effect<unknown, E>,
) =>
  Effect.fnUntraced(
    function* (item: OrchestrationV2TurnItem) {
      if (!nukoCameWithTheStart(item) || item.runId === null) return true;
      const turns = yield* sql`
        SELECT 1
        FROM orchestration_v2_projection_run_attempts AS attempt
        JOIN orchestration_v2_projection_provider_turns AS turn
          ON turn.run_attempt_id = attempt.attempt_id
        WHERE attempt.run_id = ${item.runId}
          AND json_extract(attempt.payload_json, '$.reason') <> 'steering_restart'
          AND turn.status <> 'pending'
          AND json_extract(turn.payload_json, '$.promptDropped') IS NOT 1
        LIMIT 1
      `;
      if (turns.length === 0) return true;
      const now = yield* DateTime.now;
      yield* write([
        {
          type: "turn-item.updated",
          threadId: item.threadId,
          runId: item.runId,
          occurredAt: now,
          payload: readAt(item, now),
        },
      ]);
      return false;
    },
    (effect, item) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A message stays where it is until its turn can be checked.", {
            threadId: item.threadId,
            itemId: item.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );
