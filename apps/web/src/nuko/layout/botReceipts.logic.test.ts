import { MessageId, RunId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { deriveBotTimelineRows } from "~/components/bot/botTimelineRows.logic";
import type { TimelineEntry } from "~/session-logic";
import { nukoAnswerText, nukoApprovalOutcome } from "./botReceipts.logic";

const runId = RunId.make("turn-1");
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;

const work = (
  id: string,
  second: number,
  fields: Partial<Extract<TimelineEntry, { kind: "work" }>["entry"]>,
): TimelineEntry => ({
  id,
  kind: "work",
  createdAt: at(second),
  entry: { id, createdAt: at(second), runId, label: id, tone: "tool", ...fields },
});

const QUESTIONS = [
  {
    id: "choice",
    options: [
      { label: "Strict schemas (Recommended)", value: "strict", description: "Fewer surprises" },
      { label: "UI flexibility", value: "flexible", description: "Looser shapes" },
    ],
  },
  { id: "notes", options: [] },
];

const approval = (id: string, second: number, requestId: string) =>
  work(id, second, {
    projectedItem: {
      item: {
        type: "approval_request",
        status: "completed",
        runId,
        requestId: RuntimeRequestId.make(requestId),
        requestKind: "command",
        prompt: "\ngit push origin main\n--force-with-lease",
      },
    } as never,
  });

const answered = work("answered", 3, {
  questionAnswer: {
    requestId: "question-1",
    answers: { choice: "strict" },
    attachmentsByQuestionId: {},
  },
  projectedItem: {
    item: { type: "user_input_request", status: "completed", runId, questions: QUESTIONS },
  } as never,
});

const rowsFor = (
  entries: ReadonlyArray<TimelineEntry>,
  foldTurns: boolean,
  pending: ReadonlyArray<string> = [],
) =>
  deriveBotTimelineRows(
    {
      timelineEntries: entries,
      latestRun: null,
      isWorking: false,
      pendingApprovalRequestIds: new Set(pending.map((id) => RuntimeRequestId.make(id))),
    },
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    foldTurns,
  ).filter((row) => row.kind !== "bot-presence");

describe("Bot chat receipts", () => {
  it("leaves one line for each answered approval and question, only in Conversations", () => {
    const entries = [approval("asked", 1, "approval-1"), answered];
    const rows = rowsFor(entries, true);
    expect(rows.map((row) => (row.kind === "nuko-bot-receipt" ? row.receipt : row.kind))).toEqual([
      {
        kind: "approval",
        requestId: "approval-1",
        requestKind: "command",
        detail: "git push origin main",
      },
      { kind: "answer", text: "Strict schemas (Recommended)" },
    ]);
    // Classic keeps its own rows: no receipt kind at all.
    expect(rowsFor(entries, false).some((row) => row.kind === "nuko-bot-receipt")).toBe(false);
  });

  it("leaves an answer sent as its own message to that message", () => {
    const ownMessage: TimelineEntry = {
      id: "async-answer:question-1",
      kind: "message",
      createdAt: at(4),
      message: {
        id: MessageId.make("async-answer:question-1"),
        role: "user",
        text: "Should this fixture prefer strict schemas?\nStrict schemas (Recommended)",
        runId: RunId.make("turn-2"),
        createdAt: at(4),
        updatedAt: at(4),
        streaming: false,
      },
    };
    const rows = rowsFor([answered, ownMessage], true);
    expect(rows.some((row) => row.kind === "nuko-bot-receipt")).toBe(false);
    expect(rows.some((row) => row.id === "answered")).toBe(false);
  });

  it("keeps an approval still waiting as its card, not a receipt", () => {
    const rows = rowsFor([approval("asked", 1, "approval-1")], true, ["approval-1"]);
    expect(rows.map((row) => row.kind)).toEqual(["work"]);
  });

  it("says each answer by its option labels, in question order", () => {
    expect(nukoAnswerText(QUESTIONS, { notes: "  ship it\nsoon ", choice: "flexible" })).toBe(
      "UI flexibility; ship it soon",
    );
    expect(nukoAnswerText(QUESTIONS, { choice: ["strict", "flexible"] })).toBe(
      "Strict schemas (Recommended), UI flexibility",
    );
    // An answer whose question did not load still reads as its text.
    expect(nukoAnswerText([], { other: "Yes" })).toBe("Yes");
    expect(nukoAnswerText(QUESTIONS, {})).toBe("");
  });

  it("reads how an approval ended from its request", () => {
    expect(nukoApprovalOutcome({ status: "resolved", decision: "accept" })).toBe("approved");
    expect(nukoApprovalOutcome({ status: "resolved", decision: "acceptForSession" })).toBe(
      "allowed-session",
    );
    expect(nukoApprovalOutcome({ status: "resolved", decision: "decline" })).toBe("declined");
    expect(nukoApprovalOutcome({ status: "expired" })).toBe("closed");
    expect(nukoApprovalOutcome({ status: "pending" })).toBe("unknown");
    expect(nukoApprovalOutcome(undefined)).toBe("unknown");
  });
});
