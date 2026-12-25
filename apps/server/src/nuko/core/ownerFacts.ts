import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  latestProviderTurnForAttempt,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  parseGoalCommand,
} from "@t3tools/contracts/orchestrationV2";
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
import { nukoIsChiefQuestionWake, nukoIsQuestionAnswerMessage } from "../botChat/answerMessage.ts";
import { isServerNoticeMessage } from "../serverNotice.ts";
import { nukoRunsAsCommand } from "../messageSkills.ts";
import { nukoFollowsModel } from "../modelPick.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { nukoIsOwnersNextMessage, nukoIsOwnersOwnStop } from "../ownerRunsNext.ts";
import { nukoCameWithTheStart } from "../readWithTheStart.ts";
import { nukoSendNowRefusal } from "../sendChoice.ts";
import type { OwnerEvent, OwnerMsg, OwnerState } from "./owner.ts";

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
  readonly groups?: ReadonlyMap<string, number>;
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

export const ownerWant = (command: Dispatch, mayJoin = false): OwnerMsg["want"] => {
  const goal = parseGoalCommand(command);
  if (
    command.deliveryIntent === "restart" ||
    command.dispatchMode.type === "restart_active" ||
    (goal !== null && command.deliveryIntent !== undefined && goalCommandStopsActiveRun(goal, null))
  )
    return "Stop";
  if (command.nukoOwnTurnFrom !== undefined) return "Next";
  const isACard =
    nukoIsQuestionAnswerMessage(command.messageId) || nukoIsChiefQuestionWake(command.messageId);
  if (mayJoin || isACard) return "Now";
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
  if (nukoIsQuestionAnswerMessage(message.id))
    return run?.nukoOwnTurnFrom !== undefined && place !== "Joins" ? "Next" : "Now";
  if (nukoIsChiefQuestionWake(message.id)) return "Now";
  if (isNotice(message)) return isOwnNews(message) && run?.explicitQueue !== true ? "Now" : "Own";
  if (place === "Joins") return "Now";
  if (run?.explicitQueue === true && run.nukoWaitsFor === undefined) return "Own";
  return (place === "Opens" && message.scheduledTaskId === undefined) ||
    run?.steerWhenReadyRunId !== undefined ||
    run?.nukoWaitsFor !== undefined
    ? "Now"
    : "Own";
};

const continuedRunId = (run: OrchestrationV2Run) =>
  run.restartBackgroundWorkOnly === true
    ? undefined
    : (run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId);

const whoseTurnIs = (
  { runs, messages }: Pick<OwnerRows, "runs" | "messages">,
  last: OrchestrationV2Run,
) => {
  const turn = new Set([last.id]);
  const onlyGoesOn = new Set<string>();
  let first = last;
  for (;;) {
    const earlier = runs.find(({ id }) => id === continuedRunId(first));
    if (earlier === undefined || turn.has(earlier.id)) break;
    onlyGoesOn.add(first.userMessageId);
    turn.add(earlier.id);
    first = earlier;
  }
  const written = messages.filter(
    ({ id, role, runId }) =>
      role === "user" && runId !== null && turn.has(runId) && !onlyGoesOn.has(id),
  );
  const isOwners =
    written.some((message) => message.id === first.userMessageId && nukoIsOwnerMessage(message)) &&
    written.every((message) => nukoIsOwnerMessage(message) || isServerNoticeMessage(message));
  return {
    isOwners,
    holdsAnswer:
      isOwners &&
      written.some(
        (message) => nukoIsQuestionAnswerMessage(message.id) && nukoIsOwnerMessage(message),
      ),
  };
};

const writtenAt = ({
  message,
  run,
  place,
}: {
  readonly message: Pick<Message, "createdAt">;
  readonly run: Pick<OrchestrationV2Run, "nukoOwnTurnFrom"> | undefined;
  readonly place: OwnerMsg["place"];
}) =>
  run?.nukoOwnTurnFrom === undefined || place === "Joins"
    ? DateTime.toEpochMillis(message.createdAt)
    : Date.parse(run.nukoOwnTurnFrom);

const senderKey = (message: Message) =>
  message.linkedSender !== undefined
    ? `${message.linkedSender.environmentId} ${message.linkedSender.threadId}`
    : (message.senderThreadId ?? "server");

const isMine = (message: Message) =>
  nukoIsOwnerMessage(message)
    ? nukoIsQuestionAnswerMessage(message.id)
      ? "Card"
      : "Owner"
    : nukoIsChiefQuestionWake(message.id)
      ? "Chief"
      : "Other";

export const nukoNamesNoModel = (thread: OwnerRows["thread"], message: Message) =>
  message.followsThreadSelection === true ||
  message.delegatedCompletion !== undefined ||
  message.notification !== undefined ||
  nukoIsQuestionAnswerMessage(message.id) ||
  nukoFollowsModel(thread, message);

