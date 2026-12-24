import type {
  ModelSelection,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  RunId,
} from "@t3tools/contracts";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

type Waiting = OrchestrationV2ConversationMessage | undefined;

export const nukoPickTime = (message: OrchestrationV2ConversationMessage) =>
  message.nukoPickedAt ?? message.createdAt;

export const nukoWorksElsewhere = (
  thread: OrchestrationV2AppThread,
  message: { readonly nukoWorkedOn?: ModelSelection | undefined } | undefined,
) =>
  message?.nukoWorkedOn?.instanceId === thread.modelSelection.instanceId
    ? undefined
    : message?.nukoWorkedOn;

export const nukoFollowsModel = (thread: OrchestrationV2AppThread, message: Waiting) =>
  message !== undefined &&
  (message.nukoWorkedOn === undefined
    ? message.nukoPickedAt === null ||
      (message.notification === undefined &&
        thread.nukoModelPickedAt !== undefined &&
        DateTime.isGreaterThan(thread.nukoModelPickedAt, nukoPickTime(message)))
    : nukoWorksElsewhere(thread, message) === undefined);

export const nukoWorkOrigin = Effect.fn("Nuko.workOrigin")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  request: Pick<ProviderContinuationRequest, "threadId" | "providerThreadId">,
  sources: ReadonlyArray<{ readonly runId: RunId }>,
) {
  const runIds = sources.map(({ runId }) => runId);
  const started = yield* threads.getThreadRecords(request.threadId, ["runs"], { runIds });
  if (started.runs[0] !== undefined) return started.runs[0].modelSelection;
  const { runs } = yield* threads.getThreadRecords(request.threadId, ["runs"], {
    runStatuses: ["running"],
    includeLatestExecutedRun: true,
  });
  return runs.find((run) => run.providerThreadId === request.providerThreadId)?.modelSelection;
});
