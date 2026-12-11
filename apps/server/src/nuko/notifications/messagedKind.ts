import {
  isBotChatMessage,
  isBotLinkedWorkerMessage,
  isBotPeerMessage,
  type MessageId,
  nukoBotMessagePlainText,
  nukoBotMessagePreview,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { sentMessageFromToolItem, sentUrgentFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsJulioMessage } from "../julioMessage.ts";
import { holdsSecretValue, quotesHoldSecretValue } from "../memory/secrets.ts";

/** How much of a message's start is checked for a secret before its preview is kept. */
const PREVIEW_SECRET_SCAN_CHARS = 600;

/** Starts the id of the message that wakes the chief about a failed night. */
export const NUKO_MAINTENANCE_MESSAGE_PREFIX = "nuko-maintenance:";

/** Starts the id of a wake whose turn's message only goes on Julio's list, such as a heartbeat's. */
export const NUKO_LIST_ONLY_MESSAGE_PREFIX = "nuko-list-only:";

const DREAM_WAKE_PREFIX = `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:dream:`;

/**
 * Marks how a Bot's message notifies: a failed-night report, list only, urgent, or a reply to Julio.
 * It rides on the same command as `messagedAt`, so no client sees one without the other.
 */
export const nukoMessagedKind = (
  startedBy: OrchestrationV2ConversationMessage | undefined,
  messagePreview: string | null = null,
  urgent = false,
  /** Julio's own message joined the run after something else started it. */
  julioJoined = false,
) => {
  const isDreamWake = startedBy?.id.startsWith(DREAM_WAKE_PREFIX) === true;
  return {
    nukoBotChain: {
      messagedKind:
        startedBy?.id.startsWith(NUKO_MAINTENANCE_MESSAGE_PREFIX) === true
          ? ("failedNight" as const)
          : null,
      messagedListOnly:
        startedBy?.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX) === true ? (true as const) : null,
      messagedPriority:
        urgent && !isDreamWake
          ? ("urgent" as const)
          : julioJoined || (startedBy !== undefined && nukoIsJulioMessage(startedBy))
            ? ("reply" as const)
            : null,
      messagePreview,
    },
  };
};

interface ShownText {
  readonly id?: string | undefined;
  readonly text: string;
  readonly at: number;
  readonly startedAt?: number | undefined;
}

/**
 * What the chat showed Julio last from one run, the same way the Bot's chat picks its rows: what
 * it sent with `send_to_user`, and its final reply only when Julio's or another agent's message
 * started the turn. A routine's or a wake's reply stays private, so it never becomes the preview.
 */
export function nukoShownText(input: {
  readonly chatTurn: boolean;
  /** The run's assistant messages, oldest first. */
  readonly replies: ReadonlyArray<ShownText>;
  readonly sent: ReadonlyArray<ShownText>;
}): string | undefined {
  const reply = input.chatTurn
    ? input.replies.findLast((message) => message.text.trim() !== "")
    : undefined;
  const sent = input.sent.reduce<ShownText | undefined>(
    (latest, next) => (latest === undefined || next.at >= latest.at ? next : latest),
    undefined,
  );
  if (reply === undefined) return sent?.text;
  if (sent === undefined) return reply.text;
  return sent.at > reply.at ? sent.text : reply.text;
}

type RunUserOwnershipInput = Pick<
  OrchestrationV2ConversationMessage,
  | "id"
  | "createdBy"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
  | "nukoBotGroup"
  | "createdAt"
>;

type RunAssistantReplyInput = Pick<OrchestrationV2ConversationMessage, "id" | "text" | "createdAt">;

export type NukoRunReplyOwner = "human" | "peer" | "other";

const sortTurnItemsByOrdinal = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> =>
  items.every((item) => typeof item.ordinal === "number")
    ? [...items].sort((left, right) => left.ordinal - right.ordinal)
    : items;

const ownerOfUser = (
  message: Pick<
    RunUserOwnershipInput,
    "id" | "createdBy" | "scheduledTaskId" | "senderThreadId" | "linkedSender" | "nukoBotGroup"
  >,
): NukoRunReplyOwner =>
  isBotPeerMessage(message) ? "peer" : isBotChatMessage(message) ? "human" : "other";

const isEligibleAssistantTurnItem = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
): boolean =>
  item.status === "completed" &&
  item.streaming !== true &&
  (item.phase === undefined || item.phase === "final_answer") &&
  item.delivery !== "async";

