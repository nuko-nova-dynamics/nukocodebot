import { describe, expect, it } from "vite-plus/test";

import type { NukoBotQuestion } from "@t3tools/contracts";

import {
  nukoAnswerOnDraftStart,
  nukoAnswerTarget,
  nukoComposerAnswerState,
  nukoComposerQuestions,
  nukoDraftAnswerMeta,
  nukoDraftCanAnswerByText,
  nukoNextDraftAnswerBinding,
  nukoOpenQuestionIds,
  nukoQuestionCardView,
  nukoQuestionTicks,
  nukoTypedAnswer,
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

describe("Nuko chat cards", () => {
  const b = card("b", "2026-12-03T10:00:00.000Z", { question: "Use staging?" });
  const a = card("a", "2026-12-03T11:00:00.000Z", { question: "Ship tonight?" });
  const answeredA = { ...a, status: "answered" as const, answer: { option: 0 } };
  const boundToA = { kind: "question", questionId: "a", question: "Ship tonight?" } as const;
  const metaOf = (
    text: string,
    opts?: { hasAttachmentsOrContext?: boolean; freshContext?: boolean; maxChars?: number },
  ) =>
    nukoDraftAnswerMeta({
      text,
      hasAttachmentsOrContext: opts?.hasAttachmentsOrContext ?? false,
      freshContext: opts?.freshContext ?? false,
      maxChars: opts?.maxChars ?? 4000,
    });

  it("targets the picked card while open, falls back to newest open, and honors detach until a new card arrives", () => {
    const pickedB = { kind: "card", questionId: "b" } as const;
    const answeredB = { ...b, status: "answered" as const, answer: { option: 0 } };
    expect(nukoAnswerTarget([b, a], pickedB)?.questionId).toBe("b");
    expect(nukoAnswerTarget([answeredB, a], pickedB)?.questionId).toBe("a");
    const detached = { kind: "detached", openIds: nukoOpenQuestionIds([b, a]) } as const;
    expect(nukoAnswerTarget([b, a], detached)).toBeNull();
    expect(
      nukoAnswerTarget([b, a, card("c", "2026-12-03T12:00:00.000Z")], detached)?.questionId,
    ).toBe("c");
  });

  it.each([
    [
      "empty composer previews newest open card",
      [b, a],
      metaOf(""),
      null,
      { kind: "answering", questionId: "a", question: "Ship tonight?" },
    ],
    [
      "remote answer enters answered with next=B",
      [b, answeredA],
      metaOf("Only after the release."),
      boundToA,
      {
        kind: "answered",
        questionId: "a",
        question: "Ship tonight?",
        next: { questionId: "b", question: "Use staging?" },
      },
    ],
    [
      "attachment does not bypass closed-card warning",
      [b, answeredA],
      metaOf("Only after the release.", { hasAttachmentsOrContext: true }),
      boundToA,
      { kind: "answered", questionId: "a", question: "Ship tonight?", next: null },
    ],
    [
      "overlong draft does not bypass closed-card warning",
      [b, answeredA],
      metaOf("x".repeat(4001)),
      boundToA,
      { kind: "answered", questionId: "a", question: "Ship tonight?", next: null },
    ],
    [
      "reload before live questions keeps binding to A",
      undefined,
      metaOf("Only after the release."),
      boundToA,
      { kind: "answering", questionId: "a", question: "Ship tonight?" },
    ],
    [
      "older server without question cards (null) clears bar",
      null,
      metaOf("Only after the release."),
      boundToA,
      { kind: "none" },
    ],
    [
      "card rotated out of live window still names A",
      [],
      metaOf("Only after the release."),
      boundToA,
      { kind: "answered", questionId: "a", question: "Ship tonight?", next: null },
    ],
    [
      "message-bound draft is never claimed by open cards",
      [b, a],
      metaOf("Check the logs"),
      { kind: "message" } as const,
      { kind: "none" },
    ],
    [
      "legacy unbound draft is never claimed by open cards",
      [b, a],
      metaOf("Check the logs"),
      null,
      { kind: "none" },
    ],
    ["slash command hides bar", [b, a], metaOf("/clear"), boundToA, { kind: "none" }],
    [
      "pre-feed bound draft with attachment holds as loading",
      undefined,
      metaOf("Only after the release.", { hasAttachmentsOrContext: true }),
      boundToA,
      { kind: "loading", questionId: "a", question: "Ship tonight?" },
    ],
    [
      "pre-feed overlong bound draft holds as loading",
      undefined,
      metaOf("x".repeat(4001)),
      boundToA,
      { kind: "loading", questionId: "a", question: "Ship tonight?" },
    ],
  ] as const)("nukoComposerAnswerState: %s", (_label, questions, meta, binding, expected) => {
    expect(nukoComposerAnswerState({ questions, choice: undefined, meta, binding })).toEqual(
      expected,
    );
  });

  it("locks binding on draft start, preserves across edits, clears on empty, and rejects ineligible drafts", () => {
    const preview = nukoComposerAnswerState({
      questions: [b, a],
      choice: undefined,
      meta: metaOf(""),
      binding: null,
    });
    expect(nukoAnswerOnDraftStart(preview)).toEqual(boundToA);
    expect(nukoNextDraftAnswerBinding("", null, "O", boundToA)).toEqual(boundToA);
    expect(
      nukoNextDraftAnswerBinding("Only", boundToA, "Only!", {
        kind: "question",
        questionId: "b",
        question: "Use staging?",
      }),
    ).toEqual(boundToA);
    expect(nukoNextDraftAnswerBinding("Only!", boundToA, "   ", boundToA)).toBeNull();
    expect(
      nukoDraftCanAnswerByText({
        text: "/clear",
        hasAttachmentsOrContext: false,
        freshContext: false,
        maxChars: 4000,
      }),
    ).toBe(false);
    expect(
      nukoDraftCanAnswerByText({
        text: "Only after the release.",
        hasAttachmentsOrContext: false,
        freshContext: true,
        maxChars: 4000,
      }),
    ).toBe(false);
  });

  it("reports delivery state and filters unanchored composer cards", () => {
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
        (q) => [q.questionId, q.delivery],
      ),
    ).toEqual([
      ["b", null],
      ["a", "failed"],
    ]);
  });

  it("sends typed words with the options ticked on a multiple-choice card", () => {
    nukoQuestionTicks.toggle("multi", 2);
    nukoQuestionTicks.toggle("multi", 0);
    nukoQuestionTicks.toggle("multi", 1);
    nukoQuestionTicks.toggle("multi", 1);
    expect(nukoTypedAnswer(nukoQuestionTicks.get("multi"), "And the Mac")).toEqual({
      options: [0, 2],
      text: "And the Mac",
    });
    nukoQuestionTicks.clear("multi");
    expect(nukoTypedAnswer(nukoQuestionTicks.get("multi"), "Friday")).toEqual({ text: "Friday" });
    // An answered multiple-choice card shows every option Julio picked, and his words.
    const answered = card("m", "2026-12-03T10:00:00.000Z", {
      multiSelect: true,
      status: "answered",
      answer: { text: "And the Mac" },
      picked: [0, 2],
      delivery: "delivered",
    });
    expect(nukoQuestionCardView(answered)).toMatchObject({ picked: [0, 2], text: "And the Mac" });
  });

  it("restores saved ticks after a restart without undoing ticks made since", () => {
    nukoQuestionTicks.toggle("fresh", 1);
    nukoQuestionTicks.hydrate({ fresh: [4], saved: [0, 3], broken: "x" });
    expect(nukoQuestionTicks.get("fresh")).toEqual([1]);
    expect(nukoQuestionTicks.get("saved")).toEqual([0, 3]);
    expect(nukoQuestionTicks.get("broken")).toEqual([]);
    expect(nukoQuestionTicks.snapshot()).toEqual({ fresh: [1], saved: [0, 3] });
    nukoQuestionTicks.clear("fresh");
    nukoQuestionTicks.clear("saved");
  });
});
