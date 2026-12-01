import { isBotChatMessage, MessageId } from "@t3tools/contracts";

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

export type BotTimelineRowsInput = Pick<
  MessagesTimelineRowsInput,
  "timelineEntries" | "latestRun" | "runningRunId" | "isWorking" | "pendingApprovalRequestIds"
>;

/**
 * A Bot's thread reads as a chat: your messages, its replies to them, what it sends you with
 * `send_to_user`, what it asks or what fails, and one line for each thing it did that you would
 * otherwise ask about (a routine, a hand-off, a worker, a memory). Its progress, other tools, wakes
 * and routine turns stay out; while it runs, one typing row shows its latest progress line.
 */
const EMPTY_RUN_IDS: ReadonlySet<string> = new Set();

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
): MessagesTimelineRow[] {
  const running = input.isWorking && input.latestRun?.turnEnded !== true;
  const activeRunId = running
    ? deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null)
    : null;
  const rules = botChatRules(
    input.timelineEntries.flatMap((entry) =>
      entry.kind === "message" ? [chatSender(entry.message)] : [],
    ),
    greeting !== null,
    knownChatRunIds,
  );
  const { setupPromptId, chatRunIds } = rules;
  const rows: MessagesTimelineRow[] = greeting === null ? [] : [greetingRow(greeting)];
  for (const entry of input.timelineEntries) {
    if (entry.id === setupPromptId) continue;
    if (
      entry.kind === "message" &&
      entry.message.role === "user" &&
      entry.message.scheduledTaskId !== undefined
    ) {
      // nuko: a routine's prompt is written for the Bot; the chat says only that it ran.
      nukoAddRoutineRun(rows, entry.id, entry.createdAt, entry.message.scheduledTaskId);
      continue;
    }
    const row = botRow(entry, rules, activeRunId, input.pendingApprovalRequestIds);
    if (row !== null) rows.push(row);
  }
  // A private turn types nothing to the user; the avatar still shows the Bot thinking.
  if (
    running &&
    activeRunId !== null &&
    chatRunIds.has(activeRunId) &&
    !input.pendingApprovalRequestIds?.size
  ) {
    const detail = progressLine(input.timelineEntries, activeRunId);
    const steps = nukoBotRunSteps(input.timelineEntries, activeRunId); // nuko: the step list
    rows.push({
      kind: "bot-typing",
      id: "bot-typing",
      createdAt: null,
      ...(detail === undefined ? {} : { detail }),
      ...(steps.length === 0 ? {} : { steps }),
    });
  }
  return nukoMarkTimeGaps(groupOwnUserMessages(rows)); // nuko: times between groups
}

function greetingRow(greeting: BotGreeting): MessagesTimelineRow {
  return botMessageRow(
    MessageId.make("bot-greeting"),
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
  readonly scheduledTaskId?: string | undefined;
  readonly senderThreadId?: string | undefined;
  readonly linkedSender?: unknown;
}

/**
 * Which replies the Bot's chat shows: a turn's final reply with words, only for turns the user or
 * another agent started or joined (and the setup prompt's). Turns the user did not start answer
 * only through `send_to_user`. The Library reads links with the same rules. `knownChatRunIds`
 * adds the chat runs of messages above the loaded lines.
 */
export function botChatRules(
  lines: ReadonlyArray<BotChatLine>,
  greets: boolean,
  knownChatRunIds: ReadonlySet<string> = EMPTY_RUN_IDS,
) {
  // The setup prompt is the thread's first message, so a window that opens on a routine's prompt
  // starts after it and holds none.
  const firstUserLine = lines.find((line) => line.role === "user");
  const setupPromptId =
    greets || firstUserLine?.scheduledTaskId !== undefined ? undefined : firstUserLine?.id;
  // A turn's reply is its last message with text: models often end on an empty one after tools.
  const lastReplyByRun = new Map<string, string>();
  const chatRunIds = new Set<string>(knownChatRunIds);
  for (const line of lines) {
    if (line.role === "assistant" && line.text.trim() !== "") {
      lastReplyByRun.set(line.runId ?? line.id, line.id);
    }
    if (line.role === "user" && line.runId !== null) {
      if (line.id === setupPromptId || isBotChatMessage(line)) chatRunIds.add(line.runId);
    }
  }
  return { setupPromptId, finalReplyIds: new Set(lastReplyByRun.values()), chatRunIds };
}

/** Whether the chat shows this assistant message as the Bot's reply. */
export function botChatShowsReply(
  line: Pick<BotChatLine, "id" | "runId">,
  rules: ReturnType<typeof botChatRules>,
  activeRunId: string | null,
): boolean {
  return (
    rules.finalReplyIds.has(line.id) &&
    line.runId !== null &&
    line.runId !== activeRunId &&
    rules.chatRunIds.has(line.runId)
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

/** The last line of the running turn's latest progress message, as plain text. */
function progressLine(
  entries: ReadonlyArray<TimelineEntry>,
  activeRunId: string | null,
): string | undefined {
  const progress = entries.findLast(
    (entry) =>
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      entry.message.runId === activeRunId &&
      entry.message.text.trim() !== "",
  );
  if (progress?.kind !== "message") return undefined;
  return progress.message.text
    .trim()
    .split("\n")
    .findLast((line) => line.trim() !== "")
    ?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
}
