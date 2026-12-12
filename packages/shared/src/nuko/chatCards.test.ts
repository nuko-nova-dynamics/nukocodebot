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
  nukoNormalizeDraftAnswerBinding,
  nukoQuestionAnswerDisplayText,
  nukoQuestionAnswerMessageId,
  nukoQuestionAnswerQuestionId,
  nukoQuestionCardView,
  nukoQuestionTicks,
  nukoResolveDictationBinding,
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
  const boundToA = {
    kind: "question",
    questionId: "a",
    question: "Ship tonight?",
    explicit: true,
  } as const;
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

  it("targets only an explicitly picked open card and never auto-targets or falls back to another card", () => {
    const pickedB = { kind: "card", questionId: "b" } as const;
    const answeredB = { ...b, status: "answered" as const, answer: { option: 0 } };
    expect(nukoAnswerTarget([b, a], undefined)).toBeNull();
    expect(nukoAnswerTarget([b, a], pickedB)?.questionId).toBe("b");
    expect(nukoAnswerTarget([answeredB, a], pickedB)).toBeNull();
  });

  it.each([
    [
      "empty composer with open cards stays a plain message until a card is picked",
      [b, a],
      undefined,
      metaOf(""),
      null,
      { kind: "none" },
    ],
    [
      "empty composer previews the card explicitly picked via Something else",
      [b, a],
      { kind: "card", questionId: "a" } as const,
      metaOf(""),
      null,
      { kind: "answering", questionId: "a", question: "Ship tonight?" },
    ],
    [
      "remote answer enters answered with next=B",
      [b, answeredA],
      undefined,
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
      undefined,
      metaOf("Only after the release.", { hasAttachmentsOrContext: true }),
      boundToA,
      { kind: "answered", questionId: "a", question: "Ship tonight?", next: null },
    ],
    [
      "overlong draft does not bypass closed-card warning",
      [b, answeredA],
      undefined,
      metaOf("x".repeat(4001)),
      boundToA,
      { kind: "answered", questionId: "a", question: "Ship tonight?", next: null },
    ],
    [
      "reload before live questions keeps binding to A",
      undefined,
      undefined,
      metaOf("Only after the release."),
      boundToA,
      { kind: "answering", questionId: "a", question: "Ship tonight?" },
    ],
    [
      "older server without question cards (null) clears bar",
      null,
      undefined,
      metaOf("Only after the release."),
      boundToA,
      { kind: "none" },
    ],
    [
      "card rotated out of live window still names A",
      [],
      undefined,
      metaOf("Only after the release."),
      boundToA,
      { kind: "answered", questionId: "a", question: "Ship tonight?", next: null },
    ],
    [
      "message-bound draft is never claimed by open cards",
      [b, a],
      undefined,
      metaOf("Check the logs"),
      { kind: "message" } as const,
      { kind: "none" },
    ],
    [
      "legacy unbound draft is never claimed by open cards",
      [b, a],
      undefined,
      metaOf("Check the logs"),
      null,
      { kind: "none" },
    ],
    [
      "legacy persisted question binding without explicit flag never auto-answers an open card",
      [b, a],
      undefined,
      metaOf("Check the logs"),
      { kind: "question", questionId: "a", question: "Ship tonight?" } as never,
      { kind: "none" },
    ],
    ["slash command hides bar", [b, a], undefined, metaOf("/clear"), boundToA, { kind: "none" }],
    [
      "pre-feed bound draft with attachment holds as loading",
      undefined,
      undefined,
      metaOf("Only after the release.", { hasAttachmentsOrContext: true }),
      boundToA,
      { kind: "loading", questionId: "a", question: "Ship tonight?" },
    ],
    [
      "pre-feed overlong bound draft holds as loading",
      undefined,
      undefined,
      metaOf("x".repeat(4001)),
      boundToA,
      { kind: "loading", questionId: "a", question: "Ship tonight?" },
    ],
  ] as const)(
    "nukoComposerAnswerState: %s",
    (_label, questions, choice, meta, binding, expected) => {
      expect(nukoComposerAnswerState({ questions, choice, meta, binding })).toEqual(expected);
    },
  );

  it("locks binding on draft start, preserves across edits, clears on empty, and rejects ineligible drafts", () => {
    const plain = nukoComposerAnswerState({
      questions: [b, a],
      choice: undefined,
      meta: metaOf(""),
      binding: null,
    });
    expect(nukoAnswerOnDraftStart(plain)).toEqual({ kind: "message" });
    const picked = nukoComposerAnswerState({
      questions: [b, a],
      choice: { kind: "card", questionId: "a" },
      meta: metaOf(""),
      binding: null,
    });
    expect(nukoAnswerOnDraftStart(picked)).toEqual(boundToA);
    expect(nukoNextDraftAnswerBinding("", null, "O", boundToA)).toEqual(boundToA);
    expect(
      nukoNextDraftAnswerBinding("Only", boundToA, "Only!", {
        kind: "question",
        questionId: "b",
        question: "Use staging?",
        explicit: true,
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
    // Legacy bindings without explicit: true are dropped while keeping explicit & message bindings.
    expect(
      nukoNormalizeDraftAnswerBinding({
        kind: "question",
        questionId: "a",
        question: "Ship tonight?",
      }),
    ).toBeNull();
    expect(nukoNormalizeDraftAnswerBinding(boundToA)).toEqual(boundToA);
    expect(nukoNormalizeDraftAnswerBinding({ kind: "message" })).toEqual({ kind: "message" });
  });

  it("honors a later Send-a-message-instead or card switch when dictation finishes", () => {
    const boundToB = {
      kind: "question",
      questionId: "b",
      question: "Use staging?",
      explicit: true,
    } as const;
    // Tapped "Something else" on A -> started dictation -> tapped "Send a message instead".
    expect(
      nukoResolveDictationBinding({
        captured: boundToA,
        currentChoice: undefined,
        currentOnStart: { kind: "message" },
      }),
    ).toEqual({ kind: "message" });
    // Same, then navigated away before transcription finished.
    expect(
      nukoResolveDictationBinding({
        captured: boundToA,
        currentChoice: undefined,
        currentOnStart: undefined,
      }),
    ).toEqual({ kind: "message" });
    // Still targeting A when transcription finishes.
    expect(
      nukoResolveDictationBinding({
        captured: boundToA,
        currentChoice: { kind: "card", questionId: "a" },
        currentOnStart: boundToA,
      }),
    ).toEqual(boundToA);
    // Started in plain mode, then explicitly picked B during dictation.
    expect(
      nukoResolveDictationBinding({
        captured: { kind: "message" },
        currentChoice: { kind: "card", questionId: "b" },
        currentOnStart: boundToB,
      }),
    ).toEqual(boundToB);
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

  it("parses question ids and compact display text from card-answer messages", () => {
    expect(nukoQuestionAnswerQuestionId(nukoQuestionAnswerMessageId("q-1", 0))).toBe("q-1");
    expect(nukoQuestionAnswerQuestionId(nukoQuestionAnswerMessageId("q-1", 2))).toBe("q-1");
    expect(nukoQuestionAnswerQuestionId("nuko-question-answer:")).toBeNull();
    expect(nukoQuestionAnswerQuestionId("message:regular")).toBeNull();

    const singleCard = card("q-1", "2026-12-03T10:00:00.000Z", {
      options: [
        { label: "API token on each" },
        { label: "Full sign-in on each", detail: "Run instabox login on both" },
      ],
      status: "answered",
      answer: { option: 1 },
      picked: [1],
      delivery: "sent",
    });
    expect(
      nukoQuestionAnswerDisplayText(
        "> Instabox: buypower and hopper can't reach Pro.\n>\n> B. Full sign-in on each\n> Run instabox login on both\n\nB",
        singleCard,
      ),
    ).toBe("B. Full sign-in on each");

    const multiWithTrickyDetail = card("q-multi", "2026-12-03T10:00:00.000Z", {
      multiSelect: true,
      options: [{ label: "First", detail: "B. Not the second option" }, { label: "Second" }],
      status: "answered",
      answer: { text: "And the Mac app." },
      picked: [0, 1],
      delivery: "sent",
    });
    expect(
      nukoQuestionAnswerDisplayText(
        "> Pick any\n>\n> A. First\n> B. Not the second option\n> B. Second\n\nA, B\n\nAnd the Mac app.",
        multiWithTrickyDetail,
      ),
    ).toBe("A. First, B. Second: And the Mac app.");

    // Without structured card state, never copy Bot-authored lines out of the quote.
    expect(nukoQuestionAnswerDisplayText("> Context.\n>\n> B. Apply to prod\n\nB")).toBe("B");
    expect(
      nukoQuestionAnswerDisplayText(
        "> Pick any\n>\n> A. First\n> B. Not the second option\n> B. Second\n\nA, B",
      ),
    ).toBe("A, B");
    expect(
      nukoQuestionAnswerDisplayText("> Enable nightly checks?\n\nOnly on weekdays, skip weekends."),
    ).toBe("Only on weekdays, skip weekends.");
  });

  it("renders closed cards as dismissed or resolved, excludes them from composer cards, and holds bound drafts", () => {
    const dismissed = card("d", "2026-12-03T10:00:00.000Z", {
      status: "answered",
      delivery: "delivered",
      unanchored: true,
      closed: { by: "julio" },
    });
    const resolved = card("r", "2026-12-03T11:00:00.000Z", {
      status: "answered",
      delivery: "delivered",
      unanchored: true,
      closed: { by: "bot", reason: "Julio answered in chat" },
    });
    const open = card("o", "2026-12-03T12:00:00.000Z", { unanchored: true });

    expect(nukoQuestionCardView(dismissed)).toEqual({
      status: "closed",
      by: "julio",
      reason: null,
    });
    expect(nukoQuestionCardView(resolved)).toEqual({
      status: "closed",
      by: "bot",
      reason: "Julio answered in chat",
    });
    expect(nukoComposerQuestions([dismissed, resolved, open]).map((q) => q.questionId)).toEqual([
      "o",
    ]);
    expect(
      nukoComposerAnswerState({
        questions: [resolved, open],
        choice: undefined,
        meta: {
          hasText: true,
          isSlash: false,
          isOverlong: false,
          hasAttachmentsOrContext: false,
          freshContext: false,
        },
        binding: { kind: "question", questionId: "r", question: "Question r?", explicit: true },
      }),
    ).toEqual({
      kind: "answered",
      questionId: "r",
      question: "Question r?",
      closed: true,
      next: { questionId: "o", question: "Question o?" },
    });
  });

  it("exposes answeredBy on chief-answered cards and null on owner-answered cards", () => {
    const chiefAnswered = card("c", "2026-12-12T08:00:00.000Z", {
      status: "answered",
      answer: { option: 0 },
      picked: [0],
      answeredBy: {
        botThreadId: "bot-nico" as NukoBotQuestion["answeredBy"] extends { botThreadId: infer T }
          ? T
          : never,
        name: "Nico",
      },
      answeredAt: "2026-12-12T08:00:00.000Z",
      delivery: "delivered",
    });
    const ownerAnswered = card("u", "2026-12-12T08:00:00.000Z", {
      status: "answered",
      answer: { option: 1 },
      picked: [1],
      answeredAt: "2026-12-12T08:00:00.000Z",
      delivery: "delivered",
    });
    expect(nukoQuestionCardView(chiefAnswered)).toEqual({
      status: "answered",
      picked: [0],
      text: null,
      delivery: "delivered",
      answeredBy: { botThreadId: "bot-nico", name: "Nico" },
    });
    expect(nukoQuestionCardView(ownerAnswered)).toEqual({
      status: "answered",
      picked: [1],
      text: null,
      delivery: "delivered",
      answeredBy: null,
    });
  });
});
