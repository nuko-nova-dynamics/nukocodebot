import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";

import { queuedRunsInDeliveryOrder } from "../orchestration-v2/QueuedRunOrder.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

export const NUKO_FORCE_STOP_REASON = "Force stopped by user";
export const NUKO_AGENT_FORCE_STOP_REASON = "Force stopped by an agent";

export const nukoRunsNextHoweverTheTurnEnds = (
  thread: Parameters<typeof nukoIsBot>[0],
  message: Parameters<typeof nukoIsOwnerMessage>[0],
) => nukoIsBot(thread) && nukoIsOwnerMessage(message);

type Stop = Pick<
  Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_request" }>,
  "stoppedBy" | "message"
>;

export const nukoIsOwnersOwnStop = ({ stoppedBy, message }: Stop) =>
  stoppedBy === undefined &&
  (message === RUN_STOPPED_BY_USER_REASON || message === NUKO_FORCE_STOP_REASON);

export const nukoOwnerStopped = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
  turnItems.some(
    (item) =>
      (item.type === "run_interrupt_request" &&
        item.status !== "cancelled" &&
        nukoIsOwnersOwnStop(item)) ||
      (item.type === "run_interrupt_result" && item.message === NUKO_FORCE_STOP_REASON),
  );

export const nukoIsOwnersNextMessage = (stop: Stop) =>
  stop.stoppedBy === undefined &&
  stop.message !== NUKO_AGENT_FORCE_STOP_REASON &&
  !nukoIsOwnersOwnStop(stop);

type Queue = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">;

export const nukoOwnersNextRun = (queue: Queue) => {
  const owners = new Set(
    queue.messages
      .filter((message) => nukoRunsNextHoweverTheTurnEnds(queue.thread, message))
      .map(({ id }) => id),
  );
  return queuedRunsInDeliveryOrder(queue).find(
    (run) => run.queueHeld !== true && owners.has(run.userMessageId),
  );
};

export const nukoUsageLimitResetMs = (
  { runs, turnItems }: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  providerInstanceId: string,
) => {
  const latest = latestExecutedRun(
    runs.filter((run) => run.providerInstanceId === providerInstanceId),
  );
  const failure =
    latest?.status === "failed" ? latestRootProviderFailure(latest, turnItems) : undefined;
  const resetMs =
    failure?.class === "usage_limit" && failure.resetAt != null
      ? Date.parse(failure.resetAt)
      : Number.NaN;
  return Number.isFinite(resetMs) ? resetMs : undefined;
};

export const nukoCutTurnResumesFirst = ({
  thread,
  runs,
}: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">) =>
  thread.limitRecovery?.autoResume === true &&
  thread.limitRecovery.runId === latestExecutedRun(runs)?.id &&
  thread.settledOverride !== "settled";
