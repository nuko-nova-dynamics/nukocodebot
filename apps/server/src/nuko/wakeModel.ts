import type {
  MessageId,
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { isBufferedProviderNotification } from "../orchestration-v2/NotificationMailbox.ts";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

const nukoWakeAsText = (text: string) =>
  `${text}\n\nThis finished after the thread moved to another model, so its full output may have stayed with the agent that started it. Check the result, or run it again if you still need it.`;

export const nukoMovedWake = (
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): OrchestrationV2ConversationMessage | undefined => {
  if (run.providerInstanceId === projection.thread.modelSelection.instanceId) return undefined;
  const message = projection.messages.find(({ id }) => id === run.userMessageId);
  return message === undefined || !isBufferedProviderNotification(message)
    ? undefined
    : {
        ...message,
        creationSource: "server",
        followsThreadSelection: true,
        text: nukoWakeAsText(message.text),
      };
};

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export const nukoWakeFor = (
  { modelSelection }: OrchestrationV2ThreadProjection["thread"],
  command: Dispatch,
): Dispatch =>
  command.nukoHeldBy === undefined || command.nukoHeldBy === modelSelection.instanceId
    ? command
    : { ...command, creationSource: "server", text: nukoWakeAsText(command.text) };

export const nukoFreesHolder = (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  request: Pick<ProviderContinuationRequest, "threadId" | "nukoLetGo">,
  messageId: MessageId,
) => {
  let known = false;
  return Effect.fnUntraced(
    function* (run?: Pick<OrchestrationV2Run, "status">) {
      if (known || request.nukoLetGo === undefined) return;
      const { messages } = yield* threads
        .getThreadRecords(request.threadId, ["messages"], { messageIds: [messageId] })
        .pipe(Effect.retry({ schedule: Schedule.exponential("100 millis"), times: 5 }));
      const becameText = messages[0]?.creationSource === "server";
      known = becameText || (run !== undefined && run.status !== "queued");
      if (becameText) yield* request.nukoLetGo();
    },
    Effect.ignore({ log: true }),
  );
};

export const nukoWakeHolder = Effect.fn("Nuko.wakeHolder")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  request: Pick<ProviderContinuationRequest, "threadId" | "providerThreadId" | "delivery">,
) {
  if (request.delivery === "message_text") return { nukoHeldBy: undefined };
  const { providerThreads } = yield* threads.getThreadRecords(request.threadId, [
    "providerThreads",
  ]);
  const holder = providerThreads.find(({ id }) => id === request.providerThreadId);
  return { nukoHeldBy: holder?.providerInstanceId };
});
