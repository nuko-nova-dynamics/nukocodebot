import { isBotChatMessage, MessageId } from "@t3tools/contracts";
import {
  nukoMarkFoldedCardAnswerMessage,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards"; // nuko:
import { nukoBotActionOf } from "@t3tools/shared/nuko/chatEvent"; // nuko:

import type { TimelineEntry } from "../../session-logic";
import {
  deriveUnsettledRunId,
  groupOwnUserMessages,
  type MessagesTimelineRow,
  type MessagesTimelineRowsInput,
} from "../chat/MessagesTimeline.logic";
import { nukoMarkTimeGaps } from "~/nuko/botUi/botChatTimes.logic"; // nuko:
import { nukoBotActionEventRow } from "~/nuko/botUi/botActions.logic"; // nuko:
import { nukoMarkSentMessageRow } from "~/nuko/botUi/sentMessageRows.logic"; // nuko:
import { nukoBotRunSteps } from "~/nuko/botUi/botSteps.logic"; // nuko:
import { nukoAddRoutineRun } from "~/nuko/botUi/routineRunRows.logic"; // nuko:
import {
  nukoBotPresence,
  nukoBotReplies,
  nukoMessageTurnItemId,
  nukoMaybeSetupPrompt,
} from "@t3tools/client-runtime/nuko/bot-transcript"; // nuko:

export type BotTimelineRowsInput = Pick<
  MessagesTimelineRowsInput,
  "timelineEntries" | "latestRun" | "runningRunId" | "isWorking" | "pendingApprovalRequestIds"
>;

/**
 * A Bot's thread reads as a chat: your messages, its replies to them, what it sends you with
 * `send_to_user`, what it asks or what fails, and one line for each thing it did that you would
 * otherwise ask about. Its progress, other tools, wakes and routine turns stay out; one presence
 * row closes the chat.
 */
const EMPTY_RUN_IDS: ReadonlySet<string> = new Set();

/** Initial number of visible Bot chat rows rendered on open or return-to-bottom. */
export const BOT_TIMELINE_WINDOW_SIZE = 40;
/** Number of buffered Bot chat rows revealed per scroll-up step before fetching older server pages. */
export const BOT_TIMELINE_WINDOW_STEP = 40;
const BOT_WINDOW_TARGET_LEAD_ROWS = 5;

export interface BotTimelineWindowResult {
  readonly rows: MessagesTimelineRow[];
  readonly hiddenCount: number;
}

/**
 * Slices a Bot chat's derived rows to its recent window so infinite threads stay O(N) on open and
 * return. Automatically expands upward when a restored scroll row, Find match, or citation target
 * lies earlier in the already-loaded rows.
 */
export function windowBotTimelineRows(
  rows: MessagesTimelineRow[],
  options: {
    readonly visibleCount: number;
    readonly requiredRowIds?: ReadonlySet<string> | undefined;
  },
): BotTimelineWindowResult {
  const count = Math.max(BOT_TIMELINE_WINDOW_SIZE, options.visibleCount);
  let start = Math.max(0, rows.length - count);
  if (start > 0 && options.requiredRowIds && options.requiredRowIds.size > 0) {
    const searchLimit = Math.min(rows.length, start + BOT_WINDOW_TARGET_LEAD_ROWS);
    for (let index = 0; index < searchLimit; index += 1) {
      const row = rows[index]!;
      const messageId = row.kind === "message" ? row.message.id : null;
      if (
        options.requiredRowIds.has(row.id) ||
        (messageId !== null && options.requiredRowIds.has(messageId))
      ) {
        start = Math.max(0, index - BOT_WINDOW_TARGET_LEAD_ROWS);
        break;
      }
    }
  }
  if (start === 0) {
    return { rows, hiddenCount: 0 };
  }
  return { rows: rows.slice(start), hiddenCount: start };
}

/** The Bot's opening line, shown before the user's first message; no turn ever wrote it. */
export interface BotGreeting {
  readonly text: string;
  readonly createdAt: string;
}

/**
 * A Bot opens either with its greeting or with the server's setup prompt as its first message;
 * the prompt is written for the Bot, so the user never sees it.
 */
export function deriveBotTimelineRows(
  input: BotTimelineRowsInput,
  greeting: BotGreeting | null = null,
  /** `botChatRunIds` of the thread, which reach above the loaded rows. */
  knownChatRunIds: ReadonlySet<string> = EMPTY_RUN_IDS,
  /** Question ids whose drawn card lies outside the loaded history window. */
  knownFoldedQuestionIds: ReadonlySet<string> = EMPTY_RUN_IDS,
  /** Scopes synthetic greeting/presence row keys per Bot so thread switches never collide in LegendList. */
  threadId?: string,
  /** Suppresses rendering the greeting row when earlier history is still unloaded, without changing setup-prompt classification. */
  suppressGreetingRow = false,
): MessagesTimelineRow[] {
  const running = input.isWorking && input.latestRun?.turnEnded !== true;
  const activeRunId = running
    ? deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null)
    : null;
  const rules = botChatRules(
    input.timelineEntries.flatMap((entry): BotChatEntry[] => {
      if (entry.kind === "message") {
        const item = entry.projectedItem?.item;
        const reply = item?.type === "assistant_message" ? item : undefined;
        return [
          {
            ...chatSender(entry.message),
            status: item?.status,
            phase: reply?.phase,
            delivery: reply?.delivery,
          },
        ];
      }
      const quiet =
        entry.kind === "work" &&
        (entry.entry.itemType === "reasoning" || entry.entry.itemType === "todo_list");
      return quiet ? [] : [{ role: "work" }];
    }),
    greeting !== null,
    knownChatRunIds,
  );
  const { setupPromptId, chatRunIds } = rules;
  // nuko: a card already displays the question, selected option(s), and any typed answer; fold
  // its delivery user message whenever its card is drawn in this thread (in-window or earlier).
  const drawnQuestionIds = new Set<string>(knownFoldedQuestionIds);
  for (const entry of input.timelineEntries) {
    const item =
      entry.kind === "work"
        ? entry.entry.projectedItem?.item
        : entry.kind === "event"
          ? entry.projectedItem.item
          : undefined;
    const action = item === undefined ? null : nukoBotActionOf(item);
    if (action?.kind === "question") drawnQuestionIds.add(action.questionId);
  }
  const rows: MessagesTimelineRow[] =
    greeting === null || suppressGreetingRow ? [] : [greetingRow(greeting, threadId)];
  for (const entry of input.timelineEntries) {
    if (entry.id === setupPromptId) continue;
    if (entry.kind === "message" && entry.message.role === "user") {
      if (entry.message.scheduledTaskId !== undefined) {
        // nuko: a routine's prompt is written for the Bot; the chat says only that it ran.
        nukoAddRoutineRun(rows, entry.id, entry.createdAt, entry.message.scheduledTaskId);
        continue;
      }
      const answerQuestionId = nukoQuestionAnswerQuestionId(entry.message.id);
      if (answerQuestionId !== null && drawnQuestionIds.has(answerQuestionId)) {
        const item = entry.projectedItem?.item;
        const hasDivider =
          item?.type === "user_message" &&
          (item.modelSwitch !== undefined || item.freshContext === true);
        if (!hasDivider) continue;
        const row = botRow(entry, rules, activeRunId, input.pendingApprovalRequestIds);
        if (row?.kind === "message") {
          rows.push({
            ...row,
            message: nukoMarkFoldedCardAnswerMessage({ ...row.message }),
          });
        }
        continue;
      }
    }
    const row = botRow(entry, rules, activeRunId, input.pendingApprovalRequestIds);
    if (row !== null) rows.push(row);
  }
  // nuko: the Bot's presence row sits under its latest message whether it runs or not. A private
  // turn tells the user nothing, so its row stays idle; the header avatar still shows it busy.
  const chatRunId =
    running && activeRunId !== null && chatRunIds.has(activeRunId) ? activeRunId : null;
  const steps = chatRunId === null ? [] : nukoBotRunSteps(input.timelineEntries, chatRunId);
  const turnStart =
    chatRunId === null
      ? null
      : findTurnStart(input.timelineEntries, chatRunId, input.latestRun?.userMessageId);
  rows.push({
    kind: "bot-presence",
    id: threadId === undefined ? "bot-presence" : `bot-presence:${threadId}`,
    createdAt: null,
    presence: nukoBotPresence({
      running: chatRunId !== null,
      failed: !running && input.latestRun?.status === "failed",
      awaitingUser: (input.pendingApprovalRequestIds?.size ?? 0) > 0,
      replying: chatRunId !== null && replyIsStreaming(input.timelineEntries, chatRunId),
      progressLine: chatRunId === null ? undefined : progressLine(input.timelineEntries, chatRunId),
      tools: chatRunId === null ? [] : nukoBotRunSteps(input.timelineEntries, chatRunId, true),
      sentToUser: input.timelineEntries.some(
        (entry) =>
          (entry.kind === "sent-message" || entry.kind === "html-render") &&
          entry.runId === chatRunId,
      ),
    }),
    ...(steps.length === 0 ? {} : { steps }),
    ...(turnStart === null
      ? {}
      : turnStart.loaded
        ? turnStart.ordinal === undefined
          ? {}
          : { turnStartOrdinal: turnStart.ordinal }
        : { turnStartUnloaded: true as const }),
  });
  return nukoMarkTimeGaps(groupOwnUserMessages(rows)); // nuko: times between groups
}

