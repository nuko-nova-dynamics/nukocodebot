import {
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";

import { isActiveRun, isNativeMaintenanceCommand } from "../orchestration-v2/CommandPolicy.ts";
import { nukoIsQuestionAnswerMessage } from "./botChat/answerMessage.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";
import { isServerNoticeMessage } from "./serverNotice.ts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type Projection = Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "providerTurns">;
type Thread = Pick<OrchestrationV2ThreadProjection, "thread">;

export const nukoPhoneSendIsAuto = (command: Dispatch): Dispatch =>
  command.creationSource === "mobile" &&
  nukoIsOwnerMessage(command) &&
  command.dispatchMode.type === "start_immediately" &&
  command.deliveryIntent === undefined &&
  command.manualContinuationOfRunId === undefined &&
  command.freshContext !== true &&
  parseGoalCommand(command) === null
    ? { ...command, deliveryIntent: "auto" }
    : command;

export const nukoOwnerSends = (command: Dispatch) =>
  nukoIsOwnerMessage(command) &&
  command.idleCompaction === undefined &&
  (command.dispatchMode.type !== "queue_after_active" ||
    command.deliveryIntent !== undefined ||
    command.steerFollowUpOfRunId !== undefined ||
    nukoIsQuestionAnswerMessage(command.messageId));

export const nukoOwnerPosition = (
  { runs, messages }: Pick<Projection, "runs" | "messages">,
  command: Dispatch,
) => {
  if (!nukoOwnerSends(command)) return undefined;
  const others = new Set(
    messages
      .filter((message) => !message.notification && !message.delegatedCompletion)
      .filter((message) => !nukoIsOwnerMessage(message))
      .map((message) => message.id),
  );
  const positions = runs
    .filter((run) => run.status === "queued" && others.has(run.userMessageId))
    .map((run) => run.queuePosition ?? run.ordinal);
  return positions.length === 0 ? undefined : Math.min(...positions);
};

export const nukoApprovalCountsIn = (
  { runs, messages }: Pick<Projection, "runs" | "messages">,
  runId: string,
) => {
  const written = messages.filter((message) => message.runId === runId && message.role === "user");
  const opener = runs.find((run) => run.id === runId)?.userMessageId;
  return (
    written.some((message) => message.id === opener && nukoIsOwnerMessage(message)) &&
    written.every((message) => nukoIsOwnerMessage(message) || isServerNoticeMessage(message))
  );
};

export const nukoHoldsCardAnswer = (
  projection: Pick<Projection, "runs" | "messages">,
  runId: string,
) => {
  const run = projection.runs.find(({ id }) => id === runId);
  const isContinuation =
    (run?.restartContinuationOfRunId ??
      run?.usageLimitContinuationOfRunId ??
      run?.manualContinuationOfRunId) !== undefined;
  const written = projection.messages.filter(
    (message) => message.runId === runId && message.role === "user",
  );
  return (
    written.some(
      (message) => nukoIsQuestionAnswerMessage(message.id) && nukoIsOwnerMessage(message),
    ) &&
    (nukoApprovalCountsIn(projection, runId) ||
      (isContinuation &&
        written.every(
          (message) =>
            message.id === run?.userMessageId ||
            nukoIsOwnerMessage(message) ||
            isServerNoticeMessage(message),
        )))
  );
};

export const nukoOwnersWaiting = <
  Run extends Pick<
    Projection["runs"][number],
    "status" | "queueHeld" | "explicitQueue" | "nukoWaitsFor" | "userMessageId"
  >,
>(
  runs: ReadonlyArray<Run>,
  messages: ReadonlyMap<string, Parameters<typeof nukoIsOwnerMessage>[0]>,
) =>
  runs.filter((run) => {
    const message = messages.get(run.userMessageId);
    return (
      run.status === "queued" &&
      run.queueHeld !== true &&
      run.explicitQueue !== true &&
      run.nukoWaitsFor !== undefined &&
      message !== undefined &&
      nukoIsOwnerMessage(message)
    );
  });

export const nukoOwnerMode = (
  projection: Projection & Thread,
  message: Pick<Dispatch, "deliveryIntent" | "text" | "attachments" | "modelSelection"> &
    Parameters<typeof nukoIsOwnerMessage>[0],
  mode: Dispatch["dispatchMode"],
): Dispatch["dispatchMode"] => {
  const active = projection.runs.findLast(isActiveRun);
  if (message.deliveryIntent !== "auto" || active === undefined) return mode;
  if (!nukoIsOwnerMessage(message))
    return nukoHoldsCardAnswer(projection, active.id) ? { type: "queue_after_active" } : mode;
  const mayBeOlderThanTheTurn = message.creationSource === "mobile";
  const { modelSelection } = message;
  if (
    mayBeOlderThanTheTurn &&
    modelSelection !== undefined &&
    ![projection.thread, active].every((inUse) =>
      modelSelectionsEqual(modelSelection, inUse.modelSelection),
    )
  )
    return { type: "queue_after_active" };
  const opener = projection.messages.find(({ id }) => id === active.userMessageId);
  const isStarting =
    active.status !== "waiting" &&
    !projection.providerTurns.some(
      (turn) => turn.runAttemptId === active.activeAttemptId && turn.status !== "pending",
    );
  return mode.type === "queue_after_active" &&
    isStarting &&
    !isNativeMaintenanceCommand(message) &&
    parseGoalCommand(message) === null &&
    (opener === undefined || !isNativeMaintenanceCommand(opener))
    ? { type: "steer_active", targetRunId: active.id }
    : mode;
};
