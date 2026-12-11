import {
  type BotSystemActivityKind,
  botSystemMessageKind,
  type EnvironmentId,
  isBotChatMessage,
  isBotPeerMessage,
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RuntimeRequest,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, part, plural } from "gt-react";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  nukoMarkFoldedCardAnswerMessage,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards"; // nuko:
import { type NukoBotAction, nukoBotActionOf } from "@t3tools/shared/nuko/chatEvent"; // nuko:
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput"; // nuko:
import {
  createPeerGapBuffer,
  nukoExtractPeerChat,
  nukoOutboundHandoffText,
  type NukoPeerConversation,
  type NukoPeerScanEntry,
} from "@t3tools/client-runtime/nuko/bot-peer-chat"; // nuko:

import { m, type MessageResolver } from "../../i18n/messages";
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
  nukoMessageTurnItemId,
  nukoMaybeSetupPrompt,
} from "@t3tools/client-runtime/nuko/bot-transcript"; // nuko:

export type BotTimelineRowsInput = Pick<
  MessagesTimelineRowsInput,
  | "timelineEntries"
  | "latestRun"
  | "runningRunId"
  | "isWorking"
  | "pendingApprovalRequestIds"
  | "expandedRunIds"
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

function toPeerScanEntries(timelineEntries: ReadonlyArray<TimelineEntry>): NukoPeerScanEntry[] {
  const result: NukoPeerScanEntry[] = [];
  for (const entry of timelineEntries) {
    if (entry.kind === "message") {
      const { message } = entry;
      if (message.role === "user") {
        const sender = chatSender(message);
        const presentation = resolveUserMessagePresentation(sender);
        const projectedUser =
          entry.projectedItem?.item.type === "user_message" ? entry.projectedItem.item : undefined;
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
        const item = entry.projectedItem?.item;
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
    if (entry.kind === "work") {
      const item = entry.entry.projectedItem?.item;
      if (item?.type === "user_input_request" && item.questionAnswer !== undefined) {
        const answerId = `async-answer:${item.questionAnswer.requestId}`;
        result.push({
          kind: "user",
          id: answerId,
          messageId: answerId,
          runId: entry.entry.runId ?? item.runId ?? null,
          text: "",
          createdAt: entry.createdAt,
          createdBy: "user",
        });
        continue;
      }
      if (item?.type === "notification" && item.source.kind === "nuko_bot_group") {
        result.push({
          kind: "group-passive",
          id: entry.id,
          groupId: item.source.groupId,
          groupName: item.source.groupName,
          sender: item.source.sender,
          members: item.source.members,
          text: item.detail ?? item.summary,
          createdAt: entry.createdAt,
        });
        continue;
      }
      const action = item === undefined ? null : nukoBotActionOf(item);
      if (action?.kind === "handoff") {
        result.push({
          kind: "handoff",
          id: entry.id,
          runId: entry.entry.runId ?? null,
          threadId: action.threadId,
          environmentId: action.environmentId,
          name: action.name,
          text: nukoOutboundHandoffText(item, action.text),
          createdAt: entry.createdAt,
        });
        continue;
      }
      if (action?.kind === "group_message") {
        result.push({
          kind: "group-outbound",
          id: entry.id,
          runId: entry.entry.runId ?? null,
          groupId: action.groupId,
          groupName: action.groupName,
          members: action.members,
          text: nukoOutboundHandoffText(item, action.text),
          createdAt: entry.createdAt,
        });
        continue;
      }
      const quiet = entry.entry.itemType === "reasoning" || entry.entry.itemType === "todo_list";
      if (!quiet) result.push({ kind: "work", runId: entry.entry.runId ?? item?.runId ?? null });
      continue;
    }
    if (entry.kind === "event") {
      const item = entry.projectedItem.item;
      if (item.type === "user_input_request" && item.questionAnswer !== undefined) {
        const answerId = `async-answer:${item.questionAnswer.requestId}`;
        result.push({
          kind: "user",
          id: answerId,
          messageId: answerId,
          runId: item.runId ?? null,
          text: "",
          createdAt: entry.createdAt,
          createdBy: "user",
        });
        continue;
      }
      if (item.type === "notification" && item.source?.kind === "nuko_bot_group") {
        result.push({
          kind: "group-passive",
          id: entry.id,
          groupId: item.source.groupId,
          groupName: item.source.groupName,
          sender: item.source.sender,
          members: item.source.members,
          text: item.detail ?? item.summary ?? "",
          createdAt: entry.createdAt,
        });
        continue;
      }
      const action = nukoBotActionOf(item);
      if (action?.kind === "handoff") {
        result.push({
          kind: "handoff",
          id: entry.id,
          runId: entry.projectedItem.item.runId ?? null,
          threadId: action.threadId,
          environmentId: action.environmentId,
          name: action.name,
          text: nukoOutboundHandoffText(entry.projectedItem.item, action.text),
          createdAt: entry.createdAt,
        });
        continue;
      }
      if (action?.kind === "group_message") {
        result.push({
          kind: "group-outbound",
          id: entry.id,
          runId: entry.projectedItem.item.runId ?? null,
          groupId: action.groupId,
          groupName: action.groupName,
          members: action.members,
          text: nukoOutboundHandoffText(entry.projectedItem.item, action.text),
          createdAt: entry.createdAt,
        });
        continue;
      }
      result.push({ kind: "work", runId: entry.projectedItem.item.runId ?? null });
      continue;
    }
    if (entry.kind === "sent-message") {
      result.push({ kind: "sent-to-user", runId: entry.runId });
      continue;
    }
    const workRunId = entry.kind === "html-render" || entry.kind === "mcp-app" ? entry.runId : null;
    result.push({ kind: "work", runId: workRunId });
  }
  return result;
}

/**
 * Extracts all Bot-to-Bot / peer conversations directly from projected turn items (used by
 * `ChatView`, which keeps full work-log projection inside `ThreadTimeline`).
 */
export function deriveBotPeerConversationsFromItems(
  items: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>,
  options: {
    readonly activeRunId: string | null;
    readonly homeEnvironmentId?: EnvironmentId | undefined;
    readonly knownChatRunIds?: ReadonlySet<string> | undefined;
  },
): ReadonlyArray<NukoPeerConversation> {
  const entries: NukoPeerScanEntry[] = [];
  for (const { item } of items) {
    if (turnItemIsWithdrawnReply(item)) continue;
    if (item.type === "user_message") {
      if (item.inputIntent === "queued_turn" && item.status === "pending") continue;
      const sender = {
        ...item,
        id: item.messageId,
        role: "user" as const,
        createdBy: item.createdBy ?? "user",
      };
      const presentation = resolveUserMessagePresentation(sender);
      entries.push({
        kind: "user",
        id: item.messageId,
        messageId: item.messageId,
        runId: item.runId,
        text: presentation.text,
        createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
        createdBy: sender.createdBy,
        creationSource: item.creationSource,
        idleCompaction: item.idleCompaction,
        scheduledTaskId: item.scheduledTaskId,
        senderThreadId: item.senderThreadId,
        linkedSender: item.linkedSender,
        nukoBotGroup: item.nukoBotGroup,
        inputIntent: item.inputIntent,
      });
    } else if (item.type === "assistant_message") {
      if (item.status === "cancelled") continue;
      entries.push({
        kind: "assistant",
        id: item.messageId,
        runId: item.runId,
        text: item.text,
        createdAt: DateTime.formatIso(item.completedAt ?? item.updatedAt),
        streaming: item.streaming,
        status: item.status,
        phase: item.phase,
        delivery: item.delivery,
      });
    } else {
      if (item.type === "notification" && item.source?.kind === "nuko_bot_group") {
        entries.push({
          kind: "group-passive",
          id: String(item.id),
          groupId: item.source.groupId,
          groupName: item.source.groupName,
          sender: item.source.sender,
          members: item.source.members,
          text: item.detail ?? item.summary ?? "",
          createdAt: DateTime.formatIso(item.completedAt ?? item.updatedAt),
        });
        continue;
      }
      const action = nukoBotActionOf(item);
      if (action?.kind === "handoff") {
        entries.push({
          kind: "handoff",
          id: String(item.id),
          runId: item.runId,
          threadId: action.threadId,
          environmentId: action.environmentId,
          name: action.name,
          text: nukoOutboundHandoffText(item, action.text),
          createdAt: DateTime.formatIso(item.completedAt ?? item.updatedAt),
        });
      } else if (action?.kind === "group_message") {
        entries.push({
          kind: "group-outbound",
          id: String(item.id),
          runId: item.runId,
          groupId: action.groupId,
          groupName: action.groupName,
          members: action.members,
          text: nukoOutboundHandoffText(item, action.text),
          createdAt: DateTime.formatIso(item.completedAt ?? item.updatedAt),
        });
      } else if (
        item.type === "dynamic_tool" &&
        item.status === "completed" &&
        sentMessageFromToolItem({ toolName: item.toolName, output: item.output }) !== undefined
      ) {
        entries.push({ kind: "sent-to-user", runId: item.runId });
      } else if (
        item.type !== "reasoning" &&
        item.type !== "todo_list" &&
        item.type !== "checkpoint"
      ) {
        entries.push({ kind: "work", runId: item.runId });
      }
    }
  }
  return nukoExtractPeerChat(entries, {
    activeRunId: options.activeRunId,
    homeEnvironmentId: options.homeEnvironmentId,
    knownHumanChatRunIds: options.knownChatRunIds,
  }).conversations;
}

/**
 * Extracts all Bot-to-Bot / peer conversations from a Bot's timeline entries so the Bot-to-Bot
 * channel drawer shows the exact messages moved out of Julio's main chat.
 */
export function deriveBotPeerConversations(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  options: {
    readonly activeRunId: string | null;
    readonly homeEnvironmentId?: EnvironmentId | undefined;
    readonly knownChatRunIds?: ReadonlySet<string> | undefined;
  },
): ReadonlyArray<NukoPeerConversation> {
  return nukoExtractPeerChat(toPeerScanEntries(timelineEntries), {
    activeRunId: options.activeRunId,
    homeEnvironmentId: options.homeEnvironmentId,
    knownHumanChatRunIds: options.knownChatRunIds,
  }).conversations;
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
  /** Home environment id so local vs cross-machine Bot-to-Bot traffic groups under one peer key. */
  homeEnvironmentId?: EnvironmentId,
  /** When true, surfaces background Nuko/system activity and its replies clearly marked for debugging. */
  developerView = false,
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
      const item =
        entry.kind === "work"
          ? entry.entry.projectedItem?.item
          : entry.kind === "event"
            ? entry.projectedItem.item
            : undefined;
      if (item?.type === "user_input_request" && item.questionAnswer !== undefined) {
        return [
          {
            id: `async-answer:${item.questionAnswer.requestId}`,
            role: "user",
            runId: (entry.kind === "work" ? entry.entry.runId : undefined) ?? item.runId ?? null,
            text: "",
            createdBy: "user",
          },
        ];
      }
      if (entry.kind === "sent-message") {
        return [{ role: "sent-to-user", runId: entry.runId }];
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
  const peer = nukoExtractPeerChat(toPeerScanEntries(input.timelineEntries), {
    activeRunId,
    homeEnvironmentId,
    knownHumanChatRunIds: knownChatRunIds,
    setupPromptId,
  });
  const effectiveRules = {
    ...rules,
    answeredReplyIds: peer.humanAnsweredReplyIds,
    finalReplyIds: peer.humanFinalReplyIds,
  };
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
  const humanJoinedRuns = new Set<string>(knownChatRunIds);
  const humanSeenInWindow = new Set<string>();
  const peerGap = createPeerGapBuffer();
  const flushPeerMarkers = () => {
    for (const marker of peerGap.flush()) {
      rows.push({
        kind: "nuko-peer-chat",
        id: marker.id,
        createdAt: marker.createdAt,
        marker,
      });
    }
  };
  for (const entry of input.timelineEntries) {
    if (entry.id === setupPromptId) {
      if (entry.kind === "message" && entry.message.runId !== null) {
        humanSeenInWindow.add(entry.message.runId);
        humanJoinedRuns.add(entry.message.runId);
      }
      if (!developerView) continue;
      const row = botRow(
        entry,
        effectiveRules,
        activeRunId,
        input.pendingApprovalRequestIds,
        true,
        humanJoinedRuns,
      );
      if (row !== null) {
        flushPeerMarkers();
        rows.push({ ...row, nukoSystemActivity: "setup-prompt" });
      }
      continue;
    }
    const peerMsg = peer.entryPeerMessage.get(entry.id);
    if (peerMsg !== undefined) {
      peerGap.add(peerMsg);
      continue;
    }
    if (entry.kind === "message" && entry.message.role === "user") {
      if (entry.message.scheduledTaskId !== undefined) {
        if (entry.message.runId !== null && !humanSeenInWindow.has(entry.message.runId)) {
          humanJoinedRuns.delete(entry.message.runId);
        }
        flushPeerMarkers();
        if (developerView) {
          const row = botRow(
            entry,
            effectiveRules,
            activeRunId,
            input.pendingApprovalRequestIds,
            true,
            humanJoinedRuns,
          );
          if (row !== null) {
            rows.push({ ...row, nukoSystemActivity: "routine-prompt" });
          }
        } else {
          // nuko: a routine's prompt is written for the Bot; the chat says only that it ran.
          nukoAddRoutineRun(rows, entry.id, entry.createdAt, entry.message.scheduledTaskId);
        }
        continue;
      }
      const systemKind = botSystemMessageKind(chatSender(entry.message));
      if (systemKind !== null) {
        const continuesHumanChat =
          entry.message.runId !== null &&
          chatRunIds.has(entry.message.runId) &&
          (entry.message.id.startsWith("message:restart-continuation:") ||
            systemKind === "limit-resume" ||
            systemKind === "backup-continuation");
        if (
          entry.message.runId !== null &&
          !humanSeenInWindow.has(entry.message.runId) &&
          !continuesHumanChat
        ) {
          humanJoinedRuns.delete(entry.message.runId);
        }
        if (!developerView) continue;
        const row = botRow(
          entry,
          effectiveRules,
          activeRunId,
          input.pendingApprovalRequestIds,
          true,
          humanJoinedRuns,
        );
        if (row !== null) {
          flushPeerMarkers();
          rows.push({ ...row, nukoSystemActivity: systemKind });
        }
        continue;
      }
      if (entry.message.runId !== null && isBotChatMessage(chatSender(entry.message))) {
        humanSeenInWindow.add(entry.message.runId);
        humanJoinedRuns.add(entry.message.runId);
      }
      const answerQuestionId = nukoQuestionAnswerQuestionId(entry.message.id);
      if (answerQuestionId !== null && drawnQuestionIds.has(answerQuestionId)) {
        const item = entry.projectedItem?.item;
        const hasDivider =
          item?.type === "user_message" &&
          (item.modelSwitch !== undefined || item.freshContext === true);
        if (!hasDivider) continue;
        const row = botRow(
          entry,
          effectiveRules,
          activeRunId,
          input.pendingApprovalRequestIds,
          developerView,
          humanJoinedRuns,
        );
        if (row?.kind === "message") {
          flushPeerMarkers();
          rows.push({
            ...row,
            message: nukoMarkFoldedCardAnswerMessage({ ...row.message }),
          });
        }
        continue;
      }
    } else if (entry.kind === "work") {
      const workItem = entry.entry.projectedItem?.item;
      if (entry.entry.questionAnswer !== undefined) {
        const answerRunId = entry.entry.runId ?? workItem?.runId ?? null;
        if (answerRunId !== null) {
          humanSeenInWindow.add(answerRunId);
          humanJoinedRuns.add(answerRunId);
        }
      } else if (workItem?.type === "notification" && workItem.source?.kind !== "nuko_bot_group") {
        const wakeRunId = entry.entry.runId ?? workItem.runId ?? null;
        const isHumanContinuationNotice =
          wakeRunId !== null &&
          chatRunIds.has(wakeRunId) &&
          (String(workItem.id).includes("restart-continuation:") ||
            workItem.source?.kind === "subagent" ||
            workItem.source?.kind === "command" ||
            workItem.source?.kind === "monitor" ||
            workItem.source?.kind === "background_task");
        if (wakeRunId !== null && !humanSeenInWindow.has(wakeRunId) && !isHumanContinuationNotice) {
          humanJoinedRuns.delete(wakeRunId);
        }
      }
    }
    // Keep non-interactive memory noise from non-human background turns out of Julio's main chat,
    // even when history paging cuts off the run's starter prompt or wake notification.
    const quietBackground = isQuietBackgroundAction(entry, chatRunIds);
    if (quietBackground && !developerView) continue;
    const row = botRow(
      entry,
      effectiveRules,
      activeRunId,
      input.pendingApprovalRequestIds,
      developerView,
      humanJoinedRuns,
    );
    if (row !== null) {
      flushPeerMarkers();
      rows.push(
        quietBackground && developerView
          ? { ...row, nukoSystemActivity: "background-activity" }
          : row,
      );
    }
  }
  flushPeerMarkers();
  const chatLines = nukoFoldBotTurns(rows, input, activeRunId, chatRunIds);
  // nuko: the Bot's presence row sits under its latest message whether it runs or not. A private
  // turn tells the user nothing, so its row stays idle; the header avatar still shows it busy.
  const chatRunId =
    running && activeRunId !== null && chatRunIds.has(activeRunId) ? activeRunId : null;
  const steps = chatRunId === null ? [] : nukoBotRunSteps(input.timelineEntries, chatRunId);
  const turnStart =
    chatRunId === null
      ? null
      : findTurnStart(input.timelineEntries, chatRunId, input.latestRun?.userMessageId);
  chatLines.push({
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
  return nukoMarkTimeGaps(groupBotReplies(groupOwnUserMessages(chatLines))); // nuko: times between groups
}

function isBotReply(
  row: MessagesTimelineRow | undefined,
): row is Extract<MessagesTimelineRow, { kind: "message" }> {
  return row?.kind === "message" && row.botAvatar === true && row.nukoSystemActivity === undefined;
}

/** The Bot's replies in a row sit close together, as one sender's bubbles do in a chat. */
function groupBotReplies(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  return rows.map((row, index) =>
    isBotReply(row) && isBotReply(rows[index + 1]) ? { ...row, groupedWithNext: true } : row,
  );
}

type BotTurnFoldRow = Extract<MessagesTimelineRow, { kind: "nuko-bot-turn-fold" }>;

/**
 * Whether a settled turn folds this action line: something the Bot did, which the user can open
 * but need not read. What asks the user (questions, suggestions, a routine waiting on approval)
 * and a memory save the user may undo stay in the chat.
 */
function botActionFolds(action: NukoBotAction | null): boolean {
  switch (action?.kind) {
    case "worker":
    case "handoff":
    case "approval_rule":
      return true;
    case "routine":
      return action.action !== "waiting";
    case "memory":
      return action.saveId === undefined;
    default:
      return false;
  }
}

function entryRunId(entry: TimelineEntry): string | null {
  switch (entry.kind) {
    case "message":
      return entry.message.runId ?? null;
    case "work":
      return entry.entry.runId ?? entry.entry.projectedItem?.item.runId ?? null;
    case "event":
      return entry.projectedItem.item.runId ?? null;
    case "proposed-plan":
      return entry.proposedPlan.runId ?? null;
    default:
      return entry.runId ?? null;
  }
}

/**
 * How long a settled turn worked: the run's own start and end when the latest run is this one;
 * otherwise from its first loaded entry to its last, but only when what started the turn (a
 * message or a wake) is loaded. A turn that began above the loaded history has no known start.
 */
function botTurnDurationMs(
  entries: ReadonlyArray<TimelineEntry>,
  runId: string,
  latestRun: BotTimelineRowsInput["latestRun"],
): number | null {
  if (latestRun?.runId === runId && latestRun.startedAt && latestRun.completedAt) {
    const elapsed = Date.parse(latestRun.completedAt) - Date.parse(latestRun.startedAt);
    if (Number.isFinite(elapsed)) return Math.max(0, elapsed);
  }
  const startLoaded = entries.some(
    (entry) =>
      (entry.kind === "message" &&
        entry.message.role === "user" &&
        entry.message.runId === runId) ||
      (entry.kind === "work" &&
        entry.entry.itemType === "notification" &&
        entry.entry.runId === runId),
  );
  if (!startLoaded) return null;
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entryRunId(entry) !== runId) continue;
    const at = Date.parse(entry.createdAt);
    const until = entry.kind === "message" ? Date.parse(entry.message.updatedAt) : at;
    if (Number.isFinite(at)) start = Math.min(start, at);
    if (Number.isFinite(until)) end = Math.max(end, until);
    if (Number.isFinite(at)) end = Math.max(end, at);
  }
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** The run a chat row belongs to, when it belongs to one. */
function rowRunId(row: MessagesTimelineRow): string | null {
  switch (row.kind) {
    case "message":
      return row.message.runId ?? null;
    case "event":
      return row.projectedItem.item.runId ?? null;
    case "work":
      return row.groupedEntries[0]?.runId ?? null;
    default:
      return null;
  }
}

/**
 * Folds each settled turn's worker lines, tool lines and its own tool steps into one line where
 * the turn's lines start. Never folds the running turn, a card asking the user, an error, an
 * answer, or a reply. An open fold lists its workers and steps and shows its other lines below.
 */
function nukoFoldBotTurns(
  rows: ReadonlyArray<MessagesTimelineRow>,
  input: BotTimelineRowsInput,
  activeRunId: string | null,
  chatRunIds: ReadonlySet<string>,
): MessagesTimelineRow[] {
  const folds = new Map<string, { readonly members: Set<number>; fold: BotTurnFoldRow }>();
  const foldFor = (runId: string, createdAt: string) => {
    let group = folds.get(runId);
    if (group === undefined) {
      group = {
        members: new Set(),
        fold: {
          kind: "nuko-bot-turn-fold",
          id: `turn-fold:${runId}`,
          createdAt,
          runId: RunId.make(runId),
          durationMs: botTurnDurationMs(input.timelineEntries, runId, input.latestRun),
          workers: [],
          steps: [],
          expanded: input.expandedRunIds?.has(RunId.make(runId)) ?? false,
        },
      };
      folds.set(runId, group);
    }
    return group;
  };
  for (const [index, row] of rows.entries()) {
    if (row.kind !== "event" || row.nukoSystemActivity !== undefined) continue;
    const runId = row.projectedItem.item.runId;
    if (runId == null || runId === activeRunId) continue;
    const action = nukoBotActionOf(row.projectedItem.item);
    if (!botActionFolds(action)) continue;
    const group = foldFor(runId, row.createdAt);
    group.members.add(index);
    if (action?.kind === "worker") {
      group.fold = {
        ...group.fold,
        workers: [
          ...group.fold.workers,
          { id: row.id, threadId: action.threadId, title: action.title },
        ],
      };
    }
  }
  // The tools a settled chat turn ran itself: one quiet step each, only inside its fold. A turn a
  // wake started (a worker finishing, a background continuation) shows only its reply; a wake that
  // arrives during a turn the user started does not change that turn.
  const wokenRuns = new Set<string>();
  const startedRuns = new Set<string>();
  for (const entry of input.timelineEntries) {
    const runId = entryRunId(entry);
    if (runId === null || startedRuns.has(runId)) continue;
    startedRuns.add(runId);
    if (entry.kind !== "work" || entry.entry.itemType !== "notification") continue;
    const item = entry.entry.projectedItem?.item;
    if (!(item?.type === "notification" && item.source?.kind === "nuko_bot_group")) {
      wokenRuns.add(runId);
    }
  }
  const toolRuns = new Set<string>();
  for (const entry of input.timelineEntries) {
    if (entry.kind !== "work") continue;
    const runId = entry.entry.runId;
    if (runId == null || runId === activeRunId || !chatRunIds.has(runId) || wokenRuns.has(runId)) {
      continue;
    }
    toolRuns.add(runId);
  }
  // A question or approval is a decision, never a tool step.
  const decisions = new Set(
    input.timelineEntries.flatMap((entry) => {
      if (entry.kind !== "work") return [];
      const type = entry.entry.projectedItem?.item.type;
      return entry.entry.questionAnswer !== undefined ||
        type === "user_input_request" ||
        type === "approval_request"
        ? [entry.id]
        : [];
    }),
  );
  for (const runId of toolRuns) {
    const steps = nukoBotRunSteps(input.timelineEntries, runId).filter(
      (step) => !decisions.has(step.id),
    );
    if (steps.length === 0) continue;
    const group = foldFor(runId, "");
    group.fold = { ...group.fold, steps };
  }
  if (folds.size === 0) return [...rows];
  // Each fold sits where its turn's own lines start: before the first line of the run that is
  // not the user's message, or after the user's message when the turn drew nothing else.
  const anchors = new Map<number, BotTurnFoldRow[]>();
  for (const [runId, group] of folds) {
    let first = -1;
    let lastOfRun = -1;
    for (const [index, row] of rows.entries()) {
      if (rowRunId(row) !== runId) continue;
      lastOfRun = index;
      if (first < 0 && !(row.kind === "message" && row.message.role === "user")) first = index;
    }
    const at = first >= 0 ? first : lastOfRun >= 0 ? lastOfRun + 1 : -1;
    if (at < 0) continue;
    const anchorRow = rows[Math.min(at, rows.length - 1)];
    const fold =
      group.fold.createdAt === "" && anchorRow !== undefined
        ? { ...group.fold, createdAt: anchorRow.createdAt ?? "" }
        : group.fold;
    group.fold = fold;
    anchors.set(at, [...(anchors.get(at) ?? []), fold]);
  }
  const result: MessagesTimelineRow[] = [];
  const pushFolds = (index: number) => {
    for (const fold of anchors.get(index) ?? []) result.push(fold);
  };
  for (const [index, row] of rows.entries()) {
    pushFolds(index);
    const runId = rowRunId(row);
    const group = runId === null ? undefined : folds.get(runId);
    if (group === undefined || !group.members.has(index)) {
      result.push(row);
      continue;
    }
    const isWorker = group.fold.workers.some((worker) => worker.id === row.id);
    if (group.fold.expanded && !isWorker) result.push(row);
  }
  pushFolds(rows.length);
  return result;
}

/** A turn's time as the fold line says it: seconds, minutes, or hours and minutes. */
function botTurnDurationText(durationMs: number, resolve: MessageResolver): string {
  const seconds = Math.max(1, Math.round(durationMs / 1_000));
  if (seconds < 60) {
    return resolve(msg({ context: "how long a Bot worked, in seconds" })`${{ seconds }} sec`);
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return resolve(msg({ context: "how long a Bot worked, in minutes" })`${{ minutes }} min`);
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? resolve(msg({ context: "how long a Bot worked, in hours" })`${{ hours }} h`)
    : resolve(
        msg({ context: "how long a Bot worked, in hours and minutes" })`${{ hours }} h ${{
          minutes: rest,
        }} min`,
      );
}

/** "Worked 6 min, 3 workers": the fold line's label, without the workers part when it has none. */
export function nukoBotTurnFoldLabel(
  fold: Pick<BotTurnFoldRow, "durationMs" | "workers">,
  resolve: MessageResolver = m,
): string {
  const count = fold.workers.length;
  const workers =
    count === 0
      ? null
      : resolve(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} worker`,
              other: part`${{ count }} workers`,
            },
          )}`,
        );
  const duration = fold.durationMs === null ? null : botTurnDurationText(fold.durationMs, resolve);
  if (duration !== null && workers !== null) {
    return resolve(msg`Worked ${{ duration }}, ${{ workers }}`);
  }
  if (duration !== null) return resolve(msg`Worked ${{ duration }}`);
  if (workers !== null) return resolve(msg`Worked, ${{ workers }}`);
  return resolve(msg("Worked"));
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
  readonly idleCompaction?: string | undefined;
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
export type BotChatEntry =
  | BotChatLine
  | { readonly role: "sent-to-user"; readonly runId: string | null }
  | { readonly role: "work" };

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
  const setupPromptId =
    !greets && first && !isBotPeerMessage(first) && nukoMaybeSetupPrompt(first)
      ? first.id
      : undefined;
  const chatRunIds = new Set<string>(knownChatRunIds);
  for (const line of lines) {
    if (line.role !== "user") continue;
    if (line.runId !== null && (line.id === setupPromptId || isBotChatMessage(line))) {
      chatRunIds.add(line.runId);
    }
  }
  const classified = nukoExtractPeerChat(
    lines.map((line): NukoPeerScanEntry => {
      if (line.role === "sent-to-user") return { kind: "sent-to-user", runId: line.runId };
      if (line.role === "work") return { kind: "work" };
      if (line.role === "user") {
        return {
          kind: "user",
          id: line.id,
          messageId: line.id,
          runId: line.runId,
          text: line.text,
          createdAt: "",
          createdBy: line.createdBy,
          creationSource: line.creationSource,
          idleCompaction: line.idleCompaction,
          scheduledTaskId: line.scheduledTaskId,
          senderThreadId: line.senderThreadId as never,
          linkedSender: line.linkedSender as never,
          inputIntent: line.inputIntent,
        };
      }
      if (line.role === "assistant") {
        return {
          kind: "assistant",
          id: line.id,
          runId: line.runId,
          text: line.text,
          createdAt: "",
          streaming: line.streaming,
          status: line.status,
          phase: line.phase,
          delivery: line.delivery,
        };
      }
      return { kind: "work" };
    }),
    {
      activeRunId: null,
      knownHumanChatRunIds: knownChatRunIds,
      setupPromptId,
    },
  );
  return {
    setupPromptId,
    finalReplyIds: classified.humanFinalReplyIds,
    answeredReplyIds: classified.humanAnsweredReplyIds,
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

/** Non-interactive memory lines emitted during a non-human background turn stay out of Julio's main chat. */
function isQuietBackgroundAction(entry: TimelineEntry, chatRunIds: ReadonlySet<string>): boolean {
  const item =
    entry.kind === "work"
      ? entry.entry.projectedItem?.item
      : entry.kind === "event"
        ? entry.projectedItem.item
        : undefined;
  if (item === undefined) return false;
  const runId = entry.kind === "work" ? (entry.entry.runId ?? item.runId) : item.runId;
  if (runId == null || chatRunIds.has(runId)) return false;
  const action = nukoBotActionOf(item);
  if (action === null) return false;
  return action.kind === "memory" && action.saveId === undefined;
}

function botRow(
  entry: TimelineEntry,
  rules: ReturnType<typeof botChatRules>,
  activeRunId: string | null,
  pendingApprovalRequestIds: MessagesTimelineRowsInput["pendingApprovalRequestIds"],
  developerView = false,
  humanJoinedRuns: ReadonlySet<string> = rules.chatRunIds,
): MessagesTimelineRow | null {
  switch (entry.kind) {
    case "message": {
      const { message } = entry;
      const reply = message.role === "assistant";
      // The rules key replies by timeline entry id, as toPeerScanEntries recorded them.
      const isHumanTurnReply = message.runId !== null && humanJoinedRuns.has(message.runId);
      const showsInChat =
        !reply ||
        botChatShowsReply({ id: entry.id, runId: message.runId ?? null }, rules, activeRunId);
      if (!showsInChat) {
        // Never label an in-flight or intermediate reply to a human prompt as background activity,
        // while still surfacing background replies emitted before a human steer joined the run.
        if (!developerView || isHumanTurnReply || message.text.trim() === "") return null;
      }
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
        ...(!showsInChat ? { nukoSystemActivity: "system-reply" as BotSystemActivityKind } : {}),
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
      if (shown) {
        return {
          kind: "work",
          id: entry.id,
          createdAt: entry.createdAt,
          groupedEntries: [work],
          isExpandedToolGroup: false,
        };
      }
      // nuko: an approval the user already answered stays as one line saying how.
      if (item?.type === "approval_request") {
        const detail = item.prompt
          ?.split("\n")
          .find((line) => line.trim() !== "")
          ?.trim();
        return {
          kind: "nuko-bot-approval-receipt",
          id: entry.id,
          createdAt: entry.createdAt,
          requestId: item.requestId,
          ...(detail === undefined ? {} : { detail }),
        };
      }
      if (developerView && item?.type === "notification") {
        return {
          kind: "work",
          id: entry.id,
          createdAt: entry.createdAt,
          groupedEntries: [work],
          isExpandedToolGroup: false,
          nukoSystemActivity: "system-notification",
        };
      }
      if (developerView && item?.type === "compaction") {
        return {
          kind: "work",
          id: entry.id,
          createdAt: entry.createdAt,
          groupedEntries: [work],
          isExpandedToolGroup: false,
          nukoSystemActivity: "compaction",
        };
      }
      return null;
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

/** nuko: how a Bot approval request ended: answered with a decision, or closed unanswered. */
export interface NukoBotApprovalOutcome {
  readonly status: OrchestrationV2RuntimeRequest["status"];
  readonly decision?: OrchestrationV2RuntimeRequest["decision"];
}

/** How each of a thread's approval requests ended, by request id; pending ones are left out. */
export function nukoBotApprovalOutcomes(
  projection: { readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest> } | null,
): ReadonlyMap<string, NukoBotApprovalOutcome> {
  const outcomes = new Map<string, NukoBotApprovalOutcome>();
  for (const request of projection?.runtimeRequests ?? []) {
    if (request.status === "pending") continue;
    outcomes.set(
      request.id,
      request.decision === undefined
        ? { status: request.status }
        : { status: request.status, decision: request.decision },
    );
  }
  return outcomes;
}

/**
 * What an answered approval's line says, and whether the user decided it; one that lapsed or was
 * withdrawn says it closed without an answer.
 */
export function nukoApprovalOutcomeText(
  outcome: NukoBotApprovalOutcome | undefined,
  resolve: MessageResolver = m,
  /** Approved with "Always allow next time", whose rule saved or already existed. */
  allowedByRule = false,
): { readonly text: string; readonly decided: boolean } {
  const decision =
    allowedByRule && outcome?.decision === "accept" ? "acceptAlways" : outcome?.decision;
  if (decision === undefined) {
    return {
      text: resolve(
        msg({
          context: "an approval request that closed before the user answered it",
        })`Closed without an answer`,
      ),
      decided: false,
    };
  }
  switch (decision) {
    case "accept":
      return {
        text: resolve(msg({ context: "an approval the user answered" })`You approved`),
        decided: true,
      };
    case "acceptForSession":
      return {
        text: resolve(
          msg({ context: "an approval the user answered" })`You allowed it for this session`,
        ),
        decided: true,
      };
    case "acceptAlways":
      return {
        text: resolve(
          msg({ context: "an approval the user answered" })`You allowed it from now on`,
        ),
        decided: true,
      };
    case "decline":
      return {
        text: resolve(msg({ context: "an approval the user answered" })`You declined`),
        decided: true,
      };
    case "cancel":
      return {
        text: resolve(msg({ context: "an approval the user answered" })`You cancelled it`),
        decided: true,
      };
  }
}
