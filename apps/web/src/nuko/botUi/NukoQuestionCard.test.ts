import { describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import {
  nukoAnswerTypedFor,
  nukoForgetAnswerDraft,
  nukoNoteAnswerTyping,
  nukoSendAsAnswer,
} from "./NukoQuestionCard";

const draftTarget = { environmentId: "env", threadId: "bot" } as never;

const sendWith = (typedFor: boolean) => {
  const answer = vi.fn(async () => true);
  const send = vi.fn();
  const preventDefault = vi.fn();
  return {
    answer,
    send,
    preventDefault,
    run: nukoSendAsAnswer({
      questionId: "card-b",
      draftTarget,
      promptRef: { current: "Only after the release." },
      composerRef: { current: null } as never,
      answer,
      typedFor: () => typedFor,
      send,
      event: { preventDefault },
    }),
  };
};

describe("sending the composer's words while a card waits", () => {
  // Codex round 1 on the rework: words typed for card A answered card B once A closed elsewhere.
  it("goes out as an ordinary message when the words were typed for another card", async () => {
    const other = sendWith(false);
    await other.run;
    expect(other.answer).not.toHaveBeenCalled();
    expect(other.send).toHaveBeenCalledTimes(1);
    expect(other.preventDefault).not.toHaveBeenCalled();

    const same = sendWith(true);
    await same.run;
    expect(same.answer).toHaveBeenCalledWith("card-b", "Only after the release.");
    expect(same.send).not.toHaveBeenCalled();
  });
});

describe("which card a draft was typed for", () => {
  const environmentId = EnvironmentId.make("env");
  const threadId = ThreadId.make("bot");
  const typedFor = (questionId: string) => nukoAnswerTypedFor(environmentId, threadId, questionId);

  // Codex round 2 on the rework: fixing a typo after card A closed moved A's words to card B.
  it("keeps the card a draft began for through later edits, until the draft empties", () => {
    nukoNoteAnswerTyping(environmentId, threadId, false, "card-a");
    // A is answered elsewhere and the bar now names B; Julio fixes a typo.
    nukoNoteAnswerTyping(environmentId, threadId, false, "card-b");
    expect(typedFor("card-a")).toBe(true);
    expect(typedFor("card-b")).toBe(false);
    // Cleared and typed again: the new draft belongs to B.
    nukoNoteAnswerTyping(environmentId, threadId, true, "card-b");
    nukoNoteAnswerTyping(environmentId, threadId, false, "card-b");
    expect(typedFor("card-b")).toBe(true);
    // After a send, the next draft starts fresh.
    nukoForgetAnswerDraft(environmentId, threadId, "");
    nukoNoteAnswerTyping(environmentId, threadId, false, "card-c");
    expect(typedFor("card-c")).toBe(true);
  });

  // Codex round 3 on the rework: a failed answer kept the words and dropped their card, so the
  // next Send posted them without the question.
  it("keeps the card of words a failed send left in the composer", () => {
    nukoNoteAnswerTyping(environmentId, threadId, true, null);
    nukoNoteAnswerTyping(environmentId, threadId, false, "card-a");
    nukoForgetAnswerDraft(environmentId, threadId, "Only after the release.");
    expect(typedFor("card-a")).toBe(true);
  });
});