const isPeerNotificationItem = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>,
): boolean => {
  const id = String(item.id);
  return (
    id.startsWith("turn-item:message:nuko-bot-reply:") ||
    id.startsWith("turn-item:message:nuko-bot-reply%3A")
  );
};

const isSyncQuestionAnswerItem = (
  item: OrchestrationV2TurnItem,
): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }> =>
  item.type === "user_input_request" &&
  item.questionAnswer !== undefined &&
  item.responseMode !== "message";

/**
 * Resolves the active reply owner (`human`, `peer`, or `other`) for one run by walking its turn
 * items in ordinal order, stopping before `targetMessageId` when given. Returns `undefined` when
 * the items contain no ownership signal and no `initialOwner` was provided.
 */
function nukoRunReplyOwnerStateFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly targetMessageId?: string | undefined;
    readonly stopBeforeItemId?: string | undefined;
    readonly initialOwner?: NukoRunReplyOwner | undefined;
    readonly initialHumanUnanswered?: boolean | undefined;
    readonly preserveUnansweredHuman?: boolean | undefined;
  },
): {
  readonly owner: NukoRunReplyOwner | undefined;
  readonly humanUnanswered: boolean;
} {
  let owner: NukoRunReplyOwner | undefined = options?.initialOwner;
  const preserveUnansweredHuman = options?.preserveUnansweredHuman === true;
  let humanUnanswered =
    preserveUnansweredHuman && (options?.initialHumanUnanswered ?? owner === "human");
  for (const item of sortTurnItemsByOrdinal(turnItems)) {
    if (
      (options?.stopBeforeItemId !== undefined && item.id === options.stopBeforeItemId) ||
      (options?.targetMessageId !== undefined &&
        item.type === "assistant_message" &&
        item.messageId === options.targetMessageId)
    ) {
      break;
    }
    if (item.type === "user_message") {
      if (item.status !== "completed") continue;
      const user = {
        id: item.messageId,
        createdBy: item.createdBy ?? "user",
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        nukoBotGroup: item.nukoBotGroup,
      };
      const next = ownerOfUser(user);
      if (next === "human") {
        owner = "human";
        if (preserveUnansweredHuman) humanUnanswered = true;
      } else if (next === "peer") {
        if (!(
          preserveUnansweredHuman &&
          owner === "human" &&
          humanUnanswered &&
          isBotLinkedWorkerMessage(user)
        )) {
          owner = "peer";
          humanUnanswered = false;
        }
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (isSyncQuestionAnswerItem(item)) {
      owner = "human";
      if (preserveUnansweredHuman) humanUnanswered = true;
    } else if (preserveUnansweredHuman && isCompletedSendToUserItem(item)) {
      if (owner === "human") humanUnanswered = false;
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      if (isPeerNotificationItem(item)) {
        owner = "peer";
        humanUnanswered = false;
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (
      preserveUnansweredHuman &&
      item.type === "assistant_message" &&
      owner === "human" &&
      isEligibleAssistantTurnItem(item) &&
      (item.textOmitted === true || item.text.trim() !== "")
    ) {
      humanUnanswered = false;
    }
  }
  return { owner, humanUnanswered };
}

export function nukoRunReplyOwnerFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly targetMessageId?: string | undefined;
    readonly stopBeforeItemId?: string | undefined;
    readonly initialOwner?: NukoRunReplyOwner | undefined;
    readonly initialHumanUnanswered?: boolean | undefined;
    readonly preserveUnansweredHuman?: boolean | undefined;
  },
): NukoRunReplyOwner | undefined {
  return nukoRunReplyOwnerStateFromTurnItems(turnItems, options).owner;
}

const isCompletedSendToUserItem = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "dynamic_tool" &&
  item.status === "completed" &&
  sentMessageFromToolItem({ toolName: item.toolName, output: item.output }) !== undefined;

/**
 * Non-empty, completed, non-commentary assistant replies in one run that answered a human chat
 * message (rather than a peer Bot, group chat, or private wake), ordered by `turnItem.ordinal` to
 * match the clients' main chat without wall-clock skew.
 */
export function nukoRunHumanRepliesFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly initialOwner?: NukoRunReplyOwner | undefined;
    readonly initialHumanUnanswered?: boolean | undefined;
    readonly messageTextById?: ReadonlyMap<string, string> | undefined;
  },
): ReadonlyArray<ShownText> {
  let owner: NukoRunReplyOwner | undefined = options?.initialOwner;
  let humanUnanswered = options?.initialHumanUnanswered ?? owner === "human";
  const shown: ShownText[] = [];
  for (const item of sortTurnItemsByOrdinal(turnItems)) {
    if (item.type === "user_message") {
      if (item.status !== "completed") continue;
      const user = {
        id: item.messageId,
        createdBy: item.createdBy ?? "user",
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        nukoBotGroup: item.nukoBotGroup,
      };
      const next = ownerOfUser(user);
      if (next === "human") {
        owner = "human";
        humanUnanswered = true;
      } else if (next === "peer") {
        if (!(owner === "human" && humanUnanswered && isBotLinkedWorkerMessage(user))) {
          owner = "peer";
          humanUnanswered = false;
        }
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (isSyncQuestionAnswerItem(item)) {
      owner = "human";
      humanUnanswered = true;
    } else if (isCompletedSendToUserItem(item)) {
      if (owner === "human") humanUnanswered = false;
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      if (isPeerNotificationItem(item)) {
        owner = "peer";
        humanUnanswered = false;
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (item.type === "assistant_message") {
      if (owner !== "human" || !isEligibleAssistantTurnItem(item)) continue;
      const text =
        item.textOmitted === true
          ? (options?.messageTextById?.get(item.messageId) ?? item.text)
          : item.text;
      if (text.trim() !== "") {
        shown.push({
          id: item.messageId,
          text,
          at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
        });
        humanUnanswered = false;
      }
    }
  }
  return shown;
}

/**
 * Peer-lane lines from one run (incoming peer/group messages and peer-owned assistant replies),
 * used at startup to detect and repair a pre-fix `chatLine` that had leaked from the peer lane.
 */
export function nukoRunPeerTextsFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly messageTextById?: ReadonlyMap<string, string> | undefined;
  },
): ReadonlyArray<ShownText> {
  let owner: NukoRunReplyOwner | undefined;
  let humanUnanswered = false;
  const lines: ShownText[] = [];
  for (const item of sortTurnItemsByOrdinal(turnItems)) {
    if (item.type === "user_message") {
      if (item.status !== "completed") continue;
      const user = {
        id: item.messageId,
        createdBy: item.createdBy ?? "user",
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        nukoBotGroup: item.nukoBotGroup,
      };
      const next = ownerOfUser(user);
      if (next === "peer") {
        const text =
          item.textOmitted === true
            ? (options?.messageTextById?.get(item.messageId) ?? item.text)
            : item.text;
        if (text.trim() !== "") {
          lines.push({
            id: item.messageId,
            text,
            at: DateTime.toEpochMillis(item.startedAt ?? item.updatedAt),
          });
        }
      }
      if (next === "human") {
        owner = "human";
        humanUnanswered = true;
      } else if (next === "peer") {
        if (!(owner === "human" && humanUnanswered && isBotLinkedWorkerMessage(user))) {
          owner = "peer";
          humanUnanswered = false;
        }
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (isSyncQuestionAnswerItem(item)) {
      owner = "human";
      humanUnanswered = true;
    } else if (isCompletedSendToUserItem(item)) {
      if (owner === "human") humanUnanswered = false;
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      if (isPeerNotificationItem(item)) {
        owner = "peer";
        humanUnanswered = false;
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (item.type === "assistant_message") {
      const text =
        item.textOmitted === true
          ? (options?.messageTextById?.get(item.messageId) ?? item.text)
          : item.text;
      if (owner === "human" && isEligibleAssistantTurnItem(item) && text.trim() !== "") {
        humanUnanswered = false;
      } else if (owner === "peer" && text.trim() !== "") {
        lines.push({
          id: item.messageId,
          text,
          at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
          ...(item.startedAt === null ? {} : { startedAt: DateTime.toEpochMillis(item.startedAt) }),
        });
      }
    }
  }
  return lines;
}

/**
 * Non-empty assistant replies in one run that answered a human chat message (rather than a peer
 * Bot or private wake), following the same chronological owner rule as the clients' main chat.
 */
export function nukoRunHumanReplies(
  startedBy: RunUserOwnershipInput | undefined,
  userMessages: ReadonlyArray<RunUserOwnershipInput>,
  assistantMessages: ReadonlyArray<RunAssistantReplyInput>,
  options?: {
    readonly initialOwner?: NukoRunReplyOwner | undefined;
    readonly initialHumanUnanswered?: boolean | undefined;
  },
): ReadonlyArray<ShownText> {
  const users = [...userMessages].sort(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
  );
  const assistants = [...assistantMessages].sort(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
  );
  let owner: NukoRunReplyOwner =
    options?.initialOwner ?? (startedBy === undefined ? "other" : ownerOfUser(startedBy));
  let humanUnanswered = options?.initialHumanUnanswered ?? owner === "human";
  let userIndex = 0;
  const shown: ShownText[] = [];
  for (const reply of assistants) {
    const replyAt = DateTime.toEpochMillis(reply.createdAt);
    while (userIndex < users.length) {
      const user = users[userIndex]!;
      if (DateTime.toEpochMillis(user.createdAt) > replyAt) break;
      const next = ownerOfUser(user);
      if (next === "human") {
        owner = "human";
        humanUnanswered = true;
      } else if (next === "peer") {
        if (!(owner === "human" && humanUnanswered && isBotLinkedWorkerMessage(user))) {
          owner = "peer";
          humanUnanswered = false;
        }
      }
      userIndex += 1;
    }
    if (owner === "human" && reply.text.trim() !== "") {
      shown.push({ id: reply.id, text: reply.text, at: replyAt });
      humanUnanswered = false;
    }
  }
  return shown;
}

const BACKGROUND_LAUNCH_TURN_ITEM_TYPES = [
  "user_message",
  "user_input_request",
  "notification",
  "subagent",
  "command_execution",
  "dynamic_tool",
] as const;

function resolveBackgroundAncestorOwner(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options: {
    readonly initialOwner: NukoRunReplyOwner | undefined;
    readonly stopBeforeItemId?: string | undefined;
    readonly fallbackMessages?: ReadonlyArray<RunUserOwnershipInput> | undefined;
  },
): NukoRunReplyOwner | undefined {
  if (
    options.stopBeforeItemId !== undefined &&
    turnItems.some((item) => item.id === options.stopBeforeItemId)
  ) {
    return nukoRunReplyOwnerFromTurnItems(turnItems, {
      initialOwner: options.initialOwner,
      stopBeforeItemId: options.stopBeforeItemId,
    });
  }
  // Without the launch turn item we cannot tell whether a steer arrived before or after the task
  // launched; only preserve "human" when the run started human-owned and never switched away.
  if (options.initialOwner !== undefined && options.initialOwner !== "human") {
    return options.initialOwner;
  }
  let owner: NukoRunReplyOwner | undefined = options.initialOwner;
  let sawOwnershipItem = false;
  for (const item of sortTurnItemsByOrdinal(turnItems)) {
    if (item.type === "user_message") {
      if (item.status !== "completed") continue;
      sawOwnershipItem = true;
      const next = ownerOfUser({
        id: item.messageId,
        createdBy: item.createdBy ?? "user",
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        nukoBotGroup: item.nukoBotGroup,
      });
      if (owner === undefined) {
        owner = next;
        if (owner !== "human") return owner;
      } else if (next === "peer" || item.scheduledTaskId !== undefined) {
        return next;
      }
    } else if (isSyncQuestionAnswerItem(item)) {
      sawOwnershipItem = true;
      if (owner === undefined) owner = "human";
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      sawOwnershipItem = true;
      if (isPeerNotificationItem(item)) return "peer";
      if (owner === undefined) return "other";
    }
  }
  if (!sawOwnershipItem && options.fallbackMessages !== undefined) {
    for (const message of [...options.fallbackMessages].sort(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    )) {
      const next = ownerOfUser(message);
      if (owner === undefined) {
        owner = next;
        if (owner !== "human") return owner;
      } else if (next === "peer" || message.scheduledTaskId !== undefined) {
        return next;
      }
    }
  }
  return owner;
}

type ContinuationRecordsReader<E> = {
  readonly getThreadRecords: <const K extends readonly ("messages" | "runs" | "turnItems")[]>(
    threadId: ThreadId,
    fields: K,
    filter?: Parameters<ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"]>[2],
  ) => Effect.Effect<
    Pick<
      {
        readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
        readonly runs: ReadonlyArray<OrchestrationV2Run>;
        readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
      },
      K[number]
    >,
    E
  >;
};

/**
 * Resolves the effective starter message and inherited reply owner for a run that continues an
 * earlier run (after a server restart, usage limit, manual/backup retry, or background task wake).
 * A continuation's own system prompt ("Continue where you left off...") does not belong to Julio
 * directly, so its reply attribution and notification metadata inherit from the run it continues.
 */
export const nukoResolveRunContinuationContext = Effect.fnUntraced(function* <E>(
  projectionStore: ContinuationRecordsReader<E>,
  threadId: ThreadId,
  runId: RunId,
  startedBy?: OrchestrationV2ConversationMessage | undefined,
) {
  const chain = yield* loadRunContinuationChain(projectionStore, threadId, runId, {
    includeBackground: true,
  });
  if (chain.length <= 1) {
    return {
      chain,
      effectiveStartedBy: startedBy,
      inheritedOwner: undefined as NukoRunReplyOwner | undefined,
      inheritedHumanUnanswered: undefined as boolean | undefined,
    };
  }
  const ancestors = chain.slice(1).reverse();
  const root = ancestors[0];
  const rootStartedBy =
    root === undefined
      ? undefined
      : (
          (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
            messageIds: [root.userMessageId],
          })).messages ?? []
        ).find((m) => m.id === root.userMessageId);
  let inheritedOwner: NukoRunReplyOwner | undefined =
    rootStartedBy === undefined ? undefined : ownerOfUser(rootStartedBy);
  let inheritedHumanUnanswered = inheritedOwner === "human";
  let crossedBackground = false;
  let lastHumanMessageId: MessageId | undefined =
    rootStartedBy !== undefined && isBotChatMessage(rootStartedBy) ? rootStartedBy.id : undefined;
  let lastHumanWasCard = false;
  const trackHumanInputs = (
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    stopBeforeItemId?: string | undefined,
  ) => {
    for (const item of sortTurnItemsByOrdinal(items)) {
      if (stopBeforeItemId !== undefined && item.id === stopBeforeItemId) break;
      if (item.type === "user_message") {
        if (item.status !== "completed") continue;
        const next = ownerOfUser({
          id: item.messageId,
          createdBy: item.createdBy ?? "user",
          scheduledTaskId: item.scheduledTaskId,
          senderThreadId: item.senderThreadId,
          linkedSender: item.linkedSender,
          nukoBotGroup: item.nukoBotGroup,
        });
        if (next === "human") {
          lastHumanMessageId = item.messageId;
          lastHumanWasCard = false;
        }
      } else if (isSyncQuestionAnswerItem(item)) {
        lastHumanMessageId = undefined;
        lastHumanWasCard = true;
      }
    }
  };
  for (let index = 0; index < ancestors.length; index += 1) {
    const ancestor = ancestors[index]!;
    const child = index + 1 < ancestors.length ? ancestors[index + 1]! : chain[0]!;
    const linkedViaBackground =
      child.restartContinuationOfRunId === undefined &&
      child.usageLimitContinuationOfRunId === undefined &&
      child.manualContinuationOfRunId === undefined &&
      child.backgroundContinuationOfRunId === ancestor.id;
    if (linkedViaBackground) crossedBackground = true;
    const stopBeforeItemId = linkedViaBackground
      ? child.backgroundContinuationLaunchItemId
      : undefined;
    const { turnItems: rawTurnItems = [] } = yield* projectionStore.getThreadRecords(
      threadId,
      ["turnItems"],
      {
        turnItemRunId: ancestor.id,
        turnItemTypes: linkedViaBackground
          ? stopBeforeItemId === undefined
            ? ["user_message", "user_input_request", "notification"]
            : [...BACKGROUND_LAUNCH_TURN_ITEM_TYPES]
          : [
              "user_message",
              "assistant_message",
              "dynamic_tool",
              "user_input_request",
              "notification",
            ],
      },
    );
    const turnItems = rawTurnItems.filter((item) => item.runId === ancestor.id);
    if (linkedViaBackground) {
      const fallbackMessages = turnItems.some(
        (item) =>
          item.type === "user_message" ||
          item.type === "user_input_request" ||
          item.type === "notification",
      )
        ? undefined
        : (
            (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
              messageRunIds: [ancestor.id],
              messageRoles: ["user"],
            })).messages ?? []
          ).filter((message) => message.runId === ancestor.id);
      inheritedOwner = resolveBackgroundAncestorOwner(turnItems, {
        initialOwner: inheritedOwner,
        ...(stopBeforeItemId === undefined ? {} : { stopBeforeItemId }),
        ...(fallbackMessages === undefined ? {} : { fallbackMessages }),
      });
      inheritedHumanUnanswered = false;
      if (turnItems.length > 0) {
        trackHumanInputs(turnItems, stopBeforeItemId);
      } else if (fallbackMessages !== undefined) {
        for (const message of [...fallbackMessages].sort(
          (left, right) =>
            DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
        )) {
          if (ownerOfUser(message) === "human") {
            lastHumanMessageId = message.id;
            lastHumanWasCard = false;
          }
        }
      }
    } else if (turnItems.length > 0) {
      const state = nukoRunReplyOwnerStateFromTurnItems(turnItems, {
        initialOwner: inheritedOwner,
        initialHumanUnanswered: inheritedHumanUnanswered,
        preserveUnansweredHuman: true,
      });
      inheritedOwner = state.owner;
      inheritedHumanUnanswered = state.humanUnanswered;
      trackHumanInputs(turnItems);
    } else {
      const { messages = [] } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [ancestor.id],
        messageRoles: ["user", "assistant"],
      });
      for (const message of [...messages]
        .filter((candidate) => candidate.runId === ancestor.id)
        .sort(
          (left, right) =>
            DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
        )) {
        if (message.role === "assistant") {
          if (inheritedOwner === "human" && message.text.trim() !== "") {
            inheritedHumanUnanswered = false;
          }
          continue;
        }
        const next = ownerOfUser(message);
        if (next === "human") {
          inheritedOwner = "human";
          inheritedHumanUnanswered = true;
          lastHumanMessageId = message.id;
          lastHumanWasCard = false;
        } else if (next === "peer") {
          if (!(
            inheritedOwner === "human" &&
            inheritedHumanUnanswered &&
            isBotLinkedWorkerMessage(message)
          )) {
            inheritedOwner = "peer";
            inheritedHumanUnanswered = false;
          }
        } else if (inheritedOwner === undefined) {
          inheritedOwner = "other";
        }
      }
    }
  }
  const startedByIsOwnDirect =
    startedBy !== undefined &&
    (startedBy.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX) ||
      isBotChatMessage(startedBy) ||
      isBotPeerMessage(startedBy));
  let effectiveStartedBy =
    startedByIsOwnDirect || rootStartedBy === undefined ? startedBy : rootStartedBy;
  if (crossedBackground && inheritedOwner === "human" && !startedByIsOwnDirect) {
    if (lastHumanMessageId !== undefined) {
      const humanStarter =
        rootStartedBy?.id === lastHumanMessageId
          ? rootStartedBy
          : (
              (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
                messageIds: [lastHumanMessageId],
              })).messages ?? []
            ).find((message) => message.id === lastHumanMessageId);
      if (humanStarter !== undefined) effectiveStartedBy = humanStarter;
    } else if (lastHumanWasCard) {
      effectiveStartedBy = startedBy;
    }
  }
  return { chain, effectiveStartedBy, inheritedOwner, inheritedHumanUnanswered };
});

