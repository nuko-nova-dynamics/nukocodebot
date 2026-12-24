import { nukoOpensTimeGap } from "@t3tools/client-runtime/nuko/bot-chat-times";
import {
  createPeerGapBuffer,
  nukoAnsweredCard,
  nukoCardAnswerJoinsRun,
  nukoCardAnswerScan,
  nukoExtractPeerChat,
  nukoOutboundHandoffText,
  nukoSamePeerChatMarker,
  type NukoPeerChatMarker,
  type NukoPeerConversation,
  type NukoPeerScanEntry,
} from "@t3tools/client-runtime/nuko/bot-peer-chat";
import {
  type NukoBotPresence,
  type NukoBotStep,
  type NukoRoutineRun,
  nukoBotPresence,
  nukoMaybeSetupPrompt,
  nukoBotStepOf,
  nukoMessageTurnItemId,
  nukoRoutineRunLine,
  nukoSameBotPresence,
  nukoSameBotSteps,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type BotSystemActivityKind,
  botSystemMessageKind,
  isBotChatMessage,
  isBotChatReplyInput,
  isBotPeerMessage,
  isBotRestartBackgroundWorkNoticeMessage,
  isRestartContinuationTurnItemId,
} from "@t3tools/contracts/bots";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  nukoIsFoldedCardAnswerMessage,
  nukoMarkFoldedCardAnswerMessage,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards";
import { nukoBotActionOf, type NukoBotAction } from "@t3tools/shared/nuko/chatEvent";
import { mSource, type M } from "gt-react-native";

import {
  threadFeedRunIsUnsettled,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { nukoMarkSentMessage, nukoSentMessageItemId } from "../nuko/chat/sentMessageId";

/**
 * The row that closes a Bot's chat: its avatar under the latest message and what it is doing now,
 * in place of a running turn's tools and progress.
 */
export interface BotPresenceFeedEntry {
  readonly type: "bot-presence";
  readonly id: "bot-presence";
  readonly createdAt: string;
  readonly presence: NukoBotPresence;
  /** nuko: what the running turn did, for a step list that opens on tap. */
  readonly steps?: ReadonlyArray<NukoBotStep>;
  /** The running turn began before the loaded rows, so its steps are not all here yet. */
  readonly turnStartUnloaded?: true;
  /** Where the running turn's start sits in history, so a gap after it can be filled. */
  readonly turnStartOrdinal?: number;
}

// nuko: the rows that stand for a routine's runs, by their message, which the feed shares. The
// row is a message so the list's row type stays upstream's; the Bot chat's renderer draws it.
const routineRuns = new WeakMap<object, NukoRoutineRun>();

/** The routine runs a row of a Bot's chat stands for, when it is one of those lines. */
export function nukoRoutineRunOf(message: object | undefined): NukoRoutineRun | null {
  return message === undefined ? null : (routineRuns.get(message) ?? null);
}

// nuko: compact markers standing for collapsed Bot-to-Bot exchanges, keyed by synthetic message.
const peerChats = new WeakMap<object, NukoPeerChatMarker>();

/** The Bot-to-Bot exchange marker a row of a Bot's chat stands for, when it is one. */
export function nukoPeerChatOf(message: object | undefined): NukoPeerChatMarker | null {
  return message === undefined ? null : (peerChats.get(message) ?? null);
}

const NUKO_SYSTEM_ACTIVITY_KEY = "nukoSystemActivity" as const;

type TaggedRow<T extends ThreadFeedEntry> = T & {
  readonly nukoSystemActivity?: BotSystemActivityKind;
};

/** The system activity kind a developer-view row stands for, or null for normal chat rows. */
export function nukoSystemActivityOf(row: object | undefined): BotSystemActivityKind | null {
  if (row === undefined || row === null || !(NUKO_SYSTEM_ACTIVITY_KEY in row)) return null;
  const value = (row as { readonly nukoSystemActivity?: unknown }).nukoSystemActivity;
  return typeof value === "string" ? (value as BotSystemActivityKind) : null;
}

// nuko: whether each message of a Bot's chat opens a group under its own time, by message id.
// Kept beside the rows, so the feed's row type stays upstream's.
const opensTimeGroup = new Map<string, boolean>();

function markTimeGroups(rows: ReadonlyArray<ThreadFeedEntry>) {
  let previousAt: string | null = null;
  for (const row of rows) {
    if (
      row.type !== "message" ||
      routineRuns.has(row.message) ||
      peerChats.has(row.message) ||
      nukoIsFoldedCardAnswerMessage(row.message)
    )
      continue;
    opensTimeGroup.set(row.id, nukoOpensTimeGap(row.createdAt, previousAt));
    previousAt = row.createdAt;
  }
}

/** Whether the time shows above this message of a Bot's chat (web's 30-minute rule). */
export function botFeedOpensTimeGroup(id: string): boolean {
  return opensTimeGroup.get(id) ?? false;
}

/** The Bot's opening line, shown before the user's first message; no turn ever wrote it. */
export interface BotGreeting {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly createdAt: string;
}

export interface BotFeedInput {
  readonly threadId: ThreadId;
  readonly homeEnvironmentId?: EnvironmentId | undefined;
  readonly latestRun: ThreadFeedLatestRun | null;
  /** The Bot waits on the user's approval or answer. */
  readonly awaitingUser: boolean;
  readonly greeting: BotGreeting | null;
  /** `botChatRunIds` of the thread, which reach above the loaded rows. */
  readonly chatRunIds?: ReadonlySet<string>;
  readonly finalAnswerOnlyRunIds?: ReadonlySet<string>;
  /** Question ids whose drawn card lies above the loaded rows. */
  readonly foldedQuestionIds?: ReadonlySet<string>;
  readonly asksInChat?: boolean;
  /** When true, surfaces background Nuko/system activity and its replies clearly marked for debugging. */
  readonly developerView?: boolean;
}

type ActivityGroup = Extract<ThreadFeedEntry, { readonly type: "activity-group" }>;
type MessageEntry = Extract<ThreadFeedEntry, { readonly type: "message" }>;
type SentMessageEntry = Extract<ThreadFeedEntry, { readonly type: "sent-message" }>;

// Rows that stand on their own in a chat, as on web, where they are timeline events.
const BOT_EVENT_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "fork",
  "handoff",
  "run_interrupt_request",
  "run_interrupt_result",
  "secret_request",
  "feedback_request",
  "link_request",
  "subagent",
]);

