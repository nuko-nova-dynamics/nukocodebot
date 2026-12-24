import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

type Holder = NonNullable<OrchestrationV2Run["nukoHolder"]>;

export const nukoHolderOf = Effect.fn("Nuko.holderOf")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  request: Pick<ProviderContinuationRequest, "threadId" | "providerThreadId" | "delivery">,
) {
  if (request.delivery === "message_text") return {};
  const { runs } = yield* threads.getThreadRecords(request.threadId, ["runs"]);
  const last = runs.findLast(
    (run) => run.providerThreadId === request.providerThreadId && run.startedAt !== null,
  );
  return last === undefined
    ? {}
    : {
        nukoHolder: {
          providerThreadId: request.providerThreadId,
          modelSelection: last.modelSelection,
        },
      };
});

export const nukoHeldElsewhere = (
  thread: Pick<OrchestrationV2AppThread, "modelSelection">,
  holder: Holder | undefined,
) => (holder?.modelSelection.instanceId === thread.modelSelection.instanceId ? undefined : holder);

const isOwners = (message: OrchestrationV2ConversationMessage | undefined) =>
  message?.createdBy === "user" && message.scheduledTaskId === undefined;

export const nukoNextRun = (
  ready: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => {
  const next = ready[0];
  if (next?.nukoHolder === undefined) return next;
  return ready.find((run) => isOwners(messages.find(({ id }) => id === run.userMessageId))) ?? next;
};
