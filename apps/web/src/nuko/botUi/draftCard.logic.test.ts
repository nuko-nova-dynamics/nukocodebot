import type { NukoBotDraft, NukoBotQuestion } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  NUKO_DRAFT_DISCARD_ANSWER,
  nukoDraftCardView,
  nukoDraftEditOf,
  nukoDraftEdited,
  nukoDraftSendAnswer,
  nukoDraftSendBlock,
} from "./draftCard.logic";

const draft: NukoBotDraft = {
  kind: "email",
  to: "dana@acme.example",
  subject: "Sunday livestream",
  body: "Hi Dana,\n\nYes, the new booth works.",
};

const card = (over: Partial<NukoBotQuestion> = {}): NukoBotQuestion => ({
  questionId: "q-1",
  createdAt: "2026-12-09T15:00:00.000Z",
  question: "Send this reply to Dana?",
  options: [{ label: "Send" }, { label: "Discard" }],
  status: "open",
  answer: null,
  answeredAt: null,
  delivery: null,
  unanchored: false,
  draft,
  ...over,
});

describe("draft card", () => {
  it("sends the draft as Julio left it, keeping the recipient", () => {
    const edit = { ...nukoDraftEditOf(draft), body: "Hi Dana,\n\nSee you Sunday." };
    expect(nukoDraftEdited(draft, nukoDraftEditOf(draft))).toBe(false);
    expect(nukoDraftEdited(draft, edit)).toBe(true);
    expect(nukoDraftSendAnswer(draft, edit)).toEqual({
      option: 0,
      draft: { ...draft, body: "Hi Dana,\n\nSee you Sunday." },
    });
    expect(NUKO_DRAFT_DISCARD_ANSWER).toEqual({ option: 1 });
    // A message has no subject line, and an edit cannot add one.
    const message: NukoBotDraft = { kind: "message", to: "Dana (WhatsApp)", body: "On my way." };
    expect(nukoDraftSendAnswer(message, { subject: "Hi", body: "Running late." })).toEqual({
      option: 0,
      draft: { kind: "message", to: "Dana (WhatsApp)", body: "Running late." },
    });
  });

  it("blocks Send on an empty or oversized edit", () => {
    expect(nukoDraftSendBlock(draft, nukoDraftEditOf(draft))).toBeNull();
    expect(nukoDraftSendBlock(draft, { ...nukoDraftEditOf(draft), body: "  \n" })).toBe("empty");
    expect(nukoDraftSendBlock(draft, { ...nukoDraftEditOf(draft), body: "x".repeat(4_001) })).toBe(
      "too-long",
    );
    expect(nukoDraftSendBlock(draft, { subject: "Two\nlines", body: draft.body })).toBe(
      "subject-line",
    );
  });

  it("shows the final state, from this device or another", () => {
    expect(nukoDraftCardView(undefined, draft)).toEqual({ status: "unknown" });
    expect(nukoDraftCardView(card(), draft)).toEqual({ status: "open" });
    const sentDraft = { ...draft, body: "See you Sunday." };
    const answered = {
      status: "answered" as const,
      answeredAt: "2026-12-09T15:01:00.000Z",
      delivery: "pending" as const,
    };
    expect(
      nukoDraftCardView(
        card({ ...answered, answer: { option: 0 }, picked: [0], sentDraft }),
        draft,
      ),
    ).toEqual({ status: "sent", draft: sentDraft, edited: true, delivery: "waiting" });
    expect(
      nukoDraftCardView(
        card({ ...answered, delivery: "delivered", answer: { option: 1 }, picked: [1] }),
        draft,
      ),
    ).toEqual({ status: "discarded", delivery: "delivered" });
    expect(
      nukoDraftCardView(
        card({ ...answered, delivery: "failed", answer: { text: "Make it shorter." } }),
        draft,
      ),
    ).toEqual({ status: "answered", text: "Make it shorter.", delivery: "failed" });
    expect(
      nukoDraftCardView(
        card({
          ...answered,
          delivery: "delivered",
          closed: { by: "bot", reason: "Sent from Gmail" },
        }),
        draft,
      ),
    ).toEqual({ status: "closed", by: "bot", reason: "Sent from Gmail" });
  });
});
