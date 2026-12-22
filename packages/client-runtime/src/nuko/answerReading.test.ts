import type { NukoBotQuestion } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { nukoAnswerReading } from "./answerReading.ts";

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

it("has nothing to say for a question that is still open or unknown", () => {
  expect(nukoAnswerReading(card({ status: "open" }))).toBeNull();
  expect(nukoAnswerReading(undefined)).toBeNull();
});
