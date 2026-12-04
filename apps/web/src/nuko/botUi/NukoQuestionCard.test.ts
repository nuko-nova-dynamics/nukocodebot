import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { nukoDetachedSendAsAnswer, nukoSendAsAnswer } from "./NukoQuestionCard";

const environmentId = EnvironmentId.make("env-qcards-unit");
const threadId = ThreadId.make("bot-qcards-unit");
const draftTarget = scopeThreadRef(environmentId, threadId);

afterEach(() => {
  useComposerDraftStore.getState().clearComposerContent(draftTarget);
});

describe("sending the composer's words while a card waits", () => {
  it("answers only when the draft is bound to that card, and never falls through to a message on mismatch", async () => {
    const store = useComposerDraftStore.getState();

    // Bound to card A, but handler called with stale card B -> refuses both answer and message.
    store.setPrompt(draftTarget, "Only after the release.", {
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });
    const staleAnswer = vi.fn(async () => true);
    const staleSend = vi.fn();
    const stalePrevent = vi.fn();
    await nukoSendAsAnswer({
      questionId: "card-b",
      draftTarget,
      promptRef: { current: "Only after the release." },
      composerRef: { current: null } as never,
      answer: staleAnswer,
      send: staleSend,
      event: { preventDefault: stalePrevent },
    });
    expect(staleAnswer).not.toHaveBeenCalled();
    expect(staleSend).not.toHaveBeenCalled();
    expect(stalePrevent).toHaveBeenCalledTimes(1);
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.nukoAnswer).toEqual({
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });

    // Explicitly detached to message -> sends as an ordinary message.
    store.setNukoAnswer(draftTarget, { kind: "message" });
    const msgAnswer = vi.fn(async () => true);
    const msgSend = vi.fn();
    await nukoSendAsAnswer({
      questionId: "card-b",
      draftTarget,
      promptRef: { current: "Only after the release." },
      composerRef: { current: null } as never,
      answer: msgAnswer,
      send: msgSend,
      event: { preventDefault: vi.fn() },
    });
    expect(msgAnswer).not.toHaveBeenCalled();
    expect(msgSend).toHaveBeenCalledTimes(1);

    // Explicitly bound to card B -> answers card B and clears draft + binding.
    store.setNukoAnswer(draftTarget, {
      kind: "question",
      questionId: "card-b",
      question: "Use staging?",
    });
    const sameAnswer = vi.fn(async () => true);
    const sameSend = vi.fn();
    const promptRef = { current: "Only after the release." };
    await nukoSendAsAnswer({
      questionId: "card-b",
      draftTarget,
      promptRef,
      composerRef: { current: null } as never,
      answer: sameAnswer,
      send: sameSend,
      event: { preventDefault: vi.fn() },
    });
    expect(sameAnswer).toHaveBeenCalledWith("card-b", "Only after the release.");
    expect(sameSend).not.toHaveBeenCalled();
    expect(promptRef.current).toBe("");
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)).toBeNull();
  });

  // Codex round 3 on the rework: a failed answer must keep both the words and their card binding.
  it("keeps the draft and its card binding when the answer RPC fails or is rejected", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftTarget, "Only after the release.", {
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });
    const failedAnswer = vi.fn(async () => false);
    const send = vi.fn();
    await nukoSendAsAnswer({
      questionId: "card-a",
      draftTarget,
      promptRef: { current: "Only after the release." },
      composerRef: { current: null } as never,
      answer: failedAnswer,
      send,
      event: { preventDefault: vi.fn() },
    });
    expect(failedAnswer).toHaveBeenCalledWith("card-a", "Only after the release.");
    expect(send).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt).toBe(
      "Only after the release.",
    );
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.nukoAnswer).toEqual({
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });
  });

  // Fresh session armed via /clear must go out as an ordinary message, not answer the card.
  it("sends as an ordinary message when freshContext is armed", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftTarget, "Start over on auth.", {
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });
    const answer = vi.fn(async () => true);
    const send = vi.fn();
    await nukoSendAsAnswer({
      questionId: "card-a",
      draftTarget,
      promptRef: { current: "Start over on auth." },
      composerRef: { current: null } as never,
      freshContext: true,
      answer,
      send,
      event: { preventDefault: vi.fn() },
    });
    expect(answer).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  // Codex round 1 Blocker 4: a late ack for card A must not erase a draft reassigned to card B.
  it("does not clear the composer if the draft was reassigned to another card while A's answer was in flight", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftTarget, "Only after the release.", {
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });
    let resolveAnswer!: (accepted: boolean) => void;
    const answer = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveAnswer = resolve;
        }),
    );
    const promptRef = { current: "Only after the release." };
    const pending = nukoSendAsAnswer({
      questionId: "card-a",
      draftTarget,
      promptRef,
      composerRef: { current: null } as never,
      answer,
      send: vi.fn(),
      event: { preventDefault: vi.fn() },
    });

    // While card A's answer is in flight, the user taps "Something else" on card B.
    store.setNukoAnswer(draftTarget, {
      kind: "question",
      questionId: "card-b",
      question: "Use staging?",
    });
    resolveAnswer(true);
    await pending;

    expect(promptRef.current).toBe("Only after the release.");
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt).toBe(
      "Only after the release.",
    );
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.nukoAnswer).toEqual({
      kind: "question",
      questionId: "card-b",
      question: "Use staging?",
    });
  });

  // Codex round 1 Blocker 3: detached dictation send answers card A instead of sending an ordinary
  // message, and holds the draft if card A already closed on the server.
  it("routes a detached send through answerQuestion and keeps the draft when rejected", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftTarget, "Only after the release.", {
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });
    const rejectedAnswer = vi.fn(async () => false);
    const ordinarySend = vi.fn();
    await nukoDetachedSendAsAnswer({
      environmentId,
      threadId,
      draftTarget,
      prompt: "Only after the release.",
      freshContext: false,
      answer: rejectedAnswer,
      send: ordinarySend,
      event: { preventDefault: vi.fn() },
    });
    expect(rejectedAnswer).toHaveBeenCalledWith("card-a", "Only after the release.");
    expect(ordinarySend).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt).toBe(
      "Only after the release.",
    );

    const acceptedAnswer = vi.fn(async () => true);
    await nukoDetachedSendAsAnswer({
      environmentId,
      threadId,
      draftTarget,
      prompt: "Only after the release.",
      freshContext: false,
      answer: acceptedAnswer,
      send: ordinarySend,
      event: { preventDefault: vi.fn() },
    });
    expect(acceptedAnswer).toHaveBeenCalledWith("card-a", "Only after the release.");
    expect(ordinarySend).not.toHaveBeenCalled();
    expect(useComposerDraftStore.getState().getComposerDraft(draftTarget)).toBeNull();
  });

  // Codex round 2 Should 1: before card feed arrives, hold a question-bound draft with >4000 chars
  // instead of falling through to ordinary Send.
  it("holds a question-bound overlong draft while live card state is still loading", async () => {
    const store = useComposerDraftStore.getState();
    const overlong = "x".repeat(4001);
    store.setPrompt(draftTarget, overlong, {
      kind: "question",
      questionId: "card-a",
      question: "Ship tonight?",
    });
    const answer = vi.fn(async () => true);
    const send = vi.fn();
    const preventDefault = vi.fn();
    await nukoDetachedSendAsAnswer({
      environmentId,
      threadId,
      draftTarget,
      prompt: overlong,
      freshContext: false,
      answer,
      send,
      event: { preventDefault },
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(answer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
