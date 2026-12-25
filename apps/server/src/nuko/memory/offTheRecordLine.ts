import { EventId, type MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";
import { formatOwnerClock } from "../dayReview/time.ts";
import { offTheRecordLineId } from "./offTheRecordPlace.ts";

export type NukoTellOffTheRecord = (off: {
  readonly message: { readonly id: MessageId; readonly runId: RunId | null };
  readonly words: string;
  readonly untilMs: number;
}) => Effect.Effect<void>;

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
      const threadId = thread.id;
      const runId = message.runId ?? run.id;
      const itemId = offTheRecordLineId(message.id);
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
    }).pipe(Effect.ignoreCause({ log: true }));
