import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  botReplyNotificationOwner,
  isBotChatMessage,
  isBotChatReplyInput,
  isBotPeerMessage,
  isBotRestartBackgroundWorkNoticeMessage,
  isBotTextWithoutContent,
} from "@t3tools/contracts/bots";
import { nukoBotMessagePlainText, nukoBotMessagePreview } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { nukoIsBookkeeping } from "@t3tools/shared/nuko/chatEvent";
import {
  sentListOnlyFromToolItem,
  sentMessageFromToolItem,
  sentUrgentFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import { holdsSecretValue, quotesHoldSecretValue } from "../memory/secrets.ts";

/** How much of a message's start is checked for a secret before its preview is kept. */
const PREVIEW_SECRET_SCAN_CHARS = 600;

/** Starts the id of the message that wakes the chief about a failed night. */
export const NUKO_MAINTENANCE_MESSAGE_PREFIX = "nuko-maintenance:";

/** Starts the id of a wake whose turn's message only goes on the owner's list, such as a heartbeat's. */
export const NUKO_LIST_ONLY_MESSAGE_PREFIX = "nuko-list-only:";
export const NUKO_CARD_ANSWERED_PREFIX = `${NUKO_LIST_ONLY_MESSAGE_PREFIX}card-answered:`;

const DREAM_WAKE_PREFIX = `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:dream:`;

/**
 * Marks how a Bot's message notifies: a failed-night report, list only, urgent, or a reply to the owner.
 * It rides on the same command as `messagedAt`, so no client sees one without the other.
 */
export const nukoMessagedKind = (
  startedBy: OrchestrationV2ConversationMessage | undefined,
  messagePreview: string | null = null,
  urgent = false,
  /** the owner's own message joined the run after something else started it. */
  ownerJoined = false,
  sentListOnly = false,
) => {
  const isDreamWake = startedBy?.id.startsWith(DREAM_WAKE_PREFIX) === true;
  return {
    nukoBotChain: {
      messagedKind:
        startedBy?.id.startsWith(NUKO_MAINTENANCE_MESSAGE_PREFIX) === true
          ? ("failedNight" as const)
          : null,
      messagedListOnly:
        sentListOnly ||
        (!ownerJoined && startedBy?.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX) === true)
          ? (true as const)
          : null,
      messagedPriority:
        urgent && !isDreamWake
          ? ("urgent" as const)
          : ownerJoined ||
              (startedBy !== undefined &&
                (nukoIsOwnerMessage(startedBy) ||
                  (startedBy.createdBy === "agent" && isBotChatReplyInput(startedBy))))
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
  readonly fullAnswer?: string | undefined;
}

export const nukoAlertTextOf = (reply: ShownText): string => reply.fullAnswer ?? reply.text;

/**
 * What the chat showed the owner last from one run, the same way the Bot's chat picks its rows: what
 * it sent with `send_to_user`, and its final reply only when the owner's or another agent's message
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
  if (sent === undefined) return nukoAlertTextOf(reply);
  return sent.at > reply.at ? sent.text : nukoAlertTextOf(reply);
}

type RunUserOwnershipInput = Pick<
  OrchestrationV2ConversationMessage,
  | "id"
  | "createdBy"
  | "creationSource"
  | "scheduledTaskId"
  | "senderThreadId"
  | "linkedSender"
  | "nukoBotGroup"
  | "createdAt"
>;

type NukoRunReplyOwner = "human" | "peer" | "other";

const sortTurnItemsByOrdinal = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> =>
  items.every((item) => typeof item.ordinal === "number")
    ? [...items].sort((left, right) => left.ordinal - right.ordinal)
    : items;

const ownerOfUser = (
  message: Pick<
    RunUserOwnershipInput,
    | "id"
    | "createdBy"
    | "creationSource"
    | "scheduledTaskId"
    | "senderThreadId"
    | "linkedSender"
    | "nukoBotGroup"
  >,
): NukoRunReplyOwner =>
  isBotChatReplyInput(message) ? "human" : isBotPeerMessage(message) ? "peer" : "other";

const isFinishedText = (
  item: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>,
): boolean => item.status === "completed" && item.streaming !== true && item.delivery !== "async";

const isListedFinding = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "dynamic_tool" && item.status === "completed" && sentListOnlyFromToolItem(item);

const isWorkInChat = (item: OrchestrationV2TurnItem): boolean => {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "todo_list":
    case "checkpoint":
      return false;
    case "notification":
      return item.source.kind !== "nuko_bot_group";
    case "user_input_request":
      return item.questionAnswer === undefined;
    default:
      return true;
  }
};

const isSyncQuestionAnswerItem = (
  item: OrchestrationV2TurnItem,
): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }> =>
  item.type === "user_input_request" &&
  item.questionAnswer !== undefined &&
  item.responseMode !== "message";

const isWrittenByOwner = (
  item: OrchestrationV2TurnItem,
  counts: typeof isBotChatMessage = isBotChatMessage,
): boolean =>
  (item.type === "user_message" &&
    item.status === "completed" &&
    counts({ ...item, id: item.messageId, createdBy: item.createdBy ?? "user" })) ||
  isSyncQuestionAnswerItem(item);

const isOwnerInputItem = (item: OrchestrationV2TurnItem): boolean =>
  isWrittenByOwner(item, isBotChatReplyInput) ||
  (item.type === "notification" && botReplyNotificationOwner(item.id) === "human");

export interface NukoRunShown {
  readonly shows: boolean;
  readonly finalAnswerOnly: boolean;
  readonly joinedItemId?: string | undefined;
}

/**
 * The run's replies its chat with the owner shows, by the same rule as `nukoExtractPeerChat`. Text
 * from before he came in stays private. When only the answer shows, or his joining input is not
 * among these items, that is the last settled answer.
 */
function nukoRunHumanRepliesFromTurnItems(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  options: NukoRunShown & {
    readonly completed: boolean;
    readonly messageTextById?: ReadonlyMap<string, string> | undefined;
  },
): ReadonlyArray<ShownText> {
  if (!options.shows) return [];
  const items = sortTurnItemsByOrdinal(turnItems);
  const joinedAt =
    options.joinedItemId === undefined
      ? -1
      : items.findIndex((item) => item.id === options.joinedItemId);
  const showsFromItsStart = !options.finalAnswerOnly && options.joinedItemId === undefined;
  let finalAnswerOnly = !showsFromItsStart;
  let answersSomeone = false;
  const labelled = items.some(
    (item) => item.type === "assistant_message" && item.phase !== undefined,
  );
  const sentSinceHeWrote = new Set<string>();
  const texts: ShownText[] = [];
  const answered = new Set<ShownText | undefined>();
  let finalAnswer: ShownText | undefined;
  let closingText: ShownText | undefined;
  let answersPeer = false;
  let peerAnswer: ShownText | undefined;
  const givenToPeers = new Set<ShownText | undefined>();
  const settledAnswer = () => {
    const settled = finalAnswer ?? closingText;
    return givenToPeers.has(settled) ? undefined : settled;
  };
  let answer: ShownText | undefined;
  let answerIsCommentary = false;
  let answerBeforeJoin: ShownText | undefined;
  let gaveLabelledAnswer = false;
  let labelledAnswer: ShownText | undefined;
  let textWithoutWorkAfter: ShownText | undefined;
  let lastText:
    | {
        reply: ShownText;
        thenNoted: boolean;
        thenHeWrote: boolean;
        fuller: ReadonlyArray<ShownText>;
      }
    | undefined;
  const showFullerTexts = () => lastText?.fuller.forEach((text) => answered.add(text));
  for (const [index, item] of items.entries()) {
    if (item.type === "user_message" || isWrittenByOwner(item)) {
      showFullerTexts();
      givenToPeers.add(peerAnswer);
    }
    if (isWrittenByOwner(item, isBotChatReplyInput)) {
      answered.add(textWithoutWorkAfter).add(labelledAnswer);
      if (finalAnswerOnly) {
        finalAnswerOnly = false;
        answer = answerBeforeJoin = options.finalAnswerOnly ? settledAnswer() : undefined;
        answerIsCommentary = false;
      }
      answersSomeone = true;
      if (lastText !== undefined) lastText.thenHeWrote = true;
      gaveLabelledAnswer = false;
      labelledAnswer = textWithoutWorkAfter = undefined;
      if (isWrittenByOwner(item)) sentSinceHeWrote.clear();
    } else if (item.type === "user_message") {
      answered.add(textWithoutWorkAfter).add(labelledAnswer);
      textWithoutWorkAfter = closingText = undefined;
      const isFromPeer = isBotPeerMessage({ ...item, id: item.messageId });
      answersSomeone ||= showsFromItsStart && isFromPeer;
      if (isFromPeer) answersPeer = item.nukoBotGroup === undefined;
    } else if (isListedFinding(item)) {
      if (lastText !== undefined) lastText.thenNoted = true;
    } else if (isWorkInChat(item)) {
      const text =
        item.type === "dynamic_tool" && item.status === "completed"
          ? sentMessageFromToolItem({ toolName: item.toolName, output: item.output })
          : undefined;
      if (text !== undefined) sentSinceHeWrote.add(text.trim());
      textWithoutWorkAfter = undefined;
      if (!nukoIsBookkeeping(item)) lastText = undefined;
      else if (lastText !== undefined) lastText.thenNoted = true;
      if (finalAnswerOnly && !labelled) finalAnswer = undefined;
      closingText = peerAnswer = undefined;
      if (sentSinceHeWrote.size > 0 && answerIsCommentary) {
        answer = answerBeforeJoin;
        answerIsCommentary = false;
      }
    }
    if (item.type !== "assistant_message") continue;
    const text =
      item.textOmitted === true
        ? (options.messageTextById?.get(item.messageId) ?? item.text)
        : item.text;
    if (isBotTextWithoutContent(text)) continue;
    closingText = undefined;
    if (!isFinishedText(item)) peerAnswer = undefined;
    if (!isFinishedText(item) || sentSinceHeWrote.has(text.trim())) continue;
    // A run he joined keeps its own text from before that to itself.
    if (index < joinedAt && !options.finalAnswerOnly) continue;
    const isFuller = lastText?.thenNoted === true && lastText.reply.text.length > text.length;
    const fuller = isFuller && lastText !== undefined ? [...lastText.fuller, lastText.reply] : [];
    const reply = {
      id: item.messageId,
      text,
      at: DateTime.toEpochMillis(item.completedAt ?? item.updatedAt),
      ...(isFuller && lastText?.thenHeWrote === false
        ? { fullAnswer: nukoAlertTextOf(lastText.reply) }
        : {}),
    };
    texts.push(reply);
    if (finalAnswerOnly) {
      if (!labelled || item.phase === "final_answer") finalAnswer = reply;
      if (item.phase === undefined) closingText = reply;
      if (answersPeer) peerAnswer = reply;
      continue;
    }
    const isLabelledAnswer = item.phase === "final_answer";
    if (answersSomeone) {
      if (isLabelledAnswer) labelledAnswer = reply;
      textWithoutWorkAfter = isLabelledAnswer || item.phase === undefined ? reply : undefined;
    }
    if (gaveLabelledAnswer && !isLabelledAnswer) continue;
    gaveLabelledAnswer = isLabelledAnswer;
    answer = reply;
    if (answersSomeone) lastText = { reply, thenNoted: false, thenHeWrote: false, fuller };
    answerIsCommentary = item.phase === "commentary";
  }
  showFullerTexts();
  if (finalAnswerOnly) answer = settledAnswer();
  else if (answerIsCommentary && !options.completed) answer = undefined;
  return texts.filter((text) => text === answer || answered.has(text));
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
      const user = {
        id: item.messageId,
        createdBy: item.createdBy ?? "user",
        creationSource: item.creationSource,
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
      } else if (next === "peer") {
        // Another Bot's message never takes a run of the owner's over.
        if (owner !== "human") owner = "peer";
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (isSyncQuestionAnswerItem(item)) {
      owner = "human";
    } else if (item.type === "notification") {
      if (item.source?.kind === "nuko_bot_group") continue;
      const replyOwner = botReplyNotificationOwner(item.id);
      if (replyOwner !== undefined) {
        owner = replyOwner;
      } else if (owner === undefined) {
        owner = "other";
      }
    } else if (item.type === "assistant_message") {
      const text =
        item.textOmitted === true
          ? (options?.messageTextById?.get(item.messageId) ?? item.text)
          : item.text;
      if (owner === "peer" && text.trim() !== "") {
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

export type ContinuationRecordsReader<E> = {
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
 * What the owner's chat shows of a run, and the message its turn began with: a restart, a usage limit
 * and a resume continue the same turn, so a list-only wake stays list-only through them.
 */
export const nukoRunChat = Effect.fnUntraced(function* <E>(
  projectionStore: ContinuationRecordsReader<E>,
  threadId: ThreadId,
  runId: RunId,
  startedBy?: OrchestrationV2ConversationMessage | undefined,
): Effect.fn.Return<
  NukoRunShown & {
    readonly chain: ReadonlyArray<OrchestrationV2Run>;
    readonly effectiveStartedBy: OrchestrationV2ConversationMessage | undefined;
    /** Saved before runs carried where they show, so the records decide. */
    readonly fromBefore: boolean;
  },
  E
> {
  const messageOf = Effect.fnUntraced(function* (run: OrchestrationV2Run | undefined) {
    if (run === undefined) return undefined;
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    return messages.find((message) => message.id === run.userMessageId);
  });
  const loaded = yield* loadRunContinuationChain(projectionStore, threadId, runId);
  const run = loaded[0];
  const starter = startedBy ?? (yield* messageOf(run));
  const reportsStoppedWork =
    run?.restartBackgroundWorkOnly === true ||
    (starter !== undefined && isBotRestartBackgroundWorkNoticeMessage(starter));
  const chain = reportsStoppedWork ? loaded.slice(0, 1) : loaded;
  const root = chain.length > 1 ? yield* messageOf(chain.at(-1)) : undefined;
  const startedByIsOwnDirect =
    startedBy !== undefined &&
    (startedBy.id.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX) ||
      isBotChatReplyInput(startedBy) ||
      isBotPeerMessage(startedBy));
  const effectiveStartedBy = startedByIsOwnDirect || root === undefined ? startedBy : root;
  const fromBefore = run?.nukoVisibility === undefined;
  let shows = !fromBefore && run.nukoVisibility !== "private";
  if (fromBefore) {
    const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageRunIds: chain.length === 0 ? [runId] : chain.map((candidate) => candidate.id),
      messageRoles: ["user"],
    });
    const began = root ?? starter;
    const outcome = began?.notification?.outcome;
    const launchedBy =
      (outcome === undefined || outcome === "updated"
        ? undefined
        : chain.at(-1)?.backgroundContinuationOfRunId) ?? began?.delegatedCompletion?.parentRunId;
    shows =
      [...messages, ...(starter === undefined ? [] : [starter])].some(isBotChatReplyInput) ||
      (launchedBy !== undefined &&
        (yield* nukoRunChat(projectionStore, threadId, launchedBy)).shows);
  }
  return {
    chain,
    effectiveStartedBy,
    shows,
    finalAnswerOnly:
      run?.nukoVisibility === "owner_final_only" ||
      (fromBefore && run?.nukoMixedOriginWake === true),
    joinedItemId: run?.nukoOwnerJoinedItemId,
    fromBefore,
  };
});

export const nukoLoadRunHumanReplies = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy?: OrchestrationV2ConversationMessage | undefined,
) {
  const chat = yield* nukoRunChat(projectionStore, threadId, runId, startedBy);
  if (!chat.shows && !chat.fromBefore) return [];
  const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunId: runId,
  });
  const inputs = chat.fromBefore
    ? sortTurnItemsByOrdinal(turnItems).filter(
        (item) =>
          item.type === "user_message" || item.type === "notification" || isOwnerInputItem(item),
      )
    : [];
  const ownersInput = inputs.find(isOwnerInputItem);
  const shows = chat.shows || ownersInput !== undefined;
  if (!shows) return [];
  const joinedItemId =
    chat.joinedItemId ?? (inputs[0] === ownersInput ? undefined : ownersInput?.id);
  const assistantTurnItems = turnItems.filter((item) => item.type === "assistant_message");
  if (assistantTurnItems.length > 0) {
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
      ...chat,
      shows,
      joinedItemId,
      completed: chat.chain[0]?.status === "completed",
      messageTextById,
    });
  }
  const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  });
  return messages
    .filter((message) => !isBotTextWithoutContent(message.text))
    .map((message) => ({
      id: message.id,
      text: message.text,
      at: DateTime.toEpochMillis(message.createdAt),
    }))
    .toSorted((left, right) => left.at - right.at)
    .slice(chat.finalAnswerOnly || joinedItemId !== undefined ? -1 : 0);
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
            listOnly: sentListOnlyFromToolItem({ toolName: item.toolName, output: item.output }),
          },
        ];
  });
  // When the run last showed the owner something: a reply to his steer must come after it.
  const lastAt = Math.max(
    -Infinity,
    ...sent.map((entry) => entry.at),
    ...replies.filter((reply) => reply.text.trim() !== "").map((reply) => reply.at),
  );
  // An urgent alert shows what the Bot flagged, not a later reply.
  const urgent = sent.filter((entry) => entry.urgent);
  const alerting = sent.filter((entry) => !entry.listOnly);
  const listOnly = !chatTurn && sent.length > 0 && alerting.length === 0;
  return urgent.length > 0
    ? {
        text: nukoShownText({ chatTurn: false, replies, sent: urgent }),
        urgent: true,
        listOnly: false,
        lastAt,
      }
    : {
        text: nukoShownText({ chatTurn, replies, sent: listOnly ? sent : alerting }),
        urgent: false,
        listOnly,
        lastAt,
      };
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
    const loaded: { readonly runs?: ReadonlyArray<OrchestrationV2Run> } =
      yield* records.getThreadRecords(threadId, ["runs"], { runIds: [currentId] });
    const run = (loaded.runs ?? []).find((candidate) => candidate.id === currentId);
    if (run === undefined) break;
    chain.push(run);
    currentId =
      run.restartContinuationOfRunId ??
      run.usageLimitContinuationOfRunId ??
      run.manualContinuationOfRunId;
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

