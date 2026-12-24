import {
  EventId,
  type MessageId,
  nukoIsBot,
  type NukoBotCandidate,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { formatOwnerClock } from "../dayReview/time.ts";

export type NukoTellOffTheRecord = (off: {
  readonly message: { readonly id: MessageId; readonly runId: RunId | null };
  readonly words: string;
  readonly untilMs: number;
}) => Effect.Effect<void>;

const lineOfMessage = (messageId: MessageId) =>
  TurnItemId.make(`turn-item:nuko-off-the-record:${messageId}`);

type Move = Pick<
  Parameters<EventSinkV2Shape["write"]>[0],
  "moveTurnItemToEnd" | "moveTurnItemBefore"
>;

export const nukoMoveOffTheRecordLine = Effect.fn("Nuko.moveOffTheRecordLine")(
  function* (
    eventSink: Pick<EventSinkV2Shape, "write">,
    projections: Pick<ProjectionStoreV2Shape, "getTurnItem">,
    { threadId, messageId }: { readonly threadId: ThreadId; readonly messageId: MessageId },
    { moveTurnItemToEnd, moveTurnItemBefore }: Move,
  ) {
    if (moveTurnItemToEnd === undefined && moveTurnItemBefore === undefined) return;
    const line = yield* projections.getTurnItem({
      threadId,
      itemId: lineOfMessage(messageId),
    });
    if (line === null) return;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      ...(moveTurnItemBefore === undefined
        ? { moveTurnItemToEnd: line.id }
        : { moveTurnItemBefore: { ...moveTurnItemBefore, itemId: line.id } }),
      events: [
        {
          id: EventId.make(`event:${line.id}:${DateTime.toEpochMillis(now)}:moved`),
          type: "turn-item.updated",
          threadId,
          ...(line.runId === null ? {} : { runId: line.runId }),
          occurredAt: now,
          payload: line,
        },
      ],
    });
  },
  Effect.ignoreCause({ log: true }),
);

const itemBelowMessage = Effect.fn("Nuko.itemBelowMessage")(function* (
  projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId,
  messageId: MessageId,
) {
  const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunIds: [runId],
  });
  const messageItemId = IdAllocator.derive.userTurnItem({ messageId });
  const at = turnItems.find(({ id }) => id === messageItemId)?.ordinal ?? Infinity;
  return turnItems
    .filter(({ ordinal }) => ordinal > at)
    .toSorted((left, right) => left.ordinal - right.ordinal)[0]?.id;
});

export const nukoOffTheRecordLine =
  (
    eventSink: Pick<EventSinkV2Shape, "write">,
    projections: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getTurnItem">,
    thread: (NukoBotCandidate & { readonly id: ThreadId }) | null,
    run: Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "providerThreadId">,
  ): NukoTellOffTheRecord =>
  ({ message, words, untilMs }) =>
    Effect.gen(function* () {
      if (thread === null || !nukoIsBot(thread, true)) return;
      const now = yield* DateTime.now;
      const threadId = thread.id;
      const runId = message.runId ?? run.id;
      const itemId = lineOfMessage(message.id);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:${itemId}:${DateTime.toEpochMillis(now)}`),
            type: "turn-item.updated",
            threadId,
            runId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: itemId,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: "Off the record",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "warning",
              message: `Off the record until ${formatOwnerClock(untilMs)}. No new memories from here. You wrote "${words}".`,
              nukoBotTool: true,
            },
          },
        ],
      });
      const beforeItemId = yield* itemBelowMessage(projections, threadId, runId, message.id);
      const somethingCameBetween = beforeItemId !== undefined && beforeItemId !== itemId;
      if (somethingCameBetween)
        yield* nukoMoveOffTheRecordLine(
          eventSink,
          projections,
          { threadId, messageId: message.id },
          { moveTurnItemBefore: { itemId, beforeItemId } },
        );
    }).pipe(Effect.ignoreCause({ log: true }));
