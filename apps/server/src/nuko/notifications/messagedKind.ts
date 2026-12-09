import {
  isBotChatMessage,
  isBotPeerMessage,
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
export function nukoRunReplyOwnerFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly targetMessageId?: string | undefined;
    readonly initialOwner?: NukoRunReplyOwner | undefined;
  },
): NukoRunReplyOwner | undefined {
  let owner: NukoRunReplyOwner | undefined = options?.initialOwner;
  for (const item of sortTurnItemsByOrdinal(turnItems)) {
    if (
      options?.targetMessageId !== undefined &&
      item.type === "assistant_message" &&
      item.messageId === options.targetMessageId
    ) {
      break;
    }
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
      if (next !== "other" || owner === undefined) owner = next;
    } else if (isSyncQuestionAnswerItem(item)) {
      owner = "human";
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      if (isPeerNotificationItem(item)) owner = "peer";
      else if (owner === undefined) owner = "other";
    }
  }
  return owner;
}

/**
 * Non-empty, completed, non-commentary assistant replies in one run that answered a human chat
 * message (rather than a peer Bot, group chat, or private wake), ordered by `turnItem.ordinal` to
 * match the clients' main chat without wall-clock skew.
 */
export function nukoRunHumanRepliesFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly initialOwner?: NukoRunReplyOwner | undefined;
    readonly messageTextById?: ReadonlyMap<string, string> | undefined;
  },
): ReadonlyArray<ShownText> {
  let owner: NukoRunReplyOwner | undefined = options?.initialOwner;
  const shown: ShownText[] = [];
  for (const item of sortTurnItemsByOrdinal(turnItems)) {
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
      if (next !== "other" || owner === undefined) owner = next;
    } else if (isSyncQuestionAnswerItem(item)) {
      owner = "human";
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      if (isPeerNotificationItem(item)) owner = "peer";
      else if (owner === undefined) owner = "other";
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
  const lines: ShownText[] = [];
  for (const item of sortTurnItemsByOrdinal(turnItems)) {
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
      if (next !== "other" || owner === undefined) owner = next;
    } else if (isSyncQuestionAnswerItem(item)) {
      owner = "human";
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      if (isPeerNotificationItem(item)) owner = "peer";
      else if (owner === undefined) owner = "other";
    } else if (item.type === "assistant_message" && owner === "peer") {
      const text =
        item.textOmitted === true
          ? (options?.messageTextById?.get(item.messageId) ?? item.text)
          : item.text;
      if (text.trim() !== "") {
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
): ReadonlyArray<ShownText> {
  const users = [...userMessages].sort(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
  );
  const assistants = [...assistantMessages].sort(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
  );
  let owner: NukoRunReplyOwner = startedBy === undefined ? "other" : ownerOfUser(startedBy);
  let userIndex = 0;
  const shown: ShownText[] = [];
  for (const reply of assistants) {
    const replyAt = DateTime.toEpochMillis(reply.createdAt);
    while (userIndex < users.length) {
      const user = users[userIndex]!;
      if (DateTime.toEpochMillis(user.createdAt) > replyAt) break;
      const next = ownerOfUser(user);
      if (next !== "other") owner = next;
      userIndex += 1;
    }
    if (owner === "human" && reply.text.trim() !== "") {
      shown.push({ id: reply.id, text: reply.text, at: replyAt });
    }
  }
  return shown;
}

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
  const { turnItems = [] } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: runId,
    turnItemTypes: ["user_message", "assistant_message", "user_input_request", "notification"],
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
      startedBy !== undefined && !starterInItems ? ownerOfUser(startedBy) : undefined;
    const omittedIds = assistantTurnItems
      .filter((item) => item.textOmitted === true)
      .map((item) => item.messageId);
    const messageTextById =
      omittedIds.length === 0
        ? undefined
        : new Map(
            (yield* projectionStore
              .getThreadRecords(threadId, ["messages"], { messageIds: omittedIds })
              .pipe(Effect.orElseSucceed(() => ({ messages: [] })))).messages.map((message) => [
              message.id,
              message.text,
            ]),
          );
    return nukoRunHumanRepliesFromTurnItems(turnItems, { initialOwner, messageTextById });
  }
  const runUsers = (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["user"],
  })).messages;
  const hasHumanInput =
    (startedBy !== undefined && isBotChatMessage(startedBy)) ||
    runUsers.some((candidate) => isBotChatMessage(candidate));
  if (!hasHumanInput) return [];
  const assistantMessages = (yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  })).messages;
  return nukoRunHumanReplies(startedBy, runUsers, assistantMessages);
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

/**
 * Resolves `runId` and its bounded restart-continuation ancestry by querying one run per hop
 * (`runIds: [currentId]`) rather than loading the thread's full run history.
 */
export const nukoRunContinuationChain = Effect.fnUntraced(function* <E>(
  records: RunLookupRecords<E>,
  threadId: ThreadId,
  runId: RunId,
) {
  const chain: Array<OrchestrationV2Run> = [];
  const visited = new Set<RunId>();
  let currentId: RunId | undefined = runId;
  while (
    currentId !== undefined &&
    !visited.has(currentId) &&
    chain.length < MAX_CONTINUATION_HOPS
  ) {
    visited.add(currentId);
    const loaded: { readonly runs?: ReadonlyArray<OrchestrationV2Run> } = yield* records
      .getThreadRecords(threadId, ["runs"], { runIds: [currentId] })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
    const run = (loaded.runs ?? []).find((candidate) => candidate.id === currentId);
    if (run === undefined) break;
    chain.push(run);
    currentId = run.restartContinuationOfRunId;
  }
  return chain;
});

/** `nukoMessagedKind` with the start of the message the run showed Julio. */
export const nukoMessaged = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy: OrchestrationV2ConversationMessage | undefined,
) {
  // If this run is a restart continuation, inherit its root wake message so list-only wakes stay list-only.
  let effectiveStartedBy = startedBy;
  if (startedBy?.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX) !== true) {
    const chain = yield* nukoRunContinuationChain(projectionStore, threadId, runId);
    const root = chain.at(-1);
    const rootStartedBy =
      root === undefined || root.id === runId
        ? undefined
        : yield* projectionStore
            .getThreadRecords(threadId, ["messages"], {
              messageIds: [root.userMessageId],
            })
            .pipe(
              Effect.map(({ messages = [] }) => messages.find((m) => m.id === root.userMessageId)),
              Effect.orElseSucceed(() => undefined),
            );
    if (rootStartedBy?.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX) === true) {
      effectiveStartedBy = rootStartedBy;
    }
  }
  const shown = yield* latestShownText(projectionStore, threadId, runId, effectiveStartedBy).pipe(
    Effect.orElseSucceed(() => ({ text: undefined, urgent: false, lastAt: -Infinity })),
  );
  const julioJoined = yield* projectionStore
    .getThreadRecords(threadId, ["messages"], { messageRunIds: [runId], messageRoles: ["user"] })
    .pipe(
      Effect.map(({ messages }) =>
        messages.some(
          (message) =>
            nukoIsJulioMessage(message) &&
            DateTime.toEpochMillis(message.createdAt) <= shown.lastAt,
        ),
      ),
      Effect.orElseSucceed(() => false),
    );
  return nukoMessagedKind(
    effectiveStartedBy,
    nukoStoredPreview(shown.text),
    shown.urgent,
    julioJoined,
  );
});
