import {
  latestProviderTurnForAttempt,
  type ModelSelection,
  nukoIsBot,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
  type RunId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import {
  goalCommandStopsActiveRun,
  isActiveRun,
  isNativeMaintenanceCommand,
  providerTurnCapabilities,
} from "../../orchestration-v2/CommandPolicy.ts";
import { isLaunchCompletion, isUnreadSteer } from "../../orchestration-v2/NotificationMailbox.ts";
import { queuedRunsInDeliveryOrder } from "../../orchestration-v2/QueuedRunOrder.ts";
import { nukoIsQuestionAnswerMessage } from "../botChat/answerMessage.ts";
import { isServerNoticeMessage } from "../botTurnNote.ts";
import { nukoRunsAsCommand } from "../messageSkills.ts";
import { nukoFollowsModel } from "../modelPick.ts";
import { nukoApprovalCountsIn, nukoHoldsCardAnswer } from "../ownerJoins.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { nukoSendNowRefusal } from "../sendChoice.ts";

export interface OwnerMsg {
  readonly id: number;
  readonly seq: number;
  readonly sender: number;
  readonly from: "Owner" | "Card" | "Other";
  readonly want: "Now" | "Own" | "Next" | "Stop";
  readonly place: "Waiting" | "Opens" | "Joins";
  readonly held: "No" | "Owner" | "Other";
  readonly fits: boolean;
  readonly stuck: "No" | "Limit" | "Blocked";
  readonly clash: "No" | "OwnersTurn" | "OtherWork";
  readonly tries: number;
}

export interface OwnerState {
  readonly bot: boolean;
  readonly resumes: boolean;
  readonly closed: boolean;
  readonly turn: "Idle" | "Opening" | "Running" | "Closing" | "Stopping" | "Resuming";
  readonly run: number;
  readonly stop: "No" | "Owner" | "Other" | "Replace";
  readonly takes: "Freely" | "CutsTools" | "Nothing";
  readonly confirms: boolean;
  readonly asks: boolean;
  readonly mine: boolean;
  readonly approval: boolean;
  readonly owed: "No" | "Yes" | "Stopped";
  readonly msgs: ReadonlyArray<OwnerMsg>;
}

export type OwnerEvent =
  | { readonly kind: "Arrives"; readonly msg: OwnerMsg }
  | { readonly kind: "Runs"; readonly run: number }
  | { readonly kind: "Read" | "Declined"; readonly id: number; readonly run: number }
  | {
      readonly kind: "Ended";
      readonly run: number;
      readonly how: "Completed" | "Failed" | "Limit" | "Stopped";
      readonly more?: boolean;
    }
  | { readonly kind: "StopPressed"; readonly run: number; readonly by: "Owner" | "Other" }
  | { readonly kind: "SendNow"; readonly id: number; readonly by: "Owner" | "Other" }
  | { readonly kind: "Release"; readonly by: "Owner" | "Other" }
  | { readonly kind: "Answered"; readonly fresh: boolean }
  | { readonly kind: "Restarted" | "Resumed" | "ResumeFailed" | "Look" };

export interface OwnerAction {
  readonly kind:
    | "Start"
    | "Join"
    | "Wait"
    | "Hold"
    | "Free"
    | "StopTurn"
    | "Resume"
    | "DropResume"
    | "LookLater"
    | "GiveUp"
    | "OwnerStillWaits"
    | "Refuse";
  readonly id: number;
  readonly why: string;
}

export interface OwnerStep {
  readonly state: OwnerState;
  readonly waits: boolean;
  readonly actions: ReadonlyArray<OwnerAction>;
}

export type OwnerRows = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerTurns"
  | "providerThreads"
  | "providerSessions"
  | "runtimeRequests"
  | "turnItems"
>;

export interface OwnerKnown {
  readonly resumes: boolean;
  readonly resuming: boolean;
  readonly stuck: (messageId: string) => OwnerMsg["stuck"];
  readonly owed: OwnerState["owed"];
  readonly confirms: boolean;
  readonly declined: ReadonlySet<string>;
  readonly appliesModelLater: (model: ModelSelection) => boolean;
  readonly oneLine?: boolean;
  readonly leftOut?: ReadonlySet<string>;
  readonly waitingKeepsItsModel?: boolean;
}

export interface OwnerMoment {
  readonly ended?: RunId | undefined;
  readonly opening?: RunId | undefined;
}

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type Interrupt = Extract<OrchestrationV2TurnItem, { readonly type: "run_interrupt_request" }>;
type Message = OrchestrationV2ConversationMessage;

interface OwnTurn {
  readonly freshContext?: boolean | undefined;
  readonly outputSchema?: unknown;
  readonly nukoAutoBotReply?: true | undefined;
  readonly modelSelection?: ModelSelection | undefined;
}

const STOPPED_FOR_A_MESSAGE = new Set(["Stopped to send a new message", "Stopped to apply /goal"]);

export const ownerWant = (command: Dispatch, mayJoin = false): OwnerMsg["want"] => {
  const goal = parseGoalCommand(command);
  if (
    command.deliveryIntent === "restart" ||
    command.dispatchMode.type === "restart_active" ||
    (goal !== null && command.deliveryIntent !== undefined && goalCommandStopsActiveRun(goal, null))
  )
    return "Stop";
  if (mayJoin || nukoIsQuestionAnswerMessage(command.messageId)) return "Now";
  if (command.explicitQueue !== true && isOwnNews({ ...command, id: command.messageId }))
    return "Now";
  if (command.nukoBotTurn !== undefined && command.deliveryIntent === "auto") return "Own";
  if (command.explicitQueue === true) return "Own";
  if (command.deliveryIntent !== undefined || command.dispatchMode.type === "steer_active")
    return "Now";
  return nukoIsOwnerMessage(command) && command.dispatchMode.type !== "queue_after_active"
    ? "Now"
    : "Own";
};

const isNotice = (message: Message) =>
  message.notification !== undefined || message.delegatedCompletion !== undefined;

const ANSWER_NOT_DELIVERED = "nuko-undelivered:";

const isOwnNews = (message: Pick<Message, "id" | "creationSource" | "notification">) =>
  message.creationSource === "server" &&
  (isLaunchCompletion(message) ||
    message.notification?.source.kind === "command" ||
    message.id.startsWith(ANSWER_NOT_DELIVERED));

export const nukoIsUnread = (item: OrchestrationV2TurnItem) =>
  isUnreadSteer(item) ||
  (item.type === "notification" &&
    item.status === "pending" &&
    item.source.kind !== "delegated_task");

const isCancelledJoin = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" &&
  item.status === "cancelled" &&
  (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer");

const serverSendsAgain = (message: Message) =>
  message.delegatedCompletion !== undefined || message.idleCompaction !== undefined;

const hasAnotherSender = (message: Message) =>
  message.scheduledTaskId !== undefined || nukoIsQuestionAnswerMessage(message.id);

export const heldBy = (
  run: OrchestrationV2Run | undefined,
  isOwners: boolean,
): OwnerMsg["held"] => {
  if (run?.queueHeld !== true || run.nukoWorkspaceHeld === true) return "No";
  return (run.nukoHeldBy ?? (isOwners ? "owner" : "other")) === "owner" ? "Owner" : "Other";
};

const storedWant = (
  message: Message,
  run: OrchestrationV2Run | undefined,
  place: OwnerMsg["place"],
): OwnerMsg["want"] => {
  if (nukoIsQuestionAnswerMessage(message.id)) return "Now";
  if (isNotice(message)) return isOwnNews(message) && run?.explicitQueue !== true ? "Now" : "Own";
  if (place === "Joins") return "Now";
  if (run?.explicitQueue === true && run.nukoWaitsFor === undefined) return "Own";
  return (place === "Opens" && message.scheduledTaskId === undefined) ||
    run?.steerWhenReadyRunId !== undefined ||
    run?.nukoWaitsFor !== undefined
    ? "Now"
    : "Own";
};

const senderKey = (message: Message) =>
  message.linkedSender !== undefined
    ? `${message.linkedSender.environmentId} ${message.linkedSender.threadId}`
    : (message.senderThreadId ?? "server");

const isMine = (message: Message) =>
  nukoIsOwnerMessage(message)
    ? nukoIsQuestionAnswerMessage(message.id)
      ? "Card"
      : "Owner"
    : "Other";

export const ownerFacts = (rows: OwnerRows, known: OwnerKnown, moment: OwnerMoment = {}) => {
  const { thread, runs, providerTurns } = rows;
  const messages = new Map(rows.messages.map((message) => [message.id as string, message]));
  const active =
    moment.ended === undefined
      ? runs.findLast(isActiveRun)
      : runs.find((run) => run.id === moment.ended);
  const turns = providerTurns.filter(
    (turn) => active !== undefined && turn.runAttemptId === active.activeAttemptId,
  );
  const latestTurn = latestProviderTurnForAttempt(turns, active?.activeAttemptId);
  const interrupt = rows.turnItems.find(
    (item): item is Interrupt =>
      item.type === "run_interrupt_request" &&
      item.runId === active?.id &&
      item.status !== "cancelled",
  );
  const turn: OwnerState["turn"] =
    active === undefined
      ? known.resuming
        ? "Resuming"
        : "Idle"
      : interrupt !== undefined
        ? "Stopping"
        : moment.opening === active.id
          ? "Opening"
          : active.status === "running" && turns.some((candidate) => candidate.status === "running")
            ? "Running"
            : latestTurn !== undefined && latestTurn.status !== "pending"
              ? "Closing"
              : "Opening";
  const opener = active === undefined ? undefined : messages.get(active.userMessageId);
  const capabilities = active === undefined ? undefined : providerTurnCapabilities(rows, active);
  const stop: OwnerState["stop"] =
    interrupt === undefined
      ? "No"
      : STOPPED_FOR_A_MESSAGE.has(interrupt.message)
        ? "Replace"
        : interrupt.stoppedBy !== undefined
          ? "Other"
          : rows.messages.some(
                (message) =>
                  nukoIsOwnerMessage(message) &&
                  interrupt.startedAt !== null &&
                  DateTime.isGreaterThan(message.createdAt, interrupt.startedAt),
              )
            ? "Replace"
            : "Owner";

  const messageIds: Array<string> = [];
  const senders = new Map<string, number>();
  const senderOf = (message: Message) => {
    if (nukoIsOwnerMessage(message)) return 0;
    const key = senderKey(message);
    const number = senders.get(key) ?? senders.size + 1;
    senders.set(key, number);
    return number;
  };
  const refusalOf = (message: Message, own: OwnTurn) =>
    active === undefined
      ? undefined
      : message.scheduledTaskId !== undefined && opener?.nukoBotTurn !== undefined
        ? "other"
        : nukoSendNowRefusal(
            {
              ...rows,
              runtimeRequests: [],
              messages: rows.messages.filter((stored) => !nukoIsQuestionAnswerMessage(stored.id)),
            },
            {
              attachments: [],
              createdBy: message.createdBy,
              creationSource: message.creationSource,
              nukoAutoBotReply: own.nukoAutoBotReply,
              nukoBotGroup: message.nukoBotGroup,
              nukoAskingRuns: message.nukoAskingRuns,
            },
            active.id,
          );
  const runsOnAnotherModel = (message: Message, run: OrchestrationV2Run) => {
    const joinsOnTheTurnsModel = isNotice(message) && run.nukoHolder === undefined;
    if (active === undefined || joinsOnTheTurnsModel) return false;
    const followsTheThread =
      message.followsThreadSelection === true || nukoFollowsModel(thread, message);
    return !modelSelectionsEqual(
      followsTheThread ? thread.modelSelection : run.modelSelection,
      active.modelSelection,
    );
  };
  const isOwnersTurn = active !== undefined && nukoApprovalCountsIn(rows, active.id);
  const holdsAnswer = isOwnersTurn && nukoHoldsCardAnswer(rows, active.id);
  const describe = (
    message: Message,
    own: OwnTurn,
    rest: Pick<OwnerMsg, "want" | "place" | "held" | "tries">,
  ): Omit<OwnerMsg, "seq"> => {
    const { modelSelection } = own;
    const namesModel =
      modelSelection !== undefined &&
      message.followsThreadSelection !== true &&
      message.delegatedCompletion === undefined &&
      message.notification === undefined &&
      !nukoFollowsModel(thread, message);
    const fits =
      active === undefined ||
      !(
        nukoRunsAsCommand(thread, message) ||
        isNativeMaintenanceCommand(message) ||
        parseGoalCommand(message) !== null ||
        own.freshContext === true ||
        own.outputSchema !== undefined ||
        known.declined.has(message.id) ||
        (message.attachments.length > 0 &&
          capabilities?.activeSteeringAcceptsAttachments === false) ||
        (message.askingProviderThreadId !== undefined &&
          message.askingProviderThreadId !== active.providerThreadId) ||
        (namesModel &&
          (message.creationSource === "mobile"
            ? ![thread, active].every((inUse) =>
                modelSelectionsEqual(modelSelection, inUse.modelSelection),
              )
            : !modelSelectionsEqual(modelSelection, active.modelSelection) &&
              !known.appliesModelLater(modelSelection)))
      );
    const refusal = nukoIsOwnerMessage(message) ? undefined : refusalOf(message, own);
    const spoilsApproval =
      holdsAnswer && !nukoIsOwnerMessage(message) && !isServerNoticeMessage(message);
    messageIds.push(message.id);
    return {
      id: messageIds.length,
      sender: senderOf(message),
      from: isMine(message),
      fits,
      stuck: known.stuck(message.id),
      clash:
        spoilsApproval || refusal === "owner"
          ? "OwnersTurn"
          : refusal === "other"
            ? "OtherWork"
            : "No",
      ...rest,
    };
  };

  const position = (run: OrchestrationV2Run) => run.queuePosition ?? run.ordinal;
  const inOrder = queuedRunsInDeliveryOrder(rows);
  const byPosition =
    known.oneLine === true
      ? inOrder.toSorted((left, right) => position(left) - position(right))
      : inOrder;
  const isFromBeforeTheCore =
    known.oneLine === true && byPosition.some(({ nukoInLine }) => nukoInLine !== true);
  const isOwnersRun = ({ userMessageId }: OrchestrationV2Run) => {
    const message = messages.get(userMessageId);
    return message !== undefined && nukoIsOwnerMessage(message);
  };
  const line = isFromBeforeTheCore
    ? [...byPosition.filter(isOwnersRun), ...byPosition.filter((run) => !isOwnersRun(run))]
    : byPosition;
  const byItem = new Map(
    rows.messages.map((message) => [derive.userTurnItem({ messageId: message.id }), message]),
  );
  const opensStill =
    active !== undefined &&
    opener !== undefined &&
    (opener.runId === null || opener.runId === active.id) &&
    (turn === "Opening" || latestTurn === undefined || latestTurn.status === "pending") &&
    active.restartContinuationOfRunId === undefined &&
    active.usageLimitContinuationOfRunId === undefined &&
    !serverSendsAgain(opener) &&
    (moment.ended === undefined ||
      ((active.status === "failed" || active.status === "interrupted") &&
        !hasAnotherSender(opener) &&
        latestRootProviderFailure(active, rows.turnItems)?.class !== "validation_error"));
  const saidToBeDropped = new Set(
    rows.turnItems.flatMap(({ id, type }) => (type === "system_notice" ? [id] : [])),
  );
  const isUnreadIn = (item: OrchestrationV2TurnItem) =>
    item.runId !== null &&
    item.runId === active?.id &&
    (nukoIsUnread(item) ||
      (item.type === "user_message" &&
        isCancelledJoin(item) &&
        byItem.get(item.id)?.runId === item.runId &&
        !saidToBeDropped.has(
          derive.runSignalTurnItem({
            runId: item.runId,
            signal: `unread-steer:${item.messageId}`,
          }),
        )));
  const placed = [
    ...(opensStill ? [{ message: opener, run: active, place: "Opens" as const, item: -1 }] : []),
    ...rows.turnItems.flatMap((item) => {
      const message = isUnreadIn(item) ? byItem.get(item.id) : undefined;
      return message === undefined || message.id === opener?.id
        ? []
        : [{ message, run: active, place: "Joins" as const, item: item.ordinal }];
    }),
    ...line.flatMap((run) => {
      const message = messages.get(run.userMessageId);
      return message === undefined || known.leftOut?.has(run.id) === true
        ? []
        : [{ message, run, place: "Waiting" as const, item: 0 }];
    }),
  ];
  const byTime = placed.toSorted(
    (left, right) =>
      DateTime.toEpochMillis(left.message.createdAt) -
        DateTime.toEpochMillis(right.message.createdAt) ||
      (left.run?.ordinal ?? 0) - (right.run?.ordinal ?? 0) ||
      left.item - right.item,
  );
  const msgs = placed.map((entry): OwnerMsg => {
    const { message, run, place } = entry;
    const described = describe(message, place === "Joins" ? {} : (run ?? {}), {
      place,
      want: storedWant(message, run, place),
      held: place === "Waiting" ? heldBy(run, nukoIsOwnerMessage(message)) : "No",
      tries: place === "Joins" ? 0 : (run?.nukoTries ?? 0),
    });
    const waitsForItsModel =
      known.waitingKeepsItsModel === true &&
      place === "Waiting" &&
      run !== undefined &&
      runsOnAnotherModel(message, run);
    return {
      ...described,
      fits: described.fits && !waitsForItsModel,
      seq: byTime.indexOf(entry) + 1,
    };
  });

  const state: OwnerState = {
    bot: nukoIsBot(thread),
    resumes: known.resumes,
    closed:
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.botConfig?.standbyOf !== undefined ||
      (thread.handoff !== undefined && thread.handoff.state !== "failed"),
    turn,
    run: active?.ordinal ?? latestExecutedRun(runs)?.ordinal ?? 0,
    stop,
    takes:
      capabilities?.supportsActiveSteering !== true ||
      known.declined.size > 0 ||
      (opener !== undefined && isNativeMaintenanceCommand(opener))
        ? "Nothing"
        : capabilities.activeSteeringInterruptsTools === true
          ? "CutsTools"
          : "Freely",
    confirms: known.confirms,
    asks:
      active !== undefined &&
      Array.isArray(
        nukoSendNowRefusal(
          rows,
          { attachments: [], createdBy: "agent", creationSource: "mcp" },
          active.id,
        ),
      ),
    mine: isOwnersTurn,
    approval: holdsAnswer,
    owed: known.owed,
    msgs,
  };
  return {
    state,
    messageIds: messageIds as ReadonlyArray<string>,
    arrives: (message: Message, own: OwnTurn & Pick<OwnerMsg, "want">): OwnerEvent => ({
      kind: "Arrives",
      msg: {
        ...describe(message, own, {
          want: own.want,
          place: "Waiting",
          held: "No",
          tries: 0,
        }),
        seq: msgs.length + 1,
      },
    }),
  };
};