/**
 * Returns whether a background task launched in `source.runId` (at `source.itemId`, when known)
 * was human-owned at the moment it launched, unaffected by later steers on the same run.
 */
export const nukoIsBackgroundSourceHumanOwned = Effect.fnUntraced(function* <E>(
  projectionStore: ContinuationRecordsReader<E>,
  threadId: ThreadId,
  source: { readonly runId: RunId; readonly itemId?: string | undefined },
) {
  const { runs = [] } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
    runIds: [source.runId],
  });
  const run = runs.find((candidate) => candidate.id === source.runId);
  if (run === undefined) return false;
  const { messages: startedMessages = [] } = yield* projectionStore.getThreadRecords(
    threadId,
    ["messages"],
    { messageIds: [run.userMessageId] },
  );
  const startedBy = startedMessages.find((message) => message.id === run.userMessageId);
  const { inheritedOwner } = yield* nukoResolveRunContinuationContext(
    projectionStore,
    threadId,
    source.runId,
    startedBy,
  );
  const { turnItems: rawTurnItems = [] } = yield* projectionStore.getThreadRecords(
    threadId,
    ["turnItems"],
    {
      turnItemRunId: source.runId,
      turnItemTypes:
        source.itemId === undefined
          ? ["user_message", "user_input_request", "notification"]
          : [...BACKGROUND_LAUNCH_TURN_ITEM_TYPES],
    },
  );
  const turnItems = rawTurnItems.filter((item) => item.runId === source.runId);
  const starterInItems =
    startedBy !== undefined &&
    turnItems.some((item) => item.type === "user_message" && item.messageId === startedBy.id);
  const initialOwner =
    inheritedOwner ??
    (startedBy !== undefined && !starterInItems ? ownerOfUser(startedBy) : undefined);
  const fallbackMessages = turnItems.some(
    (item) =>
      item.type === "user_message" ||
      item.type === "user_input_request" ||
      item.type === "notification",
  )
    ? undefined
    : (
        (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
          messageRunIds: [source.runId],
          messageRoles: ["user"],
        })).messages ?? []
      ).filter((message) => message.runId === source.runId);
  const owner = resolveBackgroundAncestorOwner(turnItems, {
    initialOwner,
    ...(source.itemId === undefined ? {} : { stopBeforeItemId: source.itemId }),
    ...(fallbackMessages === undefined ? {} : { fallbackMessages }),
  });
  return owner === "human";
});