function greetingRow(greeting: BotGreeting, threadId?: string): MessagesTimelineRow {
  return botMessageRow(
    MessageId.make(threadId === undefined ? "bot-greeting" : `bot-greeting:${threadId}`),
    greeting.text,
    greeting.createdAt,
    null,
    false,
  );
}

/** A message the Bot wrote to the user outside a reply: its greeting, or `send_to_user`. */
function botMessageRow(
  id: MessageId,
  text: string,
  createdAt: string,
  runId: Extract<TimelineEntry, { kind: "sent-message" }>["runId"],
  meta: boolean,
): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt,
    message: {
      id,
      role: "assistant",
      text,
      runId,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    },
    showAssistantMeta: meta,
    showAssistantCopyButton: meta,
    assistantCopyStreaming: false,
    botAvatar: true,
  };
}

/** A message of a Bot's thread, as far as the chat's rules need it. */
export interface BotChatLine {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly runId: string | null;
  readonly text: string;
  readonly createdBy: string;
  readonly creationSource?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
  readonly inputIntent?: string | undefined;
  readonly streaming?: boolean;
  readonly status?: string | undefined;
  readonly phase?: string | undefined;
  readonly delivery?: string | undefined;
}

/** A message, or anything else the Bot did except thinking and plan updates. */
export type BotChatEntry = BotChatLine | { readonly role: "work" };

