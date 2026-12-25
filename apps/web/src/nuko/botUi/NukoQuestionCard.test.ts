import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";
import { createMemoryStorage } from "~/lib/storage";

import { nukoDetachedSendAsAnswer, nukoSendAsAnswer } from "./NukoQuestionCard";

const environmentId = EnvironmentId.make("env-qcards-unit");
const threadId = ThreadId.make("bot-qcards-unit");
const draftTarget = scopeThreadRef(environmentId, threadId);
const bindingA = {
  kind: "question" as const,
  questionId: "card-a",
  question: "Ship tonight?",
  explicit: true as const,
};
const bindingB = {
  kind: "question" as const,
  questionId: "card-b",
  question: "Use staging?",
  explicit: true as const,
};

afterEach(() => {
  useComposerDraftStore.getState().clearComposerContent(draftTarget);
});

describe("sending the composer's words while a card waits", () => {
  it("enforces card binding, failure retention, freshContext bypass, and in-flight reassignment", async () => {
    const store = useComposerDraftStore.getState();
    const runSend = async (
      questionId: string,
      opts: {
        prompt?: string;
        freshContext?: boolean;
        answer?: (id: string, text: string) => Promise<boolean>;
      } = {},
    ) => {
      const promptRef = { current: opts.prompt ?? "Only after the release." };
      const answer = vi.fn(opts.answer ?? (async () => true));
      const send = vi.fn();
      const preventDefault = vi.fn();
      await nukoSendAsAnswer({
        questionId,
        draftTarget,
        promptRef,
        composerRef: { current: null } as never,
        ...(opts.freshContext ? { freshContext: true } : {}),
        answer,
        send,
        event: { preventDefault },
      });
      return { promptRef, answer, send, preventDefault };
    };

    // Stale target refuses both answer and message.
    store.setPrompt(draftTarget, "Only after the release.", bindingA);
    const stale = await runSend("card-b");
    expect(stale.answer).not.toHaveBeenCalled();
    expect(stale.send).not.toHaveBeenCalled();
    expect(stale.preventDefault).toHaveBeenCalledTimes(1);
    expect(store.getComposerDraft(draftTarget)?.nukoAnswer).toEqual(bindingA);

    // Failed RPC keeps words + binding.
    const failed = await runSend("card-a", { answer: async () => false });
    expect(failed.answer).toHaveBeenCalledWith("card-a", "Only after the release.");
    expect(failed.send).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftTarget)).toMatchObject({
      prompt: "Only after the release.",
      nukoAnswer: bindingA,
    });

    // Armed /clear sends ordinary message; explicit message detach does too.
    const fresh = await runSend("card-a", { freshContext: true });
    expect(fresh.answer).not.toHaveBeenCalled();
    expect(fresh.send).toHaveBeenCalledTimes(1);

    store.setNukoAnswer(draftTarget, { kind: "message" });
    const detached = await runSend("card-b");
    expect(detached.answer).not.toHaveBeenCalled();
    expect(detached.send).toHaveBeenCalledTimes(1);

    // Late ack after reassigning in flight preserves card B's draft; clean match clears it.
    store.setNukoAnswer(draftTarget, bindingA);
    store.setPrompt(draftTarget, "Only after the release.", bindingA);
    let resolveInFlight!: (accepted: boolean) => void;
    const promptRef = { current: "Only after the release." };
    const pending = nukoSendAsAnswer({
      questionId: "card-a",
      draftTarget,
      promptRef,
      composerRef: { current: null } as never,
      answer: () => new Promise<boolean>((r) => (resolveInFlight = r)),
      send: vi.fn(),
      event: { preventDefault: vi.fn() },
    });
    store.setNukoAnswer(draftTarget, bindingB);
    resolveInFlight(true);
    await pending;
    expect(promptRef.current).toBe("Only after the release.");
    expect(store.getComposerDraft(draftTarget)?.nukoAnswer).toEqual(bindingB);

    const matched = await runSend("card-b");
    expect(matched.answer).toHaveBeenCalledWith("card-b", "Only after the release.");
    expect(matched.promptRef.current).toBe("");
    expect(store.getComposerDraft(draftTarget)).toBeNull();
  });

  it("routes detached sends through answerQuestion, retains rejected drafts, and holds overlong loading drafts", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftTarget, "Only after the release.", bindingA);
    const send = vi.fn();
    const rejected = vi.fn(async () => false);
    await nukoDetachedSendAsAnswer({
      environmentId,
      threadId,
      draftTarget,
      prompt: "Only after the release.",
      freshContext: false,
      answer: rejected,
      send,
      event: { preventDefault: vi.fn() },
    });
    expect(rejected).toHaveBeenCalledWith("card-a", "Only after the release.");
    expect(send).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftTarget)?.prompt).toBe("Only after the release.");

    const accepted = vi.fn(async () => true);
    await nukoDetachedSendAsAnswer({
      environmentId,
      threadId,
      draftTarget,
      prompt: "Only after the release.",
      freshContext: false,
      answer: accepted,
      send,
      event: { preventDefault: vi.fn() },
    });
    expect(accepted).toHaveBeenCalledWith("card-a", "Only after the release.");
    expect(store.getComposerDraft(draftTarget)).toBeNull();

    // Overlong bound draft while feed is loading holds Send instead of falling through.
    const overlong = "x".repeat(4001);
    store.setPrompt(draftTarget, overlong, bindingA);
    const loadingAnswer = vi.fn(async () => true);
    const preventDefault = vi.fn();
    await nukoDetachedSendAsAnswer({
      environmentId,
      threadId,
      draftTarget,
      prompt: overlong,
      freshContext: false,
      answer: loadingAnswer,
      send,
      event: { preventDefault },
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(loadingAnswer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("persists and rehydrates nukoAnswer bindings across storage reload", async () => {
    const storage = createMemoryStorage();
    const messageTarget = scopeThreadRef(environmentId, ThreadId.make("bot-qcards-msg"));
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const before = await import("~/composerDraftStore");
      before.useComposerDraftStore
        .getState()
        .setPrompt(draftTarget, "Only after the release.", bindingA);
      before.useComposerDraftStore
        .getState()
        .setPrompt(messageTarget, "Check the logs.", { kind: "message" });
      window.dispatchEvent(new Event("beforeunload"));

      const raw = await storage.getItem(before.COMPOSER_DRAFT_STORAGE_KEY);
      expect(raw).not.toBeNull();
      const stored = JSON.parse(raw!) as {
        state?: { draftsByThreadKey?: Record<string, { nukoAnswer?: unknown }> };
      };
      expect(stored.state?.draftsByThreadKey?.[scopedThreadKey(draftTarget)]?.nukoAnswer).toEqual(
        bindingA,
      );
      expect(stored.state?.draftsByThreadKey?.[scopedThreadKey(messageTarget)]?.nukoAnswer).toEqual(
        { kind: "message" },
      );

      vi.resetModules();
      const after = await import("~/composerDraftStore");
      expect(after.useComposerDraftStore.getState().getComposerDraft(draftTarget)).toMatchObject({
        prompt: "Only after the release.",
        nukoAnswer: bindingA,
      });
      expect(after.useComposerDraftStore.getState().getComposerDraft(messageTarget)).toMatchObject({
        prompt: "Check the logs.",
        nukoAnswer: { kind: "message" },
      });

      // Editing after reload preserves card A's binding rather than retargeting to card B.
      after.useComposerDraftStore
        .getState()
        .setPrompt(draftTarget, "Only after the release.!", bindingB);
      expect(after.useComposerDraftStore.getState().getComposerDraft(draftTarget)).toMatchObject({
        prompt: "Only after the release.!",
        nukoAnswer: bindingA,
      });

      // Clearing composer content (e.g. after an ordinary send) clears any pre-typing card choice.
      const typing = await import("@t3tools/client-runtime/nuko/composer-typing");
      typing.setNukoAnswerChoice(scopedThreadKey(draftTarget), {
        kind: "card",
        questionId: "card-a",
      });
      after.useComposerDraftStore.getState().clearComposerContent(draftTarget);
      expect(typing.getNukoAnswerChoice(scopedThreadKey(draftTarget))).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("preserves text from legacy persisted drafts while dropping pre-opt-in question bindings", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const mod = await import("~/composerDraftStore");
      const key = scopedThreadKey(draftTarget);
      await storage.setItem(
        mod.COMPOSER_DRAFT_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          state: {
            draftsByThreadKey: {
              [key]: {
                prompt: "What is the bridge",
                attachments: [],
                // Pre-opt-in build persisted a question binding without `explicit: true`.
                nukoAnswer: { kind: "question", questionId: "card-a", question: "Ship tonight?" },
              },
            },
          },
        }),
      );
      vi.resetModules();
      const reloaded = await import("~/composerDraftStore");
      const draft = reloaded.useComposerDraftStore.getState().getComposerDraft(draftTarget);
      expect(draft?.prompt).toBe("What is the bridge");
      expect(draft?.nukoAnswer).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
