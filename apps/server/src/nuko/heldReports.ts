import type {
  ModelSelection,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { formatOwnerTime } from "./dayReview/time.ts";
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

export const nukoReportHoldsNotice = (resetAt: string) => ({
  title: "Your message is waiting",
  message: `Background work of the earlier account has finished, but that account is at its usage limit until ${formatOwnerTime(resetAt)}. Its report runs then, and your message right after it.`,
});

const isOwners = (message: OrchestrationV2ConversationMessage | undefined) =>
  message?.createdBy === "user" && message.scheduledTaskId === undefined;

export const nukoNextRun = (
  ready: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  limited: (run: OrchestrationV2Run) => boolean,
) => {
  const next = ready[0];
  if (next?.nukoHolder === undefined) return next;
  return (
    ready.find((run) => isOwners(messages.find(({ id }) => id === run.userMessageId))) ??
    ready.find((run) => run.nukoHolder === undefined || !limited(run))
  );
};

export const nukoLimitedUntil = (
  { runs, turnItems }: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  { instanceId }: ModelSelection,
  now: DateTime.Utc,
) => {
  const run = usageLimitBlockedRun(
    runs.filter(({ providerInstanceId }) => providerInstanceId === instanceId),
    turnItems,
    null,
  );
  const resetAt = latestRootProviderFailure(run, turnItems)?.resetAt;
  return run !== null && resetAt != null && Date.parse(resetAt) > DateTime.toEpochMillis(now)
    ? { run, resetAt }
    : undefined;
};

export const nukoLastReadOrdinal = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  { id, lastRunOrdinal }: Pick<OrchestrationV2ProviderThread, "id" | "lastRunOrdinal">,
) => {
  const own = runs.filter(({ providerThreadId }) => providerThreadId === id);
  const last = own.find(({ ordinal }) => ordinal === lastRunOrdinal);
  return last?.nukoHolder === undefined
    ? lastRunOrdinal
    : (own.findLast((run) => run.nukoHolder === undefined && run.startedAt !== null)?.ordinal ?? 0);
};

export const nukoWhoSpokeLast = (
  { runs, providerThreads }: Pick<OrchestrationV2ThreadProjection, "runs" | "providerThreads">,
  active: OrchestrationV2ProviderThread | undefined,
  { instanceId }: ModelSelection,
) => {
  const started = runs.filter(({ startedAt }) => startedAt !== null);
  if (active?.providerInstanceId !== instanceId || started.at(-1)?.nukoHolder === undefined)
    return active;
  const spoke = started.findLast(({ nukoHolder }) => nukoHolder === undefined);
  return providerThreads.find(({ id }) => id === spoke?.providerThreadId) ?? active;
};