/**
 * Loads the human-owned assistant replies for one run using ordinal-ordered turn items when
 * available, falling back to conversation messages for legacy or synthetic runs without assistant
 * turn items.
 */
export const nukoLoadRunHumanReplies = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy?: RunUserOwnershipInput | undefined,
) {
  const { effectiveStartedBy, inheritedOwner, inheritedHumanUnanswered } =
    yield* nukoResolveRunContinuationContext(
      projectionStore,
      threadId,
      runId,
      startedBy as OrchestrationV2ConversationMessage | undefined,
    );
  const { turnItems = [] } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: runId,
    turnItemTypes: [
      "user_message",
      "assistant_message",
      "dynamic_tool",
      "user_input_request",
      "notification",
    ],
  });
  const assistantTurnItems = turnItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
      item.type === "assistant_message",
  );
  if (assistantTurnItems.length > 0) {
    const starterInItems =
      startedBy !== undefined &&
      turnItems.some((item) => item.type === "user_message" && item.messageId === startedBy.id);
    const initialOwner =
      inheritedOwner ??
      (startedBy !== undefined && !starterInItems ? ownerOfUser(startedBy) : undefined);
    const initialHumanUnanswered =
      inheritedOwner !== undefined ? inheritedHumanUnanswered : initialOwner === "human";
    const omittedIds = assistantTurnItems
      .filter((item) => item.textOmitted === true)
      .map((item) => item.messageId);
    const messageTextById =
      omittedIds.length === 0
        ? undefined
        : new Map(
            (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
              messageIds: omittedIds,
            })).messages.map((message) => [message.id, message.text]),
          );
    return nukoRunHumanRepliesFromTurnItems(turnItems, {
      initialOwner,
      initialHumanUnanswered,
      messageTextById,
    });
  }
  const runUsers = (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["user"],
  })).messages;
  const hasHumanInput =
    inheritedOwner === "human" ||
    (effectiveStartedBy !== undefined && isBotChatMessage(effectiveStartedBy)) ||
    runUsers.some((candidate) => isBotChatMessage(candidate));
  if (!hasHumanInput) return [];
  const assistantMessages = (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  })).messages;
  return nukoRunHumanReplies(effectiveStartedBy, runUsers, assistantMessages, {
    initialOwner: inheritedOwner,
    initialHumanUnanswered: inheritedOwner !== undefined ? inheritedHumanUnanswered : undefined,
  });
});