/**
 * Which replies the Bot's chat shows: those `nukoBotReplies` picks, in turns the user or another
 * agent started or joined (and the setup prompt's); a turn's last reply waits for it to end. The
 * Library uses the same rules. `knownChatRunIds` adds chat runs of messages above the loaded lines.
 */
export function botChatRules(
  lines: ReadonlyArray<BotChatEntry>,
  greets: boolean,
  knownChatRunIds: ReadonlySet<string> = EMPTY_RUN_IDS,
) {
  const first = lines.find((line): line is BotChatLine => line.role === "user");
  const setupPromptId = !greets && first && nukoMaybeSetupPrompt(first) ? first.id : undefined;
  const chatRunIds = new Set<string>(knownChatRunIds);
  const chatInputIds = new Set<string>();
  for (const line of lines) {
    if (line.role !== "user") continue;
    // The setup prompt is found by position, which a window that starts later gets wrong.
    if (isBotChatMessage(line)) chatInputIds.add(line.id);
    if (line.runId !== null && (line.id === setupPromptId || isBotChatMessage(line))) {
      chatRunIds.add(line.runId);
    }
  }
  const replies = nukoBotReplies(lines, chatInputIds);
  return {
    setupPromptId,
    finalReplyIds: replies.last,
    answeredReplyIds: replies.answered,
    chatRunIds,
  };
}

/** Whether the chat shows this assistant message as the Bot's reply. */
export function botChatShowsReply(
  line: Pick<BotChatLine, "id" | "runId">,
  rules: ReturnType<typeof botChatRules>,
  activeRunId: string | null,
): boolean {
  if (line.runId === null || !rules.chatRunIds.has(line.runId)) return false;
  return (
    rules.answeredReplyIds.has(line.id) ||
    (rules.finalReplyIds.has(line.id) && line.runId !== activeRunId)
  );
}

/** Messages from before `createdBy` was recorded were the user's own. */
function chatSender(message: Extract<TimelineEntry, { kind: "message" }>["message"]) {
  return { ...message, createdBy: message.createdBy ?? "user" };
}

