import { describe, expect, it } from "vite-plus/test";

import type { NukoBotQuestion } from "@t3tools/contracts";

import {
  nukoAnswerOnDraftStart,
  nukoAnswerTarget,
  nukoComposerAnswerState,
  nukoComposerQuestions,
  nukoDraftAnswerMeta,
  nukoDraftCanAnswerByText,
  nukoKeyedLines,
  nukoMemorySaveView,
  nukoNextDraftAnswerBinding,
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

  it("targets the picked card while it is open, then the newest open card again", () => {
    const a = card("a", "2026-12-03T10:00:00.000Z");
    const b = card("b", "2026-12-03T11:00:00.000Z");
    const picked = { kind: "card", questionId: "a" } as const;
    expect(nukoAnswerTarget([a, b], picked)?.questionId).toBe("a");
    const answeredA = { ...a, status: "answered" as const, answer: { option: 0 } };
    // Words typed for A do not follow: clients check which card they were typed for.
    expect(nukoAnswerTarget([answeredA, b], picked)?.questionId).toBe("b");
    const detached = { kind: "detached", openIds: nukoOpenQuestionIds([a, b]) } as const;
    expect(nukoAnswerTarget([a, b], detached)).toBeNull();
    const c = card("c", "2026-12-03T12:00:00.000Z");
    expect(nukoAnswerTarget([a, b, c], detached)?.questionId).toBe("c");
  });

  it("holds a non-empty draft on its card when that card closes elsewhere instead of silently retargeting", () => {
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

    // Empty composer previews the newest open card, and starting to type locks onto it.
    const emptyState = nukoComposerAnswerState({
      questions: [b, a],
      choice: undefined,
      meta: metaOf(""),
      binding: null,
    });
    expect(emptyState).toEqual({ kind: "answering", questionId: "a", question: "Ship tonight?" });
    expect(nukoAnswerOnDraftStart(emptyState)).toEqual(boundToA);

    // Card A is answered remotely while B is still open: state enters `answered` with `next: B`.
    expect(
      nukoComposerAnswerState({
        questions: [b, answeredA],
        choice: undefined,
        meta: metaOf("Only after the release."),
        binding: boundToA,
      }),
    ).toEqual({
      kind: "answered",
      questionId: "a",
      question: "Ship tonight?",
      next: { questionId: "b", question: "Use staging?" },
    });

    // Adding an attachment or exceeding max length must NOT bypass the closed-card warning.
    expect(
      nukoComposerAnswerState({
        questions: [b, answeredA],
        choice: undefined,
        meta: metaOf("Only after the release.", { hasAttachmentsOrContext: true }),
        binding: boundToA,
      }),
    ).toEqual({
      kind: "answered",
      questionId: "a",
      question: "Ship tonight?",
      next: null,
    });
    expect(
      nukoComposerAnswerState({
        questions: [b, answeredA],
        choice: undefined,
        meta: metaOf("x".repeat(4001)),
        binding: boundToA,
      }),
    ).toEqual({
      kind: "answered",
      questionId: "a",
      question: "Ship tonight?",
      next: null,
    });

    // Reload before live questions arrive: stays bound to A rather than dropping to message or B.
    expect(
      nukoComposerAnswerState({
        questions: undefined,
        choice: undefined,
        meta: metaOf("Only after the release."),
        binding: boundToA,
      }),
    ).toEqual({ kind: "answering", questionId: "a", question: "Ship tonight?" });

    // Settled response from an older server without question cards (`null`) clears the bar.
    expect(
      nukoComposerAnswerState({
        questions: null,
        choice: undefined,
        meta: metaOf("Only after the release."),
        binding: boundToA,
      }),
    ).toEqual({ kind: "none" });

    // Card A answered and rotated out of the live window still names A from the persisted binding.
    expect(
      nukoComposerAnswerState({
        questions: [],
        choice: undefined,
        meta: metaOf("Only after the release."),
        binding: boundToA,
      }),
    ).toEqual({ kind: "answered", questionId: "a", question: "Ship tonight?", next: null });

    // A draft bound to "message" (or legacy draft with no binding) is never claimed by open cards.
    expect(
      nukoComposerAnswerState({
        questions: [b, a],
        choice: undefined,
        meta: metaOf("Check the logs"),
        binding: { kind: "message" },
      }),
    ).toEqual({ kind: "none" });
    expect(
      nukoComposerAnswerState({
        questions: [b, a],
        choice: undefined,
        meta: metaOf("Check the logs"),
        binding: null,
      }),
    ).toEqual({ kind: "none" });

    // Ineligible drafts (slash commands, attachments, fresh session, over-long text) hide the bar.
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
    expect(
      nukoComposerAnswerState({
        questions: [b, a],
        choice: undefined,
        meta: metaOf("/clear"),
        binding: boundToA,
      }),
    ).toEqual({ kind: "none" });

    // Before the card feed arrives after reload, hold a question-bound draft with attachments or
    // >4000 chars as loading instead of letting an ordinary Send bypass a card closed while away.
    expect(
      nukoComposerAnswerState({
        questions: undefined,
        choice: undefined,
        meta: metaOf("Only after the release.", { hasAttachmentsOrContext: true }),
        binding: boundToA,
      }),
    ).toEqual({ kind: "loading", questionId: "a", question: "Ship tonight?" });
    expect(
      nukoComposerAnswerState({
        questions: undefined,
        choice: undefined,
        meta: metaOf("x".repeat(4001)),
        binding: boundToA,
      }),
    ).toEqual({ kind: "loading", questionId: "a", question: "Ship tonight?" });

    // Binding transitions: lock on empty->non-empty, preserve across edits, clear on empty.
    expect(nukoNextDraftAnswerBinding("", null, "O", boundToA)).toEqual(boundToA);
    expect(
      nukoNextDraftAnswerBinding("Only", boundToA, "Only!", {
        kind: "question",
        questionId: "b",
        question: "Use staging?",
      }),
    ).toEqual(boundToA);
    expect(nukoNextDraftAnswerBinding("Only!", boundToA, "   ", boundToA)).toBeNull();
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