const latestShownText = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy: OrchestrationV2ConversationMessage | undefined,
) {
  const replies = yield* nukoLoadRunHumanReplies(projectionStore, threadId, runId, startedBy);
  const chatTurn = replies.length > 0;
  const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: runId,
    turnItemTypes: ["dynamic_tool"],
    turnItemStatuses: ["completed"],
  });
  const sent = turnItems.flatMap((item) => {
    if (item.type !== "dynamic_tool") return [];
    const text = sentMessageFromToolItem({ toolName: item.toolName, output: item.output });
    return text === undefined
      ? []
      : [
          {
            text,
            at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
            urgent: sentUrgentFromToolItem({ toolName: item.toolName, output: item.output }),
          },
        ];
  });
  // When the run last showed Julio something: a reply to his steer must come after it.
  const lastAt = Math.max(
    -Infinity,
    ...sent.map((entry) => entry.at),
    ...replies.filter((reply) => reply.text.trim() !== "").map((reply) => reply.at),
  );
  // An urgent alert shows what the Bot flagged, not a later reply.
  const urgent = sent.filter((entry) => entry.urgent);
  return urgent.length > 0
    ? { text: nukoShownText({ chatTurn: false, replies, sent: urgent }), urgent: true, lastAt }
    : { text: nukoShownText({ chatTurn, replies, sent }), urgent: false, lastAt };
});