function botShowsActivity(activity: ThreadFeedActivity): boolean {
  if (activity.workEntry.questionAnswer !== undefined) return true;
  const { item } = activity.projectedItem;
  if (BOT_EVENT_ITEM_TYPES.has(item.type)) return true;
  if (item.type === "system_notice") return item.nukoBotTool === true;
  if (item.type !== "error") return false;
  if (item.status === "failed") return true;
  // A usage limit still being waited out shows on its recovery card instead.
  return (
    item.retry === undefined &&
    !(item.failure.class === "usage_limit" && item.status !== "completed")
  );
}

/**
 * The input that started the turn among the loaded rows, with its history position: its first
 * message, or the notification that woke it. A steer or notification later in the turn does not
 * count; without the starting message's id, any of the turn's inputs does.
 */
function findTurnStart(
  feed: ReadonlyArray<ThreadFeedEntry>,
  runId: string,
  startId: string | undefined,
): { readonly loaded: false } | { readonly loaded: true; readonly ordinal: number | undefined } {
  const startItemId = startId === undefined ? undefined : nukoMessageTurnItemId(startId);
  for (const entry of feed) {
    if (entry.type === "message") {
      const matches =
        startId === undefined
          ? entry.message.role === "user" && entry.message.runId === runId
          : entry.message.id === startId;
      if (matches) return { loaded: true, ordinal: entry.message.projectedItem?.item.ordinal };
    } else if (entry.type === "activity-group") {
      const start = entry.activities.find(
        (activity) =>
          activity.projectedItem.item.type === "notification" &&
          (startItemId === undefined
            ? activity.runId === runId
            : String(activity.projectedItem.item.id) === startItemId),
      );
      if (start !== undefined) return { loaded: true, ordinal: start.projectedItem.item.ordinal };
    }
  }
  return { loaded: false };
}

/** Whether the running turn is writing a message now. */
function replyIsStreaming(feed: ReadonlyArray<ThreadFeedEntry>, activeRunId: string): boolean {
  const latest = feed.findLast((entry) => entry.type === "message");
  return (
    latest?.type === "message" &&
    latest.message.role === "assistant" &&
    latest.message.runId === activeRunId &&
    latest.message.streaming
  );
}

/** Text from before the user's latest message is an answer the chat shows, not progress. */
function progressLine(
  feed: ReadonlyArray<ThreadFeedEntry>,
  activeRunId: string | null,
): string | undefined {
  const progress = feed.findLast(
    (entry) =>
      entry.type === "message" &&
      entry.message.runId === activeRunId &&
      (entry.message.role === "user" || entry.message.text.trim() !== ""),
  );
  if (progress?.type !== "message" || progress.message.role !== "assistant") return undefined;
  return progress.message.text
    .trim()
    .split("\n")
    .findLast((line) => line.trim() !== "")
    ?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
}