/** `nukoMessagedKind` with the start of the message the run showed the owner. */
export const nukoMessaged = Effect.fnUntraced(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
  startedBy: OrchestrationV2ConversationMessage | undefined,
) {
  // If this run continues an interrupted turn, inherit its root wake/human message so list-only
  // wakes stay list-only and resumed the owner turns keep their reply attribution.
  const { chain, effectiveStartedBy, shows } = yield* nukoRunChat(
    projectionStore,
    threadId,
    runId,
    startedBy,
  );
  const shown = yield* latestShownText(projectionStore, threadId, runId, effectiveStartedBy);
  const chainRunIds = chain.length > 0 ? chain.map((candidate) => candidate.id) : [runId];
  const { messages: chainUserMessages } = yield* projectionStore.getThreadRecords(
    threadId,
    ["messages"],
    {
      messageRunIds: chainRunIds,
      messageRoles: ["user"],
    },
  );
  const ownerJoined =
    shows ||
    chainUserMessages.some(
      (message) =>
        nukoIsOwnerMessage(message) &&
        (message.runId !== runId || DateTime.toEpochMillis(message.createdAt) <= shown.lastAt),
    );
  return nukoMessagedKind(
    effectiveStartedBy,
    nukoStoredPreview(shown.text),
    shown.urgent,
    ownerJoined,
    shown.listOnly,
  );
});
