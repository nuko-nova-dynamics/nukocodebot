import { EventId, type MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { botDecidesOffTheRecord } from "./offTheRecord/switch.ts";

const LINE = "turn-item:nuko-off-the-record:";
const ITEMS_PER_RUN = 1_000_000;

export const offTheRecordLineId = (messageId: MessageId) => TurnItemId.make(`${LINE}${messageId}`);

type Write = Parameters<EventSinkV2Shape["write"]>[0];
interface Moves {
  readonly moveTurnItemToEnd?: Write["moveTurnItemToEnd"] | undefined;
  readonly moveTurnItemBefore?: Write["moveTurnItemBefore"] | undefined;
}

export const makeNukoOffTheRecordPlace = (
  sql: SqlClient.SqlClient,
  projections: Pick<ProjectionStoreV2Shape, "getTurnItem">,
) => ({
  withLines: Effect.fn("Nuko.withOffTheRecordLines")(function* (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) {
    if (botDecidesOffTheRecord()) return events;
    const withLines: Array<OrchestrationV2DomainEvent> = [];
    for (const event of events) {
      withLines.push(event);
      if (event.type !== "turn-item.updated" || event.payload.type !== "user_message") continue;
      const waitsForItsTurn = event.payload.status === "pending";
      if (waitsForItsTurn) continue;
      const { threadId, messageId, runId } = event.payload;
      const line = yield* projections.getTurnItem({
        threadId,
        itemId: offTheRecordLineId(messageId),
      });
      if (line === null) continue;
      withLines.push({
        ...event,
        id: EventId.make(`${event.id}:off-the-record`),
        payload: { ...line, runId },
      });
    }
    return withLines;
  }),
  movesOf: Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
    given: Moves,
  ): Effect.fn.Return<Moves & { readonly event: OrchestrationV2DomainEvent }, SqlError.SqlError> {
    if (event.type !== "turn-item.updated" || !event.payload.id.startsWith(LINE))
      return { event, ...given };
    const item = event.payload;
    const messageItemId = IdAllocator.derive.userTurnItem({
      messageId: item.id.slice(LINE.length) as MessageId,
    });
    const [below] = yield* sql<{ readonly id: string }>`
      SELECT next.turn_item_id AS id
      FROM orchestration_v2_turn_item_positions AS message
      JOIN orchestration_v2_turn_item_positions AS next
        ON next.thread_id = message.thread_id
        AND next.ordinal > message.ordinal
        AND next.ordinal < (message.ordinal / ${ITEMS_PER_RUN} + 1) * ${ITEMS_PER_RUN}
      WHERE message.thread_id = ${item.threadId} AND message.turn_item_id = ${messageItemId}
      ORDER BY next.ordinal
      LIMIT 1
    `;
    if (below === undefined) return { event, moveTurnItemToEnd: item.id };
    if (below.id === item.id) return { event };
    return {
      event,
      moveTurnItemBefore: { itemId: item.id, beforeItemId: TurnItemId.make(below.id) },
    };
  }),
});