/**
 * The steps of the Bot's running turn: its tool calls and failures in order. The actions the chat
 * already shows as their own lines stay out.
 */
function runSteps(
  feed: ReadonlyArray<ThreadFeedEntry>,
  activeRunId: string,
  resolve: M,
  withActions = false,
): ReadonlyArray<NukoBotStep> {
  const steps: NukoBotStep[] = [];
  for (const entry of feed) {
    if (entry.type !== "activity-group") continue;
    for (const activity of entry.activities) {
      if (activity.runId !== activeRunId) continue;
      if (!withActions && nukoBotActionOf(activity.projectedItem.item) !== null) continue;
      const step = nukoBotStepOf(activity.id, activity.workEntry, resolve);
      if (step !== null) steps.push(step);
    }
  }
  return steps;
}

/** A message the Bot wrote to the user outside a reply: its greeting, or `send_to_user`. */
function botMessage(
  id: MessageId,
  threadId: ThreadId,
  text: string,
  createdAt: string,
  runId: MessageEntry["message"]["runId"],
): MessageEntry {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id,
      role: "assistant",
      text,
      attachments: [],
      runId,
      streaming: false,
      visibility: "synthetic",
      sourceThreadId: threadId,
      createdAt,
      updatedAt: createdAt,
    },
  };
}

const answerMessageIdsOf = (feed: ReadonlyArray<ThreadFeedEntry>): ReadonlySet<string> =>
  new Set(
    feed.flatMap((entry) =>
      entry.type === "message" && entry.message.id.startsWith("async-answer:")
        ? [entry.message.id]
        : [],
    ),
  );

function toPeerScanEntries(feed: ReadonlyArray<ThreadFeedEntry>): NukoPeerScanEntry[] {
  const result: NukoPeerScanEntry[] = [];
  const answers = nukoCardAnswerScan(answerMessageIdsOf(feed));
  for (const entry of feed) {
    answers.release(result, entry.createdAt);
    if (entry.type === "message") {
      const { message } = entry;
      if (message.role === "user") {
        const sender = { ...message, createdBy: message.createdBy ?? "user" };
        const presentation = resolveUserMessagePresentation(sender);
        const projectedUser =
          message.projectedItem?.item.type === "user_message"
            ? message.projectedItem.item
            : undefined;
        result.push({
          kind: "user",
          id: entry.id,
          messageId: message.id,
          runId: message.runId ?? null,
          text: presentation.text,
          createdAt: entry.createdAt,
          createdBy: sender.createdBy,
          creationSource: message.creationSource,
          idleCompaction: message.idleCompaction,
          scheduledTaskId: message.scheduledTaskId,
          senderThreadId: message.senderThreadId,
          linkedSender: message.linkedSender,
          nukoBotGroup: projectedUser?.nukoBotGroup,
          inputIntent: message.inputIntent,
        });
      } else if (message.role === "assistant") {
        const item = message.projectedItem?.item;
        const reply = item?.type === "assistant_message" ? item : undefined;
        result.push({
          kind: "assistant",
          id: entry.id,
          runId: message.runId ?? null,
          text: message.text,
          createdAt: entry.createdAt,
          streaming: message.streaming,
          status: item?.status,
          phase: reply?.phase,
          delivery: reply?.delivery,
        });
      }
      continue;
    }
    if (entry.type === "thinking") continue;
    if (entry.type === "activity-group") {
      let sawWork = false;
      for (const activity of entry.activities) {
        const item = activity.projectedItem.item;
        answers.release(result, activity.createdAt);
        const card = nukoAnsweredCard(
          item,
          activity.runId ?? item.runId ?? null,
          activity.createdAt,
          activity.nukoAnswerQueued,
        );
        if (card !== null) {
          answers.add(result, card);
          continue;
        }
        if (item.type === "notification" && item.source?.kind === "nuko_bot_group") {
          result.push({
            kind: "group-passive",
            id: `nuko-group:${activity.id}`,
            groupId: item.source.groupId,
            groupName: item.source.groupName,
            sender: item.source.sender,
            members: item.source.members,
            text: item.detail ?? item.summary ?? "",
            createdAt: activity.createdAt,
          });
          continue;
        }
        const action = nukoBotActionOf(item);
        if (action?.kind === "handoff") {
          result.push({
            kind: "handoff",
            id: `nuko-action:${activity.id}`,
            runId: activity.runId ?? item.runId ?? null,
            threadId: action.threadId,
            environmentId: action.environmentId,
            name: action.name,
            text: nukoOutboundHandoffText(item, action.text),
            createdAt: activity.createdAt,
          });
        } else if (action?.kind === "group_message") {
          result.push({
            kind: "group-outbound",
            id: `nuko-action:${activity.id}`,
            runId: activity.runId ?? item.runId ?? null,
            groupId: action.groupId,
            groupName: action.groupName,
            members: action.members,
            text: nukoOutboundHandoffText(item, action.text),
            createdAt: activity.createdAt,
          });
        } else if (item.type !== "reasoning") {
          sawWork = true;
        }
      }
      if (sawWork) result.push({ kind: "work", runId: entry.runId ?? null });
      continue;
    }
    if (entry.type === "sent-message") {
      result.push({ kind: "sent-to-user", runId: entry.runId ?? null });
      continue;
    }
    const workRunId =
      entry.type === "html-render" || entry.type === "mcp-app" ? (entry.runId ?? null) : null;
    result.push({ kind: "work", runId: workRunId });
  }
  answers.release(result);
  return result;
}

