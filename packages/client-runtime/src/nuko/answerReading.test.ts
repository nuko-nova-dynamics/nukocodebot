import type { NukoBotQuestion } from "@t3tools/contracts/nuko/botChat";
import { nukoQuestionAnswerMessageId } from "@t3tools/shared/nuko/chatCards";
import { expect, it } from "vite-plus/test";

import { nukoAnswerReading, nukoAnswersInChat, nukoChatTellsAnswer } from "./answerReading.ts";

const card = (extra: Record<string, unknown>) =>
  ({
    questionId: "q",
    question: "Which of these should I stop reporting?",
    options: [{ label: "Weather (Recommended)" }, { label: "Store ranking" }],
    createdAt: "2026-12-01T10:00:00.000Z",
    status: "answered",
    answer: null,
    ...extra,
  }) as unknown as NukoBotQuestion;

it("reads an answered question as the words the owner picked, without letters", () => {
  expect(nukoAnswerReading(card({ picked: [0] }))).toEqual({ kind: "text", text: "Weather" });
  expect(nukoAnswerReading(card({ picked: [0, 1] }))).toEqual({
    kind: "text",
    text: "Weather, Store ranking",
  });
});

it("leaves an answer on its card until the chat shows it, and again when it did not arrive", () => {
  const sent = (...attempts: ReadonlyArray<string>) =>
    nukoAnswersInChat(
      attempts.map((status, attempt) => ({
        item: {
          type: "user_message",
          messageId: nukoQuestionAnswerMessageId("q", attempt),
          inputIntent: "queued_turn",
          status,
        } as never,
      })),
    );
  expect(nukoChatTellsAnswer(card({ delivery: "sent" }), sent("pending"))).toBe(false);
  expect(nukoChatTellsAnswer(card({ delivery: "sent" }), sent("completed"))).toBe(true);
  expect(nukoChatTellsAnswer(card({ delivery: "sent" }), sent("completed", "pending"))).toBe(false);
  expect(nukoChatTellsAnswer(card({ delivery: "delivered" }), [])).toBe(true);
  expect(nukoChatTellsAnswer(card({ delivery: "failed" }), sent("completed"))).toBe(false);
});

it("has nothing to say for a question that is still open or unknown", () => {
  expect(nukoAnswerReading(card({ status: "open" }))).toBeNull();
  expect(nukoAnswerReading(undefined)).toBeNull();
});
