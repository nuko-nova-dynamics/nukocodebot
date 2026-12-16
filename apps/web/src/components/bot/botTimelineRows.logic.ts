import {
  type BotSystemActivityKind,
  botSystemMessageKind,
  type EnvironmentId,
  isBotChatMessage,
  isBotChatReplyInput,
  isBotPeerMessage,
  isBotRestartBackgroundWorkNoticeMessage,
  isRestartContinuationTurnItemId,
  MessageId,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  nukoMarkFoldedCardAnswerMessage,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards"; // nuko:
import { nukoBotActionOf } from "@t3tools/shared/nuko/chatEvent"; // nuko:
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput"; // nuko:
import {
  createPeerGapBuffer,
  nukoExtractPeerChat,
  nukoOutboundHandoffText,
  type NukoPeerConversation,
  type NukoPeerScanEntry,
} from "@t3tools/client-runtime/nuko/bot-peer-chat"; // nuko:

import { mSource } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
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
import { groupBotReplies, nukoFoldBotTurns } from "~/nuko/layout/botTurnFold.logic"; // nuko: Conversations
import {
  nukoAnswerHasOwnMessage,
  nukoAnswerMessageIds,
  nukoBotReceiptRow,
} from "~/nuko/layout/botReceipts.logic"; // nuko: Conversations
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
          ordinal: entry.projectedItem?.item.ordinal,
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
          ordinal: entry.projectedItem?.item.ordinal,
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
        const cardAnswer = entry.nukoCardAnswer;
        if (cardAnswer?.folded === false) {
          result.push({
            kind: "work",
            runId: entry.entry.runId ?? item.runId ?? null,
            ordinal: item.ordinal,
          });
          continue;
        }
        const answerId = cardAnswer?.folded
          ? cardAnswer.id
          : `async-answer:${item.questionAnswer.requestId}`;
        result.push({
          kind: "user",
          id: answerId,
          messageId: answerId,
          runId: cardAnswer?.folded ? cardAnswer.runId : (entry.entry.runId ?? item.runId ?? null),
          ordinal: cardAnswer?.folded ? cardAnswer.ordinal : item.ordinal,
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
          ordinal: item?.ordinal,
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
          ordinal: item?.ordinal,
          groupId: action.groupId,
          groupName: action.groupName,
          members: action.members,
          text: nukoOutboundHandoffText(item, action.text),
          createdAt: entry.createdAt,
        });
        continue;
      }
      const quiet = entry.entry.itemType === "reasoning" || entry.entry.itemType === "todo_list";
      if (!quiet)
        result.push({
          kind: "work",
          runId: entry.entry.runId ?? item?.runId ?? null,
          ordinal: item?.ordinal,
        });
      continue;
    }
    if (entry.kind === "event") {
      const item = entry.projectedItem.item;
      if (item.type === "user_input_request" && item.questionAnswer !== undefined) {
        const cardAnswer = entry.nukoCardAnswer;
        if (cardAnswer?.folded === false) {
          result.push({ kind: "work", runId: item.runId ?? null, ordinal: item.ordinal });
          continue;
        }
        const answerId = cardAnswer?.folded
          ? cardAnswer.id
          : `async-answer:${item.questionAnswer.requestId}`;
        result.push({
          kind: "user",
          id: answerId,
          messageId: answerId,
          runId: cardAnswer?.folded ? cardAnswer.runId : (item.runId ?? null),
          ordinal: cardAnswer?.folded ? cardAnswer.ordinal : item.ordinal,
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
          ordinal: item.ordinal,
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
          ordinal: item.ordinal,
          groupId: action.groupId,
          groupName: action.groupName,
          members: action.members,
          text: nukoOutboundHandoffText(entry.projectedItem.item, action.text),
          createdAt: entry.createdAt,
        });
        continue;
      }
      result.push({
        kind: "work",
        runId: entry.projectedItem.item.runId ?? null,
        ordinal: item.ordinal,
      });
      continue;
    }
    if (entry.kind === "sent-message") {
      result.push({
        kind: "sent-to-user",
        runId: entry.runId,
        ordinal: entry.historyOrdinal,
      });
      continue;
    }
    const workRunId = entry.kind === "html-render" || entry.kind === "mcp-app" ? entry.runId : null;
    result.push({ kind: "work", runId: workRunId, ordinal: entry.historyOrdinal });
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
    readonly knownOwnerInputOrdinals?: Readonly<Record<string, number>> | undefined;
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
        ordinal: item.ordinal,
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
        ordinal: item.ordinal,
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
          ordinal: item.ordinal,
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
          ordinal: item.ordinal,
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
        entries.push({ kind: "sent-to-user", runId: item.runId, ordinal: item.ordinal });
      } else if (
        item.type !== "reasoning" &&
        item.type !== "todo_list" &&
        item.type !== "checkpoint"
      ) {
        entries.push({ kind: "work", runId: item.runId, ordinal: item.ordinal });
      }
    }
  }
  return nukoExtractPeerChat(entries, {
    activeRunId: options.activeRunId,
    homeEnvironmentId: options.homeEnvironmentId,
    knownHumanChatRunIds: options.knownChatRunIds,
    knownOwnerInputOrdinals: options.knownOwnerInputOrdinals,
  }).conversations;
}