function botRow(
  entry: TimelineEntry,
  rules: ReturnType<typeof botChatRules>,
  activeRunId: string | null,
  pendingApprovalRequestIds: MessagesTimelineRowsInput["pendingApprovalRequestIds"],
): MessagesTimelineRow | null {
  switch (entry.kind) {
    case "message": {
      const { message } = entry;
      const reply = message.role === "assistant";
      if (reply && !botChatShowsReply(message, rules, activeRunId)) return null;
      return {
        kind: "message",
        id: entry.id,
        createdAt: entry.createdAt,
        message,
        ...(entry.projectedItem === undefined ? {} : { projectedItem: entry.projectedItem }),
        showAssistantMeta: reply,
        showAssistantCopyButton: reply,
        assistantCopyStreaming: message.streaming,
        ...(reply ? { botAvatar: true as const } : {}),
      };
    }
    case "work": {
      const action = nukoBotActionEventRow(entry);
      if (action !== null) return action;
      const work = entry.entry;
      const item = work.projectedItem?.item;
      const shown =
        work.questionAnswer !== undefined ||
        work.tone === "error" ||
        work.sourceActivityKind === "runtime.error" ||
        (work.itemType === "error" && work.toolLifecycleStatus === "failed") ||
        (item?.type === "system_notice" && item.nukoBotTool === true) ||
        (item?.type === "approval_request" && pendingApprovalRequestIds?.has(item.requestId));
      return shown
        ? {
            kind: "work",
            id: entry.id,
            createdAt: entry.createdAt,
            groupedEntries: [work],
            isExpandedToolGroup: false,
          }
        : null;
    }
    case "event":
      // A worker it started shows as one line that opens the worker.
      return {
        kind: "event",
        id: entry.id,
        createdAt: entry.createdAt,
        projectedItem: entry.projectedItem,
      };
    case "proposed-plan":
      return {
        kind: "proposed-plan",
        id: entry.id,
        createdAt: entry.createdAt,
        proposedPlan: entry.proposedPlan,
      };
    case "html-render":
      return {
        kind: "html-render",
        id: entry.id,
        createdAt: entry.createdAt,
        htmlRender: entry.htmlRender,
      };
    case "sent-message":
      return nukoMarkSentMessageRow(
        botMessageRow(MessageId.make(entry.id), entry.text, entry.createdAt, entry.runId, true),
      );
    case "mcp-app":
      return {
        kind: "mcp-app",
        id: entry.id,
        createdAt: entry.createdAt,
        sourceThreadId: entry.sourceThreadId,
        itemId: entry.itemId,
        revision: entry.revision,
        mcpApp: entry.mcpApp,
      };
  }
}

/**
 * The input that started the turn among the loaded rows, with its history position: its first
 * message, or the notification that woke it. A steer or notification later in the turn does not
 * count; without the starting message's id, any of the turn's inputs does.
 */
function findTurnStart(
  entries: ReadonlyArray<TimelineEntry>,
  runId: string,
  startId: string | undefined,
): { readonly loaded: false } | { readonly loaded: true; readonly ordinal: number | undefined } {
  const startItemId = startId === undefined ? undefined : nukoMessageTurnItemId(startId);
  const start = entries.find((entry) =>
    entry.kind === "message"
      ? startId === undefined
        ? entry.message.role === "user" && entry.message.runId === runId
        : entry.message.id === startId
      : entry.kind === "work" &&
        entry.entry.itemType === "notification" &&
        (startItemId === undefined ? entry.entry.runId === runId : entry.id === startItemId),
  );
  if (start === undefined) return { loaded: false };
  const item =
    start.kind === "message"
      ? start.projectedItem?.item
      : start.kind === "work"
        ? start.entry.projectedItem?.item
        : undefined;
  return { loaded: true, ordinal: item?.ordinal };
}

/** Whether the running turn is writing a message now. */
function replyIsStreaming(entries: ReadonlyArray<TimelineEntry>, activeRunId: string): boolean {
  const latest = entries.findLast((entry) => entry.kind === "message");
  return (
    latest?.kind === "message" &&
    latest.message.role === "assistant" &&
    latest.message.runId === activeRunId &&
    latest.message.streaming
  );
}

/**
 * The last line of the running turn's latest progress message, as plain text. Text from before
 * the user's latest message is an answer the chat shows, not progress.
 */
function progressLine(
  entries: ReadonlyArray<TimelineEntry>,
  activeRunId: string | null,
): string | undefined {
  const progress = entries.findLast(
    (entry) =>
      entry.kind === "message" &&
      entry.message.runId === activeRunId &&
      (entry.message.role === "user" || entry.message.text.trim() !== ""),
  );
  if (progress?.kind !== "message" || progress.message.role !== "assistant") return undefined;
  return progress.message.text
    .trim()
    .split("\n")
    .findLast((line) => line.trim() !== "")
    ?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
}