/**
 * The preview kept for a message. It goes to every client's list of Bots and to the phone's lock
 * screen, so a message that opens with something secret gets none: the cut could keep part of
 * the value.
 */
export const nukoStoredPreview = (text: string | undefined): string | null =>
  text === undefined ||
  holdsSecretValue(text.slice(0, PREVIEW_SECRET_SCAN_CHARS)) ||
  // Check citations with their surrounding prefix/suffix context so an opaque value quoted without
  // its key label is still caught before the preview expands it.
  quotesHoldSecretValue(text) ||
  // The preview is cut from the text with markdown and code removed, which can bring words from
  // past the first scan into it.
  holdsSecretValue(nukoBotMessagePlainText(text).slice(0, PREVIEW_SECRET_SCAN_CHARS))
    ? null
    : nukoBotMessagePreview(text);

const MAX_CONTINUATION_HOPS = 20;

interface RunLookupRecords<E> {
  readonly getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<"runs">,
    filter: { readonly runIds: ReadonlyArray<RunId> },
  ) => Effect.Effect<{ readonly runs: ReadonlyArray<OrchestrationV2Run> }, E>;
}

const loadRunContinuationChain = Effect.fnUntraced(function* <E>(
  records: RunLookupRecords<E>,
  threadId: ThreadId,
  runId: RunId,
  options?: { readonly includeBackground?: boolean },
) {
  const includeBackground = options?.includeBackground === true;
  const chain: Array<OrchestrationV2Run> = [];
  const visited = new Set<RunId>();
  let currentId: RunId | undefined = runId;
  while (
    currentId !== undefined &&
    !visited.has(currentId) &&
    chain.length < MAX_CONTINUATION_HOPS
  ) {
    visited.add(currentId);
    const loaded: { readonly runs?: ReadonlyArray<OrchestrationV2Run> } =
      yield* records.getThreadRecords(threadId, ["runs"], { runIds: [currentId] });
    const run = (loaded.runs ?? []).find((candidate) => candidate.id === currentId);
    if (run === undefined) break;
    chain.push(run);
    currentId =
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId ??
      (includeBackground ? run.backgroundContinuationOfRunId : undefined);
  }
  return chain;
});

