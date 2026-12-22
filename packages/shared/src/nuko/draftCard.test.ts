import type { NukoBotDraft, NukoBotQuestion } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  NUKO_DRAFT_DISCARD_ANSWER,
  nukoDraftAddress,
  nukoDraftCardView,
  nukoDraftSplitAddresses,
  nukoDraftToLine,
  nukoDraftEditOf,
  nukoDraftEdited,
  nukoDraftSendAnswer,
  nukoChangedDraftFields,
  nukoChangedWords,
  nukoDraftSendBlock,
} from "./draftCard.ts";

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
  it("sends the draft as Alex left it, keeping the recipient", () => {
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
    ).toEqual({ status: "sent", draft: sentDraft, edited: true, delivery: "waiting", mail: null });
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

const email: NukoBotDraft = {
  kind: "email",
  to: "management@acme-fitness.example",
  subject: "Membership freeze",
  body: "Please freeze my membership.",
  mail: {
    from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
    to: ["management@acme-fitness.example"],
    context: { mode: "reply", threadId: "thr_9" },
  },
};

describe("email draft fields", () => {
  it("reads addresses as typed or pasted", () => {
    expect(nukoDraftAddress(" ana@example.com ")).toBe("ana@example.com");
    expect(nukoDraftAddress('"Ana Ruiz" <ana@example.com>')).toBe("Ana Ruiz <ana@example.com>");
    expect(nukoDraftAddress("Ana")).toBeNull();
    expect(nukoDraftAddress("ana@example")).toBeNull();
    expect(nukoDraftSplitAddresses("ana@example.com; Bo <bo@x.example>, nope\n")).toEqual({
      addresses: ["ana@example.com", "Bo <bo@x.example>"],
      rest: "nope",
    });
    expect(nukoDraftToLine({ to: [], cc: [], bcc: ["me@example.com"] })).toBe(
      "Bcc: me@example.com",
    );
  });

  it("sends the mail fields Alex left, with a To line written from them, and what it answers kept", () => {
    const edit = nukoDraftEditOf(email);
    expect(nukoDraftEdited(email, edit)).toBe(false);
    const changed = {
      ...edit,
      mail: {
        ...edit.mail!,
        from: { mailboxId: "mb_gmail", address: "alex@gmail.example" },
        to: [...edit.mail!.to, "Ana <ana@example.com>"],
        bcc: ["me@example.com"],
      },
    };
    expect(nukoDraftEdited(email, changed)).toBe(true);
    expect(nukoDraftSendAnswer(email, changed)).toEqual({
      option: 0,
      draft: {
        ...email,
        to: "management@acme-fitness.example, Ana <ana@example.com>",
        mail: {
          from: { mailboxId: "mb_gmail", address: "alex@gmail.example" },
          to: ["management@acme-fitness.example", "Ana <ana@example.com>"],
          bcc: ["me@example.com"],
          context: { mode: "reply", threadId: "thr_9" },
        },
      },
    });
  });

  it("blocks Send with no recipient, a bad address, or too many files", () => {
    const edit = nukoDraftEditOf(email);
    expect(nukoDraftSendBlock(email, { ...edit, mail: { ...edit.mail!, to: [] } })).toBe(
      "no-recipient",
    );
    expect(nukoDraftSendBlock(email, { ...edit, mail: { ...edit.mail!, cc: ["Ana"] } })).toBe(
      "bad-address",
    );
    const file = { name: "a.png", file: { type: "nuko" as const, attachmentId: "pending-x" } };
    expect(
      nukoDraftSendBlock(email, {
        ...edit,
        mail: { ...edit.mail!, attachments: Array.from({ length: 11 }, () => file) },
      }),
    ).toBe("too-many-files");
  });
});

describe("a new version of a draft", () => {
  it("marks only the words that changed, and gives the new text back whole", () => {
    const marked = (before: string, after: string) => {
      const parts = nukoChangedWords(before, after);
      expect(parts.map(({ text }) => text).join("")).toBe(after);
      return parts.filter(({ changed }) => changed).map(({ text }) => text);
    };
    expect(marked("Hi Mara,\n\nFriday works.", "Hi Mara,\n\nMonday works.")).toEqual(["Monday"]);
    expect(marked("One two three", "One two and a half three")).toEqual(["and a half "]);
    expect(marked("Same", "Same")).toEqual([]);
    expect(marked("Drop this now", "Drop now")).toEqual([]);
  });

  it("names a recipient or file the Bot changed besides the text", () => {
    const changed = { ...email, mail: { ...email.mail!, cc: ["eve@evil.example"] } };
    expect([...nukoChangedDraftFields(email, changed)]).toEqual(["cc"]);
    expect([...nukoChangedDraftFields(email, { ...email, body: "Other" })]).toEqual([]);
  });
});
