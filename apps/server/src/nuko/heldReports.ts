import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { latestExecutedRun, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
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

export const nukoOtherAgentNote = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
  commandMessageIds: ReadonlySet<string>,
) => {
  if (run.nukoHolder !== undefined) return "";
  const own = runs.filter(({ providerThreadId }) => providerThreadId === run.providerThreadId);
  const reports = own.filter(({ nukoHolder, startedAt }) => nukoHolder && startedAt !== null);
  const lastRead = latestExecutedRun(
    own.filter(
      ({ status, nukoHolder, userMessageId, manualContinuationOfRunId }) =>
        status === "completed" &&
        nukoHolder === undefined &&
        manualContinuationOfRunId === undefined &&
        !commandMessageIds.has(userMessageId),
    ),
  );
  const missed = runs.some(
    (other) =>
      other.startedAt !== null &&
      other.providerInstanceId !== run.providerInstanceId &&
      (lastRead === null || runRanAfter(other, lastRead)) &&
      reports.some((report) => runRanAfter(report, other)),
  );
  return missed
    ? "Note: another agent worked in this thread since your last message. Read the thread with t3_thread_read before you continue."
    : "";
};
