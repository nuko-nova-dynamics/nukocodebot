import { describe, expect, it } from "vite-plus/test";

import type { NukoBotQuestion } from "@t3tools/contracts";

import {
  nukoAnswerTarget,
  nukoComposerQuestions,
  nukoKeyedLines,
  nukoMemorySaveView,
  nukoOpenQuestionIds,
  nukoQuestionCardView,
} from "./chatCards.ts";

const card = (questionId: string, createdAt: string, fields: Partial<NukoBotQuestion> = {}) =>
  ({
    questionId,
    createdAt,
    question: `Question ${questionId}?`,
    options: [{ label: "Yes" }, { label: "No" }],
    status: "open",
    answer: null,
    answeredAt: null,
    delivery: null,
    unanchored: false,
    ...fields,
  }) satisfies NukoBotQuestion;

const save = { saveId: "s1", removed: [], kept: [] } as const;

describe("Nuko chat cards", () => {
  it("offers Undo, then says what Undo removed and what it kept", () => {
    expect(nukoMemorySaveView(undefined)).toEqual({ outcome: null, button: null });
    expect(nukoMemorySaveView({ ...save, status: "saved" })).toEqual({
      outcome: null,
      button: "undo",
    });
    expect(nukoMemorySaveView({ ...save, status: "removed", removed: ["hindsight"] })).toEqual({
      outcome: { kind: "removed" },
      button: null,
    });
    expect(
      nukoMemorySaveView({
        ...save,
        status: "partly_removed",
        removed: ["hindsight", "honcho"],
        kept: [{ engine: "graphiti", reason: "down" }],
      }),
    ).toEqual({
      outcome: { kind: "partly_removed", removed: "Hindsight, Honcho", kept: "Graphiti: down" },
      button: "retry",
    });
    expect(
      nukoMemorySaveView({
        ...save,
        status: "saved",
        kept: [{ engine: "hindsight", reason: "timed out" }],
      }),
    ).toEqual({ outcome: { kind: "not_removed", kept: "Hindsight: timed out" }, button: "retry" });
  });

  it("keys repeated lines apart", () => {
    expect(nukoKeyedLines("added", ["a", "b", "a"]).map((line) => line.key)).toEqual([
      "added:1:a",
      "added:1:b",
      "added:2:a",
    ]);
  });

  // Codex round 4, finding 4: typing for card A, then A answered elsewhere, sent the draft to B.
  it("never moves a draft to another card once the picked one is answered elsewhere", () => {
    const a = card("a", "2026-12-03T10:00:00.000Z");
    const b = card("b", "2026-12-03T11:00:00.000Z");
    const picked = { kind: "card", questionId: "a", openIds: nukoOpenQuestionIds([a, b]) } as const;
    expect(nukoAnswerTarget([a, b], picked)?.questionId).toBe("a");
    const answeredA = { ...a, status: "answered" as const, answer: { option: 0 } };
    expect(nukoAnswerTarget([answeredA, b], picked)).toBeNull();
    // A card that arrives after the pick takes typed words again.
    const c = card("c", "2026-12-03T12:00:00.000Z");
    expect(nukoAnswerTarget([answeredA, b, c], picked)?.questionId).toBe("c");
    expect(nukoAnswerTarget([a, b], undefined)?.questionId).toBe("b");
  });

  it("says whether the Bot has the answer, and lists cards the chat cannot draw", () => {
    const answered = (delivery: NukoBotQuestion["delivery"]) =>
      card("a", "2026-12-03T10:00:00.000Z", {
        status: "answered",
        answer: { text: "Friday" },
        delivery,
        unanchored: true,
      });
    expect(nukoQuestionCardView(answered("sent"))).toMatchObject({ delivery: "waiting" });
    expect(nukoQuestionCardView(answered("failed"))).toMatchObject({ delivery: "failed" });
    expect(nukoQuestionCardView(answered("delivered"))).toMatchObject({
      text: "Friday",
      delivery: "delivered",
    });
    const open = card("b", "2026-12-03T09:00:00.000Z", { unanchored: true });
    expect(
      nukoComposerQuestions([answered("delivered"), answered("failed"), open, card("c", "x")]).map(
        (question) => [question.questionId, question.delivery],
      ),
    ).toEqual([
      ["b", null],
      ["a", "failed"],
    ]);
  });
});