export const nukoKeepsItsPlace = (message: Message) =>
  nukoIsOwnerMessage(message) || nukoIsChiefQuestionWake(message.id);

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
  const ownerWroteSince =
    interrupt !== undefined &&
    rows.messages.some(
      (message) =>
        nukoIsOwnerMessage(message) &&
        !nukoIsQuestionAnswerMessage(message.id) &&
        interrupt.startedAt !== null &&
        DateTime.isGreaterThan(message.createdAt, interrupt.startedAt),
    );
  const stop: OwnerState["stop"] =
    interrupt === undefined
      ? "No"
      : ownerWroteSince || nukoIsOwnersNextMessage(interrupt)
        ? "Replace"
        : nukoIsOwnersOwnStop(interrupt)
          ? "Owner"
          : "Other";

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
    const joinsOnTheTurnsModel =
      nukoIsQuestionAnswerMessage(message.id) ||
      (isNotice(message) && run.nukoHolder === undefined);
    if (active === undefined || joinsOnTheTurnsModel) return false;
    const followsTheThread =
      message.followsThreadSelection === true || nukoFollowsModel(thread, message);
    return !modelSelectionsEqual(
      followsTheThread ? thread.modelSelection : run.modelSelection,
      active.modelSelection,
    );
  };
  const { isOwners: isOwnersTurn, holdsAnswer } =
    active === undefined ? { isOwners: false, holdsAnswer: false } : whoseTurnIs(rows, active);
  const describe = (
    message: Message,
    own: OwnTurn,
    rest: Pick<OwnerMsg, "want" | "place" | "held" | "tries">,
  ): Omit<OwnerMsg, "seq"> => {
    const { modelSelection } = own;
    const namesModel = modelSelection !== undefined && !nukoNamesNoModel(thread, message);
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
    const joinsAnyTurn = nukoIsOwnerMessage(message) || isServerNoticeMessage(message);
    const refusal = joinsAnyTurn ? undefined : refusalOf(message, own);
    messageIds.push(message.id);
    return {
      id: messageIds.length,
      sender: senderOf(message),
      from: isMine(message),
      fits,
      stuck: known.stuck(message.id),
      clash:
        (holdsAnswer && !joinsAnyTurn) || refusal === "owner"
          ? "OwnersTurn"
          : refusal === "other"
            ? "OtherWork"
            : "No",
      group: rest.tries === 0 ? (known.groups?.get(message.id) ?? 0) : 0,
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
    ? [...inOrder.filter(isOwnersRun), ...inOrder.filter((run) => !isOwnersRun(run))]
    : byPosition;
  const byItem = new Map(
    rows.messages.map((message) => [derive.userTurnItem({ messageId: message.id }), message]),
  );
  const promptIsUntaken =
    turn === "Opening" || latestTurn === undefined || latestTurn.status === "pending";
  const opensStill =
    active !== undefined &&
    active.status !== "queued" &&
    opener !== undefined &&
    (opener.runId === null || opener.runId === active.id) &&
    promptIsUntaken &&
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
    ((nukoIsUnread(item) &&
      (!nukoCameWithTheStart(item) || promptIsUntaken || latestTurn?.promptDropped === true)) ||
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
      return message === undefined || (opensStill && message.id === opener.id)
        ? []
        : [
            {
              message,
              run: active,
              place:
                nukoCameWithTheStart(item) || message.id === opener?.id
                  ? ("Opens" as const)
                  : ("Joins" as const),
              item: item.ordinal,
            },
          ];
    }),
    ...line.flatMap((run) => {
      const message = messages.get(run.userMessageId);
      return message === undefined || known.leftOut?.has(run.id) === true
        ? []
        : [{ message, run, place: "Waiting" as const, item: 0 }];
    }),
  ];
  const inTheChat = new Map(rows.turnItems.map(({ id, ordinal }) => [id, ordinal]));
  const byTheChat = (...pair: readonly [(typeof placed)[number], (typeof placed)[number]]) => {
    const [left, right] = pair.map(({ message }) =>
      inTheChat.get(derive.userTurnItem({ messageId: message.id })),
    );
    return left === undefined || right === undefined ? 0 : left - right;
  };
  const byTime = placed.toSorted(
    (left, right) =>
      writtenAt(left) - writtenAt(right) ||
      byTheChat(left, right) ||
      (left.run?.ordinal ?? 0) - (right.run?.ordinal ?? 0) ||
      left.item - right.item,
  );
  const msgs = placed.map((entry): OwnerMsg => {
    const { message, run, place, item } = entry;
    const described = describe(message, place === "Joins" ? {} : (run ?? {}), {
      place,
      want: storedWant(message, run, place),
      held: place === "Waiting" ? heldBy(run, nukoIsOwnerMessage(message)) : "No",
      tries: place === "Joins" || item > 0 ? 0 : (run?.nukoTries ?? 0),
    });
    const waitsForItsModel =
      known.waitingKeepsItsModel === true &&
      place === "Waiting" &&
      run !== undefined &&
      runsOnAnotherModel(message, run);
    return {
      ...described,
      fits: described.fits && !waitsForItsModel,
      seq: 2 * byTime.indexOf(entry) + 1,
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
    arrives: (
      message: Message,
      own: OwnTurn & Pick<OwnerMsg, "want"> & { readonly nukoOwnTurnFrom?: string | undefined },
    ): OwnerEvent => ({
      kind: "Arrives",
      msg: {
        ...describe(message, own, {
          want: own.want,
          place: "Waiting",
          held: "No",
          tries: 0,
        }),
        seq:
          2 *
          byTime.filter(
            (stored) => writtenAt(stored) <= writtenAt({ message, run: own, place: "Waiting" }),
          ).length,
      },
    }),
  };
};