/**
 * Resolves `runId` and its bounded continuation ancestry (restart, usage-limit, and manual
 * continuations only, not background task wakes, which must not inherit private-wake policy)
 * by querying one run per hop (`runIds: [currentId]`).
 */
export const nukoRunContinuationChain = Effect.fnUntraced(function* <E>(
  records: RunLookupRecords<E>,
  threadId: ThreadId,
  runId: RunId,
) {
  return yield* loadRunContinuationChain(records, threadId, runId).pipe(
    Effect.orElseSucceed(() => [] as Array<OrchestrationV2Run>),
  );
});

/** `nukoMessagedKind` with the start of the message the run showed Julio. */
export const nukoMessaged = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy: OrchestrationV2ConversationMessage | undefined,
) {
  // If this run continues an interrupted turn, inherit its root wake/human message so list-only
  // wakes stay list-only and resumed Julio turns keep their reply attribution.
  const { chain, effectiveStartedBy, inheritedOwner } = yield* nukoResolveRunContinuationContext(
    projectionStore,
    threadId,
    runId,
    startedBy,
  );
  const shown = yield* latestShownText(projectionStore, threadId, runId, effectiveStartedBy);
  const crossedBackground = chain.some(
    (candidate) =>
      candidate.restartContinuationOfRunId === undefined &&
      candidate.usageLimitContinuationOfRunId === undefined &&
      candidate.manualContinuationOfRunId === undefined &&
      candidate.backgroundContinuationOfRunId !== undefined,
  );
  const chainRunIds =
    crossedBackground && inheritedOwner !== "human"
      ? [runId]
      : chain.length > 0
        ? chain.map((candidate) => candidate.id)
        : [runId];
  const { messages: chainUserMessages = [] } = yield* projectionStore.getThreadRecords(
    threadId,
    ["messages"],
    {
      messageRunIds: chainRunIds,
      messageRoles: ["user"],
    },
  );
  const julioJoined =
    inheritedOwner === "human" ||
    chainUserMessages.some(
      (message) =>
        nukoIsJulioMessage(message) &&
        (message.runId !== runId || DateTime.toEpochMillis(message.createdAt) <= shown.lastAt),
    );
  return nukoMessagedKind(
    effectiveStartedBy,
    nukoStoredPreview(shown.text),
    shown.urgent,
    julioJoined,
  );
});
