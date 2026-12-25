import { getQuestionAnswerText } from "@t3tools/shared/questionAnswers";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";

import type { MessagesTimelineRow } from "~/components/chat/MessagesTimeline.logic";
import type { TimelineEntry } from "~/session-logic";

/*
 * nuko: the Conversations layout's receipts in a Bot chat. Once the user answers one of the Bot's
 * own approvals or questions, the request leaves one quiet line saying how: "Approved: `git push`",
 * "Answered: Strict schemas". deriveBotTimelineRows asks for them only while the layout is on.
 */

/** What a receipt line stands for. */
export type NukoBotReceipt =
  | {
      readonly kind: "approval";
      readonly requestId: RuntimeRequestId;
      readonly requestKind: ProviderRequestKind;
      /** The first line of what it asked to run or change. */
      readonly detail?: string;
    }
  | { readonly kind: "answer"; readonly text: string };

/**
 * What the user answered, as a confirmation or receipt says it: each answer's option labels (or
 * typed text) in question order, joined. Empty when nothing was answered in words.
 */
export function nukoAnswerText(
  questions: ReadonlyArray<Pick<OrchestrationV2UserInputQuestion, "id" | "options">>,
  /** Absent only on a malformed answer, which then reads as no words. */
  answers: Readonly<Record<string, unknown>> | undefined,
): string {
  if (answers === undefined) return "";
  const known = new Set(questions.map((question) => question.id));
  // Questions in order, then any answer whose question did not load.
  const ordered = [
    ...questions.flatMap((question) =>
      Object.hasOwn(answers, question.id) ? [{ question, value: answers[question.id] }] : [],
    ),
    ...Object.entries(answers)
      .filter(([id]) => !known.has(id))
      .map(([, value]) => ({ question: undefined, value })),
  ];
  return ordered
    .map(({ question, value }) => getQuestionAnswerText(value, question).replace(/\s+/g, " "))
    .map((text) => text.trim())
    .filter((text) => text !== "")
    .join("; ");
}

/**
 * The ids of the answers that arrived as messages of their own: an answer to a question asked
 * in message mode is sent to the Bot as the user's message `async-answer:<request id>`.
 */
export function nukoAnswerMessageIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> {
  return new Set(
    entries.flatMap((entry) =>
      entry.kind === "message" && entry.message.id.startsWith("async-answer:")
        ? [entry.message.id]
        : [],
    ),
  );
}

/**
 * Whether an answered question's own message is in the chat, which already says the question and
 * the answer as the user's message: no receipt then, or the answer reads twice.
 */
export function nukoAnswerHasOwnMessage(
  entry: TimelineEntry,
  answerMessageIds: ReadonlySet<string>,
): boolean {
  return (
    entry.kind === "work" &&
    entry.entry.questionAnswer !== undefined &&
    answerMessageIds.has(`async-answer:${entry.entry.questionAnswer.requestId}`)
  );
}

/**
 * The receipt a Bot chat shows for one entry: an approval request no longer waiting, or a
 * question the user answered. Null for every other entry, and for an approval still waiting,
 * which its card shows.
 */
export function nukoBotReceiptRow(
  entry: TimelineEntry,
  pendingApprovalRequestIds: ReadonlySet<RuntimeRequestId> | undefined,
): Extract<MessagesTimelineRow, { kind: "nuko-bot-receipt" }> | null {
  if (entry.kind !== "work") return null;
  const work = entry.entry;
  const item = work.projectedItem?.item;
  if (item?.type === "approval_request") {
    if (pendingApprovalRequestIds?.has(item.requestId) === true) return null;
    const detail = item.prompt
      ?.split("\n")
      .find((line) => line.trim() !== "")
      ?.trim();
    return {
      kind: "nuko-bot-receipt",
      id: entry.id,
      createdAt: entry.createdAt,
      receipt: {
        kind: "approval",
        requestId: item.requestId,
        requestKind: item.requestKind,
        ...(detail === undefined ? {} : { detail }),
      },
    };
  }
  if (work.questionAnswer === undefined) return null;
  return {
    kind: "nuko-bot-receipt",
    id: entry.id,
    createdAt: entry.createdAt,
    receipt: {
      kind: "answer",
      text: nukoAnswerText(
        item?.type === "user_input_request" ? item.questions : [],
        work.questionAnswer.answers,
      ),
    },
  };
}

/** How an approval request ended, as its receipt says it. */
export type NukoApprovalOutcome =
  | "approved"
  | "allowed-session"
  | "allowed-always"
  | "declined"
  | "cancelled"
  | "closed"
  | "unknown";

/** The outcome of a request the projection holds; `unknown` while it has not loaded. */
export function nukoApprovalOutcome(
  request: Pick<OrchestrationV2RuntimeRequest, "status" | "decision"> | undefined,
): NukoApprovalOutcome {
  if (request === undefined || request.status === "pending") return "unknown";
  switch (request.decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
      return "allowed-session";
    case "acceptAlways":
      return "allowed-always";
    case "decline":
      return "declined";
    case "cancel":
      return "cancelled";
    case undefined:
      return "closed";
  }
}

export function nukoSameBotReceipt(left: NukoBotReceipt, right: NukoBotReceipt): boolean {
  if (left.kind === "answer") return right.kind === "answer" && left.text === right.text;
  if (right.kind === "answer") return false;
  return (
    left.requestId === right.requestId &&
    left.requestKind === right.requestKind &&
    left.detail === right.detail
  );
}
