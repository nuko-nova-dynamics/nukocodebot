import { nukoOpensTimeGap } from "@t3tools/client-runtime/nuko/bot-chat-times";
import {
  isBotChatMessage,
  MessageId,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import { nukoBotActionOf, type NukoBotAction } from "@t3tools/shared/nuko/chatEvent";

import {
  threadFeedRunIsUnsettled,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "../../lib/threadActivity";
import { nukoMarkSentMessage, nukoSentMessageItemId } from "../nuko/chat/sentMessageId";

/** One row at the end of a running Bot's chat, in place of its tools and progress. */
export interface BotTypingFeedEntry {
  readonly type: "bot-typing";
  readonly id: "bot-typing";
  readonly createdAt: string;
  /** The last line of the running turn's latest progress message. */
  readonly detail?: string;
}

// nuko: whether each message of a Bot's chat opens a group under its own time, by message id.
// Kept beside the rows, so the feed's row type stays upstream's.
const opensTimeGroup = new Map<string, boolean>();

function markTimeGroups(rows: ReadonlyArray<ThreadFeedEntry>) {
  let previousAt: string | null = null;
  for (const row of rows) {
    if (row.type !== "message") continue;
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
  readonly latestRun: ThreadFeedLatestRun | null;
  /** The Bot waits on the user's approval or answer, so it is not typing. */
  readonly awaitingUser: boolean;
  readonly greeting: BotGreeting | null;
  /** `botChatRunIds` of the thread, which reach above the loaded rows. */
  readonly chatRunIds?: ReadonlySet<string>;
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
  if (item.type !== "error") return false;
  if (item.status === "failed") return true;
  // A usage limit still being waited out shows on its recovery card instead.
  return (
    item.retry === undefined &&
    !(item.failure.class === "usage_limit" && item.status !== "completed")
  );
}

/** The last assistant message with text in each response: models often end on an empty one after tools. */
function finalReplyIds(feed: ReadonlyArray<ThreadFeedEntry>): ReadonlySet<string> {
  const lastByResponse = new Map<string, string>();
  let unkeyedResponse = 0;
  for (const entry of feed) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "user") {
      unkeyedResponse += 1;
      continue;
    }
    if (entry.message.text.trim() === "") continue;
    const key = entry.message.runId ? `run:${entry.message.runId}` : `unkeyed:${unkeyedResponse}`;
    lastByResponse.set(key, entry.message.id);
  }
  return new Set(lastByResponse.values());
}

function progressLine(
  feed: ReadonlyArray<ThreadFeedEntry>,
  activeRunId: string | null,
): string | undefined {
  const progress = feed.findLast(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.runId === activeRunId &&
      entry.message.text.trim() !== "",
  );
  if (progress?.type !== "message") return undefined;
  return progress.message.text
    .trim()
    .split("\n")
    .findLast((line) => line.trim() !== "")
    ?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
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

/**
 * A Bot's chat: your messages, its replies to them, what it sends you with `send_to_user`, what it
 * asks or what fails, and one line for each thing it did that you would otherwise ask about. Turns a wake or routine starts stay private, as does the setup prompt
 * opening a greeting-less Bot. Keep one deriver per feed: unchanged rows keep their identity,
 * which the list's row memoization relies on.
 */
export function createBotFeedDeriver() {
  let greetingRow: Extract<ThreadFeedEntry, { readonly type: "message" }> | null = null;
  let typingRow: BotTypingFeedEntry | null = null;

  const groups = new WeakMap<ActivityGroup, ReadonlyArray<ActivityGroup>>();

  /**
   * The group's activities the chat shows. Each thing the Bot did (a routine, a hand-off, a worker,
   * a memory, a suggestion) is a group of its own, so it draws as its own line.
   */
  const filterGroup = (group: ActivityGroup): ReadonlyArray<ActivityGroup> => {
    const cached = groups.get(group);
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
      if (nukoBotActionOf(activity.projectedItem.item) !== null) {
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
      }
    }
    flush();
    groups.set(group, next);
    return next;
  };

  const sentRows = new WeakMap<SentMessageEntry, MessageEntry>();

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
  ): {
    readonly rows: ReadonlyArray<ThreadFeedEntry>;
    readonly typing: BotTypingFeedEntry | null;
  } => {
    const setupPromptId =
      input.greeting === null
        ? feed.find((entry) => entry.type === "message" && entry.message.role === "user")?.id
        : undefined;
    const running = threadFeedRunIsUnsettled(input.latestRun) && input.latestRun.turnEnded !== true;
    const activeRunId = running ? (input.latestRun?.runId ?? null) : null;
    const replies = finalReplyIds(feed);
    // Turns the user did not start or join answer only through `send_to_user`.
    const chatRunIds = new Set<string>(input.chatRunIds);
    for (const entry of feed) {
      if (entry.type !== "message" || entry.message.role !== "user" || !entry.message.runId)
        continue;
      const sender = { ...entry.message, createdBy: entry.message.createdBy ?? "user" };
      if (entry.id === setupPromptId || isBotChatMessage(sender)) {
        chatRunIds.add(entry.message.runId);
      }
    }
    const rows: ThreadFeedEntry[] = input.greeting === null ? [] : [greeting(input.greeting)];
    for (const entry of feed) {
      if (entry.id === setupPromptId) continue;
      if (entry.type === "message") {
        const { message } = entry;
        if (message.role === "user" && message.scheduledTaskId !== undefined) continue;
        if (
          message.role === "assistant" &&
          (!replies.has(message.id) ||
            message.runId === activeRunId ||
            !message.runId ||
            !chatRunIds.has(message.runId))
        )
          continue;
        rows.push(entry);
      } else if (entry.type === "sent-message") {
        rows.push(sent(entry, input.threadId));
      } else if (entry.type === "activity-group") {
        rows.push(...filterGroup(entry));
      } else if (entry.type === "html-render" || entry.type === "mcp-app") {
        rows.push(entry);
      }
    }
    markTimeGroups(rows); // nuko: the chat's time separators
    // A private turn types nothing to the user; the avatar still shows the Bot thinking.
    if (!running || input.awaitingUser || activeRunId === null || !chatRunIds.has(activeRunId)) {
      return { rows, typing: null };
    }
    const detail = progressLine(feed, activeRunId);
    const createdAt = input.latestRun?.startedAt ?? feed.at(-1)?.createdAt ?? "";
    if (typingRow === null || typingRow.detail !== detail || typingRow.createdAt !== createdAt) {
      typingRow = {
        type: "bot-typing",
        id: "bot-typing",
        createdAt,
        ...(detail === undefined ? {} : { detail }),
      };
    }
    return { rows, typing: typingRow };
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