/**
 * Extracts all Bot-to-Bot / peer conversations from a Bot's timeline entries so the Bot-to-Bot
 * channel drawer shows the exact messages moved out of the owner's main chat.
 */
export function deriveBotPeerConversations(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  options: {
    readonly activeRunId: string | null;
    readonly homeEnvironmentId?: EnvironmentId | undefined;
    readonly knownChatRunIds?: ReadonlySet<string> | undefined;
    readonly knownOwnerInputOrdinals?: Readonly<Record<string, number>> | undefined;
  },
): ReadonlyArray<NukoPeerConversation> {
  return nukoExtractPeerChat(toPeerScanEntries(timelineEntries), {
    activeRunId: options.activeRunId,
    homeEnvironmentId: options.homeEnvironmentId,
    knownHumanChatRunIds: options.knownChatRunIds,
    knownOwnerInputOrdinals: options.knownOwnerInputOrdinals,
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
  /** The Conversations layout: settled turns fold their work into one line, and replies group. */
  foldTurns = false,
  resolve: MessageResolver = mSource,
  knownOwnerInputOrdinals: Readonly<Record<string, number>> = {},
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
            ordinal: entry.projectedItem?.item.ordinal,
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
        const cardAnswer = entry.nukoCardAnswer;
        if (cardAnswer?.folded === false) return [{ role: "work", ordinal: item.ordinal }];
        return [
          {
            id: cardAnswer?.folded
              ? cardAnswer.id
              : `async-answer:${item.questionAnswer.requestId}`,
            role: "user",
            runId: cardAnswer?.folded
              ? cardAnswer.runId
              : ((entry.kind === "work" ? entry.entry.runId : undefined) ?? item.runId ?? null),
            text: "",
            createdBy: "user",
            ordinal: cardAnswer?.folded ? cardAnswer.ordinal : item.ordinal,
          },
        ];
      }
      if (entry.kind === "sent-message") {
        return [{ role: "sent-to-user", runId: entry.runId, ordinal: entry.historyOrdinal }];
      }
      const quiet =
        entry.kind === "work" &&
        (entry.entry.itemType === "reasoning" || entry.entry.itemType === "todo_list");
      return quiet ? [] : [{ role: "work", ordinal: item?.ordinal }];
    }),
    greeting !== null,
    knownChatRunIds,
    knownOwnerInputOrdinals,
  );
  const { setupPromptId, chatRunIds } = rules;
  const peer = nukoExtractPeerChat(toPeerScanEntries(input.timelineEntries), {
    activeRunId,
    homeEnvironmentId,
    knownHumanChatRunIds: knownChatRunIds,
    knownOwnerInputOrdinals,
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
  const answerMessageIds = foldTurns
    ? nukoAnswerMessageIds(input.timelineEntries)
    : new Set<string>(); // nuko:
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
          ((entry.message.id.startsWith("message:restart-continuation:") &&
            !isBotRestartBackgroundWorkNoticeMessage(entry.message)) ||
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
        const cardAnswer = entry.nukoCardAnswer;
        if (cardAnswer?.folded !== false) {
          const answerRunId = cardAnswer?.folded
            ? cardAnswer.runId
            : (entry.entry.runId ?? workItem?.runId ?? null);
          if (answerRunId !== null) {
            humanSeenInWindow.add(answerRunId);
            humanJoinedRuns.add(answerRunId);
          }
        }
      } else if (workItem?.type === "notification" && workItem.source?.kind !== "nuko_bot_group") {
        const wakeRunId = entry.entry.runId ?? workItem.runId ?? null;
        const isRestartContinuationNotice =
          wakeRunId !== null &&
          chatRunIds.has(wakeRunId) &&
          isRestartContinuationTurnItemId(String(workItem.id)) &&
          !isBotRestartBackgroundWorkNoticeMessage({
            text: workItem.detail ?? undefined,
            notification: { summary: workItem.summary },
          });
        if (
          wakeRunId !== null &&
          !humanSeenInWindow.has(wakeRunId) &&
          !isRestartContinuationNotice
        ) {
          humanJoinedRuns.delete(wakeRunId);
        }
      }
    }
    // nuko: Conversations lets an answer sent as its own message stand alone.
    if (foldTurns && nukoAnswerHasOwnMessage(entry, answerMessageIds)) continue;
    // Keep non-interactive memory noise from non-human background turns out of the owner's main chat,
    // even when history paging cuts off the run's starter prompt or wake notification.
    const quietBackground = isQuietBackgroundAction(entry, chatRunIds);
    if (quietBackground && !developerView) continue;
    const row =
      // nuko: Conversations leaves an answered approval or question as one line saying how.
      (foldTurns ? nukoBotReceiptRow(entry, input.pendingApprovalRequestIds) : null) ??
      botRow(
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
  const chatLines = foldTurns
    ? nukoFoldBotTurns(rows, input, activeRunId, chatRunIds, resolve)
    : rows;
  // nuko: the Bot's presence row sits under its latest message whether it runs or not. A private
  // turn tells the user nothing, so its row stays idle; the header avatar still shows it busy.
  const chatRunId =
    running && activeRunId !== null && chatRunIds.has(activeRunId) ? activeRunId : null;
  const steps =
    chatRunId === null ? [] : nukoBotRunSteps(input.timelineEntries, chatRunId, false, resolve);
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
      tools:
        chatRunId === null ? [] : nukoBotRunSteps(input.timelineEntries, chatRunId, true, resolve),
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
  const grouped = groupOwnUserMessages(chatLines);
  return nukoMarkTimeGaps(foldTurns ? groupBotReplies(grouped) : grouped); // nuko: times between groups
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
  readonly ordinal?: number | undefined;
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
  | {
      readonly role: "sent-to-user";
      readonly runId: string | null;
      readonly ordinal?: number | undefined;
    }
  | { readonly role: "work"; readonly ordinal?: number | undefined };

/**
 * Which replies the Bot's chat shows: those `nukoBotReplies` picks, in turns the user or another
 * agent started or joined (and the setup prompt's); a turn's last reply waits for it to end. The
 * Library uses the same rules. `knownChatRunIds` adds chat runs of messages above the loaded lines.
 */
export function botChatRules(
  lines: ReadonlyArray<BotChatEntry>,
  greets: boolean,
  knownChatRunIds: ReadonlySet<string> = EMPTY_RUN_IDS,
  knownOwnerInputOrdinals: Readonly<Record<string, number>> = {},
) {
  const first = lines.find((line): line is BotChatLine => line.role === "user");
  const setupPromptId =
    !greets && first && !isBotPeerMessage(first) && nukoMaybeSetupPrompt(first)
      ? first.id
      : undefined;
  const chatRunIds = new Set<string>(knownChatRunIds);
  for (const line of lines) {
    if (line.role !== "user") continue;
    if (line.runId !== null && (line.id === setupPromptId || isBotChatReplyInput(line))) {
      chatRunIds.add(line.runId);
    }
  }
  const classified = nukoExtractPeerChat(
    lines.map((line): NukoPeerScanEntry => {
      if (line.role === "sent-to-user")
        return { kind: "sent-to-user", runId: line.runId, ordinal: line.ordinal };
      if (line.role === "work") return { kind: "work", ordinal: line.ordinal };
      if (line.role === "user") {
        return {
          kind: "user",
          id: line.id,
          messageId: line.id,
          runId: line.runId,
          ordinal: line.ordinal,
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
          ordinal: line.ordinal,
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
      knownOwnerInputOrdinals,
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

/** Non-interactive memory lines emitted during a non-human background turn stay out of the owner's main chat. */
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
    case "home-widget":
      return {
        kind: "home-widget",
        id: entry.id,
        createdAt: entry.createdAt,
        widgetId: entry.widgetId,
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