/**
 * Extracts all Bot-to-Bot / peer conversations from a Bot's mobile feed so the Bot-to-Bot sheet
 * shows the exact messages moved out of the owner's main chat.
 */
export function deriveBotPeerConversations(
  feed: ReadonlyArray<ThreadFeedEntry>,
  options: {
    readonly latestRun: ThreadFeedLatestRun | null;
    readonly homeEnvironmentId?: EnvironmentId | undefined;
    readonly chatRunIds?: ReadonlySet<string> | undefined;
  },
): ReadonlyArray<NukoPeerConversation> {
  const running =
    threadFeedRunIsUnsettled(options.latestRun) && options.latestRun.turnEnded !== true;
  const activeRunId = running ? (options.latestRun?.runId ?? null) : null;
  return nukoExtractPeerChat(toPeerScanEntries(feed), {
    activeRunId,
    homeEnvironmentId: options.homeEnvironmentId,
    knownHumanChatRunIds: options.chatRunIds,
  }).conversations;
}

function isQuietBackgroundGroup(group: ActivityGroup, chatRunIds: ReadonlySet<string>): boolean {
  if (group.activities.length !== 1) return false;
  const activity = group.activities[0]!;
  const runId = activity.runId ?? activity.projectedItem.item.runId;
  if (runId == null || chatRunIds.has(runId)) return false;
  const action = nukoBotActionOf(activity.projectedItem.item);
  if (action === null) return false;
  return action.kind === "memory" && action.saveId === undefined;
}

/**
 * A Bot's chat: your messages, its replies to them, what it sends you with `send_to_user`, what it
 * asks or what fails, and one line for each thing it did that you would otherwise ask about. Turns a wake or routine starts stay private, as does the setup prompt
 * opening a greeting-less Bot. Keep one deriver per feed: unchanged rows keep their identity,
 * which the list's row memoization relies on.
 */
