import {
  EventId,
  type MessageId,
  nukoIsBot,
  type NukoBotCandidate,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { formatOwnerTime } from "../dayReview/time.ts";

export type NukoTellOffTheRecord = (off: {
  readonly message: { readonly id: MessageId; readonly runId: RunId | null };
  readonly words: string;
  readonly untilMs: number;
}) => Effect.Effect<void>;

// One per message, so sending the same message again after a failure or a restart updates its line.
const lineId = (messageId: MessageId) =>
  TurnItemId.make(`turn-item:nuko-off-the-record:${messageId}`);

export const nukoOffTheRecordLine =
  (
    eventSink: Pick<EventSinkV2Shape, "write">,
    thread: (NukoBotCandidate & { readonly id: ThreadId }) | null,
    run: Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "providerThreadId">,
  ): NukoTellOffTheRecord =>
  ({ message, words, untilMs }) =>
    Effect.gen(function* () {
      if (thread === null || !nukoIsBot(thread, true)) return;
      const now = yield* DateTime.now;
      const until = formatOwnerTime(DateTime.formatIso(DateTime.makeUnsafe(untilMs)));
      const threadId = thread.id;
      const runId = message.runId ?? run.id;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:${lineId(message.id)}:${DateTime.toEpochMillis(now)}`),
            type: "turn-item.updated",
            threadId,
            runId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: lineId(message.id),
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
              message: `Off the record until ${until}, because you wrote "${words}". No new memories are saved from here. The chat itself stays.`,
              nukoBotTool: true,
            },
          },
        ],
      });
    }).pipe(Effect.ignoreCause({ log: true }));

type Move = Pick<
  Parameters<EventSinkV2Shape["write"]>[0],
  "moveTurnItemToEnd" | "moveTurnItemBefore"
>;

/** A message that joined a turn moves to where the Bot read it; its line follows. */
export const nukoMoveOffTheRecordLine = Effect.fn("Nuko.moveOffTheRecordLine")(
  function* (
    eventSink: Pick<EventSinkV2Shape, "write">,
    projections: Pick<ProjectionStoreV2Shape, "getTurnItem">,
    item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
    { moveTurnItemToEnd, moveTurnItemBefore }: Move,
  ) {
    if (moveTurnItemToEnd === undefined && moveTurnItemBefore === undefined) return;
    const { threadId } = item;
    const line = yield* projections.getTurnItem({ threadId, itemId: lineId(item.messageId) });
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
