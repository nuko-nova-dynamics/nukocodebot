import { CommandId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "../../orchestration-v2/EventSink.ts";

export const makePostToOwner = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  return Effect.fn("Nuko.postToOwner")(function* (threadId: ThreadId, key: string, text: string) {
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`nuko-post-to-owner:${key}`);
    yield* eventSink.commitCommand({
      commandId,
      threadId,
      commandType: "nuko.post-to-owner",
      acceptedAt: now,
      events: [
        {
          id: yield* ids.allocate.event({ threadId, commandId }),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`nuko-post-to-owner:${key}`),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "dynamic_tool",
            toolName: `mcp__t3-code__${SEND_TO_USER_TOOL_NAME}`,
            input: {},
            output: { sentMessage: text },
          },
        },
      ],
      effects: [],
    });
  });
});