export function createBotFeedDeriver() {
  let greetingRow: Extract<ThreadFeedEntry, { readonly type: "message" }> | null = null;
  let presenceRow: BotPresenceFeedEntry | null = null;

  const groups = new WeakMap<ActivityGroup, ReadonlyArray<ActivityGroup>>();
  const devGroups = new WeakMap<ActivityGroup, ReadonlyArray<ActivityGroup>>();

  /**
   * The group's activities the chat shows. Each thing the Bot did (a routine, a hand-off, a worker,
   * a memory, a suggestion) is a group of its own, so it draws as its own line.
   */
  const filterGroup = (
    group: ActivityGroup,
    developerView: boolean,
  ): ReadonlyArray<ActivityGroup> => {
    const cache = developerView ? devGroups : groups;
    const cached = cache.get(group);
    if (cached !== undefined) return cached;
    const next: ActivityGroup[] = [];
    let kept: ThreadFeedActivity[] = [];
    const flush = () => {
      if (kept.length === 0) return;
      const first = next.length === 0;
      // Its neighbors are hidden, so a kept group never continues another work log.
      next.push(
        first && kept.length === group.activities.length && !group.continuesWorkLog
          ? group
          : {
              type: "activity-group",
              id: first ? group.id : `${group.id}:${kept[0]!.id}`,
              createdAt: kept[0]!.createdAt,
              runId: group.runId,
              activities: kept,
            },
      );
      kept = [];
    };
    for (const activity of group.activities) {
      const item = activity.projectedItem.item;
      if (item.type === "notification" && item.source?.kind === "nuko_bot_group") {
        flush();
        next.push({
          type: "activity-group",
          id: `nuko-group:${activity.id}`,
          createdAt: activity.createdAt,
          runId: group.runId,
          activities: [activity],
        });
      } else if (nukoBotActionOf(item) !== null) {
        flush();
        next.push({
          type: "activity-group",
          id: `nuko-action:${activity.id}`,
          createdAt: activity.createdAt,
          runId: group.runId,
          activities: [activity],
        });
      } else if (botShowsActivity(activity)) {
        kept.push(activity);
      } else if (developerView && (item.type === "notification" || item.type === "compaction")) {
        flush();
        const devGroup: TaggedRow<ActivityGroup> = {
          type: "activity-group",
          id: `nuko-sys:${activity.id}`,
          createdAt: activity.createdAt,
          runId: group.runId,
          activities: [activity],
          nukoSystemActivity: item.type === "compaction" ? "compaction" : "system-notification",
        };
        next.push(devGroup);
      }
    }
    flush();
    cache.set(group, next);
    return next;
  };

  const sentRows = new WeakMap<SentMessageEntry, MessageEntry>();
  const foldedCardAnswerRows = new WeakMap<MessageEntry, MessageEntry>();
  const systemMessageRows = new WeakMap<MessageEntry, MessageEntry>();
  const systemGroupRows = new WeakMap<ActivityGroup, ActivityGroup>();
  const routineRows = new Map<string, MessageEntry>();
  const peerRows = new Map<string, MessageEntry>();

  const tagSystemMessage = (entry: MessageEntry, kind: BotSystemActivityKind): MessageEntry => {
    const cached = systemMessageRows.get(entry);
    if (cached !== undefined && nukoSystemActivityOf(cached) === kind) return cached;
    const row: TaggedRow<MessageEntry> = { ...entry, nukoSystemActivity: kind };
    systemMessageRows.set(entry, row);
    return row;
  };

  const tagSystemGroup = (group: ActivityGroup, kind: BotSystemActivityKind): ActivityGroup => {
    const cached = systemGroupRows.get(group);
    if (cached !== undefined && nukoSystemActivityOf(cached) === kind) return cached;
    const row: TaggedRow<ActivityGroup> = { ...group, nukoSystemActivity: kind };
    systemGroupRows.set(group, row);
    return row;
  };

  const peerRow = (marker: NukoPeerChatMarker, threadId: ThreadId): MessageEntry => {
    const cached = peerRows.get(marker.id);
    const cachedMarker = cached === undefined ? null : nukoPeerChatOf(cached.message);
    if (
      cached !== undefined &&
      cachedMarker !== null &&
      nukoSamePeerChatMarker(cachedMarker, marker)
    ) {
      return cached;
    }
    const row = botMessage(MessageId.make(marker.id), threadId, "", marker.createdAt, null);
    peerChats.set(row.message, marker);
    peerRows.set(marker.id, row);
    return row;
  };

  const foldedCardAnswerRow = (entry: MessageEntry): MessageEntry => {
    let row = foldedCardAnswerRows.get(entry);
    if (row === undefined) {
      row = { ...entry, message: nukoMarkFoldedCardAnswerMessage({ ...entry.message }) };
      foldedCardAnswerRows.set(entry, row);
    }
    return row;
  };

  /** The row for a routine's line, kept while its runs stay the same. */
  const routineRow = (line: NukoRoutineRun, prompt: MessageEntry, threadId: ThreadId) => {
    const cached = routineRows.get(line.id);
    const cachedLine = cached === undefined ? null : nukoRoutineRunOf(cached.message);
    if (
      cached !== undefined &&
      cachedLine?.runs === line.runs &&
      cachedLine.lastRunAt === line.lastRunAt
    ) {
      return cached;
    }
    const base = botMessage(
      MessageId.make(`nuko-routine-run:${line.id}`),
      threadId,
      "",
      line.createdAt,
      null,
    );
    // The latest run's item, so the list's history paging still finds where this line sits,
    // without the prompt's session and model dividers.
    const projectedItem = prompt.message.projectedItem;
    const item =
      projectedItem?.item.type === "user_message"
        ? (({ freshContext: _fresh, modelSwitch: _switch, ...rest }) => rest)(projectedItem.item)
        : projectedItem?.item;
    const row =
      projectedItem === undefined || item === undefined
        ? base
        : { ...base, message: { ...base.message, projectedItem: { ...projectedItem, item } } };
    routineRuns.set(row.message, line);
    routineRows.set(line.id, row);
    return row;
  };

  const greeting = (input: BotGreeting) => {
    if (
      greetingRow === null ||
      greetingRow.message.text !== input.text ||
      greetingRow.createdAt !== input.createdAt ||
      greetingRow.message.sourceThreadId !== input.threadId
    ) {
      greetingRow = botMessage(
        MessageId.make("bot-greeting"),
        input.threadId,
        input.text,
        input.createdAt,
        null,
      );
    }
    return greetingRow;
  };

  const sent = (entry: SentMessageEntry, threadId: ThreadId) => {
    let row = sentRows.get(entry);
    if (row === undefined) {
      row = botMessage(
        // The tool item's id, as on web, so a quote of the bubble finds it again.
        nukoSentMessageItemId(entry.id, threadId) ?? MessageId.make(entry.id),
        threadId,
        entry.text,
        entry.createdAt,
        entry.runId,
      );
      // nuko: the bubble of the chat's own message reports when it is seen.
      if (nukoSentMessageItemId(entry.id, threadId) !== null) nukoMarkSentMessage(row.message);
      sentRows.set(entry, row);
    }
    return row;
  };

  return (
    feed: ReadonlyArray<ThreadFeedEntry>,
    input: BotFeedInput,
    resolve: M = mSource,
  ): {
    readonly rows: ReadonlyArray<ThreadFeedEntry>;
    readonly presence: BotPresenceFeedEntry;
  } => {
    const first = feed.find(
      (entry): entry is MessageEntry => entry.type === "message" && entry.message.role === "user",
    );
    const setupPromptId =
      input.greeting === null &&
      first &&
      !isBotPeerMessage(first.message) &&
      nukoMaybeSetupPrompt(first.message)
        ? first.id
        : undefined;
    const running = threadFeedRunIsUnsettled(input.latestRun) && input.latestRun.turnEnded !== true;
    const activeRunId = running ? (input.latestRun?.runId ?? null) : null;
    // Turns the user did not start or join answer only through `send_to_user`.
    const chatRunIds = new Set<string>(input.chatRunIds);
    const answerMessageIds = answerMessageIdsOf(feed);
    const cardAnswerJoinsRun = (activity: ThreadFeedActivity) => {
      const item = activity.projectedItem.item;
      return (
        item.type === "user_input_request" &&
        item.questionAnswer !== undefined &&
        nukoCardAnswerJoinsRun(
          {
            requestId: item.questionAnswer.requestId,
            responseMode: item.responseMode,
            answerQueued: activity.nukoAnswerQueued,
          },
          answerMessageIds,
        )
      );
    };
    for (const entry of feed) {
      if (entry.type === "activity-group") {
        for (const activity of entry.activities) {
          const item = activity.projectedItem.item;
          if (cardAnswerJoinsRun(activity)) {
            const answerRunId = activity.runId ?? item.runId;
            if (answerRunId) chatRunIds.add(answerRunId);
          }
        }
        continue;
      }
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      const sender = { ...entry.message, createdBy: entry.message.createdBy ?? "user" };
      if (entry.message.runId && (entry.id === setupPromptId || isBotChatReplyInput(sender))) {
        chatRunIds.add(entry.message.runId);
      }
    }
    const developerView = input.developerView === true;
    const peer = nukoExtractPeerChat(toPeerScanEntries(feed), {
      activeRunId,
      finalAnswerOnlyRunIds: input.finalAnswerOnlyRunIds,
      homeEnvironmentId: input.homeEnvironmentId,
      knownHumanChatRunIds: input.chatRunIds,
      setupPromptId,
    });
    // nuko: a card already displays the question, selected option(s), and any typed answer; fold
    // its delivery user message whenever its card is drawn in this thread (in-feed or earlier).
    const drawnQuestionIds = new Set<string>(input.asksInChat ? [] : input.foldedQuestionIds);
    const lastAnswerIds = new Map<string | null, string>();
    for (const entry of feed) {
      if (entry.type === "message")
        lastAnswerIds.set(nukoQuestionAnswerQuestionId(entry.message.id), entry.message.id);
      if (input.asksInChat || entry.type !== "activity-group") continue;
      for (const activity of entry.activities) {
        const action = nukoBotActionOf(activity.projectedItem.item);
        if (action?.kind === "question") drawnQuestionIds.add(action.questionId);
      }
    }
    const rows: ThreadFeedEntry[] = input.greeting === null ? [] : [greeting(input.greeting)];
    const humanJoinedRuns = new Set<string>(input.chatRunIds);
    const humanSeenInWindow = new Set<string>();
    // nuko: each routine line by the prompt that stands for it until the rows are done.
    const routineLines = new Map<ThreadFeedEntry, NukoRoutineRun>();
    const peerGap = createPeerGapBuffer();
    const flushPeerMarkers = () => {
      for (const marker of peerGap.flush()) {
        rows.push(peerRow(marker, input.threadId));
      }
    };
    for (const entry of feed) {
      if (entry.id === setupPromptId) {
        if (entry.type === "message" && entry.message.runId) {
          humanSeenInWindow.add(entry.message.runId);
          humanJoinedRuns.add(entry.message.runId);
        }
        if (!developerView || entry.type !== "message") continue;
        flushPeerMarkers();
        rows.push(tagSystemMessage(entry, "setup-prompt"));
        continue;
      }
      const directPeerMsg = peer.entryPeerMessage.get(entry.id);
      if (directPeerMsg !== undefined) {
        peerGap.add(directPeerMsg);
        continue;
      }
      if (entry.type === "message") {
        const { message } = entry;
        if (message.role === "user") {
          if (message.scheduledTaskId !== undefined) {
            if (message.runId && !humanSeenInWindow.has(message.runId)) {
              humanJoinedRuns.delete(message.runId);
            }
            flushPeerMarkers();
            if (developerView) {
              rows.push(tagSystemMessage(entry, "routine-prompt"));
            } else {
              // nuko: a routine's prompt is written for the Bot; the chat says only that it ran.
              const last = rows.at(-1);
              const { line, merged } = nukoRoutineRunLine(
                last === undefined ? null : (routineLines.get(last) ?? null),
                { id: entry.id, createdAt: entry.createdAt, taskId: message.scheduledTaskId },
              );
              if (merged) rows.pop();
              routineLines.set(entry, line);
              rows.push(entry);
            }
            continue;
          }
          const sender = { ...message, createdBy: message.createdBy ?? "user" };
          const systemKind = botSystemMessageKind(sender);
          if (systemKind !== null) {
            const continuesHumanChat =
              Boolean(message.runId && chatRunIds.has(message.runId)) &&
              ((message.id.startsWith("message:restart-continuation:") &&
                !isBotRestartBackgroundWorkNoticeMessage(message)) ||
                systemKind === "limit-resume" ||
                systemKind === "backup-continuation");
            if (message.runId && !humanSeenInWindow.has(message.runId) && !continuesHumanChat) {
              humanJoinedRuns.delete(message.runId);
            }
            if (!developerView) continue;
            flushPeerMarkers();
            rows.push(tagSystemMessage(entry, systemKind));
            continue;
          }
          if (message.runId && isBotChatMessage(sender)) {
            humanSeenInWindow.add(message.runId);
            humanJoinedRuns.add(message.runId);
          }
          const answerQuestionId = nukoQuestionAnswerQuestionId(message.id);
          const sentAgain = input.asksInChat && lastAnswerIds.get(answerQuestionId) !== message.id;
          if (answerQuestionId !== null && (drawnQuestionIds.has(answerQuestionId) || sentAgain)) {
            const item = message.projectedItem?.item;
            const hasDivider =
              item?.type === "user_message" &&
              (item.modelSwitch !== undefined || item.freshContext === true);
            if (hasDivider) {
              flushPeerMarkers();
              rows.push(foldedCardAnswerRow(entry));
            }
            continue;
          }
        }
        const isHumanChatRun = Boolean(message.runId && chatRunIds.has(message.runId));
        const isHumanTurnReply = Boolean(message.runId && humanJoinedRuns.has(message.runId));
        if (
          message.role === "assistant" &&
          (!isHumanChatRun ||
            !(
              peer.humanAnsweredReplyIds.has(message.id) ||
              (peer.humanFinalReplyIds.has(message.id) && message.runId !== activeRunId)
            ))
        ) {
          // Never label an in-flight or intermediate reply to a human prompt as background activity,
          // while still surfacing background replies emitted before a human steer joined the run.
          if (!developerView || isHumanTurnReply || message.text.trim() === "") continue;
          flushPeerMarkers();
          rows.push(tagSystemMessage(entry, "system-reply"));
          continue;
        }
        flushPeerMarkers();
        rows.push(entry);
      } else if (entry.type === "sent-message") {
        flushPeerMarkers();
        rows.push(sent(entry, input.threadId));
      } else if (entry.type === "activity-group") {
        for (const activity of entry.activities) {
          const item = activity.projectedItem.item;
          if (item.type === "user_input_request" && item.questionAnswer !== undefined) {
            const answerRunId = activity.runId ?? item.runId;
            if (answerRunId && cardAnswerJoinsRun(activity)) {
              humanSeenInWindow.add(answerRunId);
              humanJoinedRuns.add(answerRunId);
            }
          } else if (item.type === "notification" && item.source?.kind !== "nuko_bot_group") {
            const wakeRunId = activity.runId ?? item.runId;
            const isRestartContinuationNotice =
              Boolean(wakeRunId && chatRunIds.has(wakeRunId)) &&
              isRestartContinuationTurnItemId(String(item.id)) &&
              !isBotRestartBackgroundWorkNoticeMessage({
                text: item.detail ?? undefined,
                notification: { summary: item.summary },
              });
            if (wakeRunId && !humanSeenInWindow.has(wakeRunId) && !isRestartContinuationNotice) {
              humanJoinedRuns.delete(wakeRunId);
            }
          }
        }
        for (const group of filterGroup(entry, developerView)) {
          const groupPeerMsg = peer.entryPeerMessage.get(group.id);
          if (groupPeerMsg !== undefined) {
            peerGap.add(groupPeerMsg);
            continue;
          }
          const quietBackground = isQuietBackgroundGroup(group, chatRunIds);
          if (quietBackground && !developerView) continue;
          flushPeerMarkers();
          rows.push(
            quietBackground && developerView ? tagSystemGroup(group, "background-activity") : group,
          );
        }
      } else if (entry.type === "html-render" || entry.type === "mcp-app") {
        flushPeerMarkers();
        rows.push(entry);
      }
    }
    flushPeerMarkers();
    for (const [index, row] of rows.entries()) {
      const line = routineLines.get(row);
      if (line !== undefined && row.type === "message") {
        rows[index] = routineRow(line, row, input.threadId);
      }
    }
    markTimeGroups(rows); // nuko: the chat's time separators
    // A private turn tells the user nothing, so its row stays idle; the header shows it busy.
    const chatRunId =
      activeRunId !== null &&
      chatRunIds.has(activeRunId) &&
      (humanSeenInWindow.has(activeRunId) || input.finalAnswerOnlyRunIds?.has(activeRunId) !== true)
        ? activeRunId
        : null;
    const steps = chatRunId === null ? [] : runSteps(feed, chatRunId, resolve); // nuko: the step list
    const presence = nukoBotPresence({
      running: chatRunId !== null,
      failed: !running && input.latestRun?.status === "failed",
      awaitingUser: input.awaitingUser,
      replying: chatRunId !== null && replyIsStreaming(feed, chatRunId),
      progressLine: chatRunId === null ? undefined : progressLine(feed, chatRunId),
      tools: chatRunId === null ? [] : runSteps(feed, chatRunId, resolve, true),
      sentToUser: feed.some(
        (entry) =>
          (entry.type === "sent-message" || entry.type === "html-render") &&
          entry.runId === chatRunId,
      ),
    });
    const createdAt =
      (chatRunId === null ? undefined : input.latestRun?.startedAt) ?? feed.at(-1)?.createdAt ?? "";
    const turnStart =
      chatRunId === null ? null : findTurnStart(feed, chatRunId, input.latestRun?.userMessageId);
    const turnStartUnloaded = turnStart !== null && !turnStart.loaded;
    const turnStartOrdinal = turnStart?.loaded === true ? turnStart.ordinal : undefined;
    if (
      presenceRow === null ||
      presenceRow.createdAt !== createdAt ||
      !nukoSameBotPresence(presenceRow.presence, presence) ||
      !nukoSameBotSteps(presenceRow.steps ?? [], steps) ||
      (presenceRow.turnStartUnloaded === true) !== turnStartUnloaded ||
      presenceRow.turnStartOrdinal !== turnStartOrdinal
    ) {
      presenceRow = {
        type: "bot-presence",
        id: "bot-presence",
        createdAt,
        presence,
        ...(steps.length === 0 ? {} : { steps }),
        ...(turnStartUnloaded ? { turnStartUnloaded: true as const } : {}),
        ...(turnStartOrdinal === undefined ? {} : { turnStartOrdinal }),
      };
    }
    return { rows, presence: presenceRow };
  };
}

/** The thing a Bot did that a chat row stands for, when the row is one of those lines. */
export function nukoBotFeedAction(entry: ThreadFeedEntry): NukoBotAction | null {
  if (entry.type !== "activity-group" || entry.activities.length !== 1) return null;
  return nukoBotActionOf(entry.activities[0]!.projectedItem.item);
}

/**
 * Whether the feed measures this row instead of giving it a tool row's fixed height: only a Bot's
 * own chat draws these rows as cards, so every other thread keeps its fixed heights.
 */
export function nukoBotRowIsMeasured(bot: object | null, entry: ThreadFeedEntry): boolean {
  return bot !== null && nukoBotFeedAction(entry) !== null;
}
