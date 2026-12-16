import {
  EnvironmentId,
  ThreadId,
  type NukoBotChatState,
  type NukoBotQuestion,
  type NukoQuestionAnswerInput,
  type NukoQuestionAnswerResult,
  type NukoQuestionDismissInput,
} from "@t3tools/contracts";
import {
  clearNukoAnswerChoice,
  getNukoAnswerChoice,
  setNukoAnswerChoice,
} from "@t3tools/client-runtime/nuko/composer-typing";
import { nukoAnswerOnDraftStart } from "@t3tools/shared/nuko/chatCards";
import { RegistryContext } from "@effect/atom-react";
import { act, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey } from "../../../lib/scopedEntities";
import { appAtomRegistry } from "../../../state/atom-registry";
import {
  appendComposerDraftAttachments,
  clearComposerDraftContent,
  composerDraftsLoadedAtom,
  createComposerDraftContextHistory,
  ensureComposerDraftsLoaded,
  getComposerDraftSnapshot,
  resetComposerDraftsLoadState,
  setComposerDraftNukoAnswer,
  setComposerDraftText,
  setFreshSessionPending,
} from "../../../state/use-composer-drafts";
import { useNukoComposerQuote } from "../chat/nukoComposerQuote";

const mocks = vi.hoisted(() => {
  let liveState: NukoBotChatState | undefined;
  let liveError: string | null = null;
  const refresh = vi.fn();
  let document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  const okAnswer = async (
    input: NukoQuestionAnswerInput,
  ): Promise<{ _tag: "Success"; value: NukoQuestionAnswerResult } | { _tag: "Failure" }> => ({
    _tag: "Success",
    value: {
      accepted: true,
      question: {
        questionId: input.questionId,
        createdAt: "2026-12-04T02:00:00.000Z",
        question: "Ship tonight?",
        options: [{ label: "Yes" }, { label: "No" }],
        status: "answered",
        answer: "options" in input.answer ? null : input.answer,
        answeredAt: "2026-12-04T02:01:00.000Z",
        delivery: "pending",
        unanchored: false,
      },
    },
  });
  let answerHandler = okAnswer;
  const answers: Array<NukoQuestionAnswerInput> = [];
  const dismissals: Array<NukoQuestionDismissInput> = [];
  return {
    answers,
    dismissals,
    refresh,
    getLiveState: () => liveState,
    setLiveState: (next: NukoBotChatState | undefined) => {
      liveState = next;
    },
    getLiveError: () => liveError,
    setLiveError: (next: string | null) => {
      liveError = next;
    },
    getDocument: () => document,
    setDocument: (next: string) => {
      document = next;
    },
    setAnswerHandler: (fn: typeof answerHandler) => {
      answerHandler = fn;
    },
    resetAnswerHandler: () => {
      answerHandler = okAnswer;
    },
    runAnswer: async (input: NukoQuestionAnswerInput) => {
      answers.push(input);
      return answerHandler(input);
    },
    runDismiss: async (input: NukoQuestionDismissInput) => {
      dismissals.push(input);
      return {
        _tag: "Success" as const,
        value: {
          questionId: input.questionId,
          createdAt: "2026-12-04T02:00:00.000Z",
          question: "Ship tonight?",
          options: [{ label: "Yes" }, { label: "No" }],
          status: "answered" as const,
          answer: null,
          answeredAt: "2026-12-04T02:02:00.000Z",
          delivery: "delivered" as const,
          unanchored: false,
          closed: { by: "owner" as const },
        },
      };
    },
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 320, height: 600, fontScale: 1 }),
  View: (p: {
    children?: ReactNode;
    className?: string;
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string;
  }) => (
    <div
      className={p.className}
      data-accessible={p.accessible ? "true" : undefined}
      aria-label={p.accessibilityLabel}
      aria-hidden={p.accessibilityElementsHidden ? "true" : undefined}
      data-important-for-accessibility={p.importantForAccessibility}
    >
      {p.children}
    </div>
  ),
  ScrollView: (p: { children?: ReactNode }) => <div>{p.children}</div>,
  Pressable: (p: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      role={p.accessibilityRole === "checkbox" ? "checkbox" : undefined}
      aria-checked={p.accessibilityState?.checked}
      aria-label={p.accessibilityLabel}
      disabled={p.disabled}
      onClick={p.onPress}
    >
      {p.children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", async () => {
  const React = await import("react");
  return {
    default: { View: (p: { children?: ReactNode }) => <div>{p.children}</div> },
    runOnJS: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useAnimatedReaction: (
      prepare: () => unknown,
      react: (next: unknown, previous: unknown) => void,
    ) => {
      const next = prepare();
      const previous = React.useRef<unknown>(null);
      React.useEffect(() => {
        const value = previous.current;
        if (value !== next) {
          previous.current = next;
          if (value !== null) react(next, value);
        }
      });
    },
    useAnimatedStyle: <T,>(style: () => T) => style(),
    useDerivedValue: <T,>(derive: () => T) => ({
      get value() {
        return derive();
      },
    }),
    useSharedValue: <T,>(initial: T) => {
      const ref = React.useRef<{ value: T; set: (next: T) => void } | null>(null);
      if (ref.current === null) {
        const value = {
          value: initial,
          set: (next: T) => {
            value.value = next;
          },
        };
        ref.current = value;
      }
      return ref.current;
    },
  };
});
vi.mock("expo-file-system", () => ({
  Paths: { document: "/tmp/t3-mobile-test-docs" },
  Directory: class {
    create() {}
  },
  File: class {
    readonly exists = true;
    async text() {
      return mocks.getDocument();
    }
  },
}));
vi.mock("@effect/atom-react", async (orig) => {
  const m = await orig<typeof import("@effect/atom-react")>();
  return {
    ...m,
    useAtomValue: ((a: unknown) =>
      typeof a === "symbol"
        ? true
        : (m.useAtomValue as (x: unknown) => unknown)(a)) as typeof m.useAtomValue,
  };
});
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("./NukoDraftCard", () => ({
  NukoDraftCard: (p: { questionId: string; question: string }) => (
    <div data-draft-card={p.questionId}>{p.question}</div>
  ),
}));
vi.mock("./questionTicksFile", () => ({ persistNukoQuestionTicks: async () => undefined }));
const haptics = vi.hoisted(() => ({
  selectionAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("expo-haptics", () => haptics);
vi.mock("../../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("./botChatState", () => ({
  botChatEnvironment: {
    live: () => Symbol("live"),
    answerQuestion: { kind: "answer", permissionAtom: () => Symbol("perm") },
    retryAnswer: { kind: "retry" },
    dismissQuestion: { kind: "dismiss", permissionAtom: () => Symbol("perm-dismiss") },
    questionState: () => Symbol("question-state"),
  },
}));
vi.mock("../../../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "0000" }));
vi.mock("../../../state/assets", () => ({ assetEnvironment: {} }));
vi.mock("../../../state/attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("../../../state/session", () => ({ environmentSession: {} }));
vi.mock("../../../lib/attachmentUpload", () => ({
  releasePendingAttachmentUploads: async () => undefined,
}));
vi.mock("../../../features/sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: async () => [],
}));
vi.mock("../../../lib/atomic-file", () => ({
  writeFileAtomically: async (_f: unknown, t: string) => mocks.setDocument(t),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: (p: { children?: ReactNode; className?: string }) => (
    <span className={p.className}>{p.children}</span>
  ),
}));
vi.mock("gt-react-native", async (orig) => {
  const gt = await orig<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mSource };
});
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: mocks.getLiveState() ?? null,
    error: mocks.getLiveError(),
    refresh: mocks.refresh,
  }),
}));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { kind?: string }) =>
    async ({ input }: { input: NukoQuestionAnswerInput | NukoQuestionDismissInput }) =>
      command.kind === "dismiss"
        ? mocks.runDismiss(input as NukoQuestionDismissInput)
        : mocks.runAnswer(input as NukoQuestionAnswerInput),
}));

import { nukoQuestionPlaceholder } from "../chat/nukoComposer";
import {
  NukoAnswerLine,
  NukoComposerQuestionCards,
  NukoQuestionCard,
  useNukoAnswerFromComposer,
  useNukoAnswerTarget,
  useNukoComposerCardsMaxHeight,
  type NukoAnswerTarget,
} from "./NukoQuestionCard";

const envId = EnvironmentId.make("env-mobile-qcards");
const makeCard = (questionId: string, question: string, createdAt: string): NukoBotQuestion => ({
  questionId,
  createdAt,
  question,
  options: [{ label: "Yes" }, { label: "No" }],
  status: "open",
  answer: null,
  answeredAt: null,
  delivery: null,
  unanchored: false,
});
const closed = (card: NukoBotQuestion): NukoBotQuestion => ({
  ...card,
  status: "answered",
  answer: { option: 0 },
  answeredAt: "2026-12-04T02:01:00.000Z",
  delivery: "delivered",
});

function mountComposer(threadId: ThreadId, options?: { readonly renderCards?: boolean }) {
  const thread = {
    id: threadId,
    lineage: { parentThreadId: null },
    botConfig: { enabled: true, muteChildren: false },
  } as const;
  const draftKey = scopedThreadKey(envId, threadId);
  const focus = vi.fn();
  let latestTarget: NukoAnswerTarget | null = null;
  let send: (questionId: string, key: string) => Promise<boolean> = async () => false;
  function Harness() {
    const editorRef = useRef({ focus } as never);
    useNukoComposerQuote(draftKey, draftKey, editorRef);
    latestTarget = useNukoAnswerTarget(envId, thread);
    send = useNukoAnswerFromComposer(envId, threadId);
    return (
      <>
        {options?.renderCards ? (
          <NukoComposerQuestionCards
            environmentId={envId}
            botThreadId={threadId}
            maxHeight={{ value: 400 } as never}
          />
        ) : null}
        {latestTarget === null ? null : <NukoAnswerLine target={latestTarget} />}
      </>
    );
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const rerender = () =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <Harness />
        </RegistryContext.Provider>,
      ),
    );
  rerender();
  return {
    container,
    focus,
    rerender,
    target: () => latestTarget,
    button: (label: string) =>
      [...container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === label || b.textContent?.includes(label),
      ),
    buttons: (label: string) =>
      [...container.querySelectorAll("button")].filter(
        (b) => b.getAttribute("aria-label") === label || b.textContent?.includes(label),
      ),
    send: (q: string, k: string) => send(q, k),
    /** Mirrors ThreadDetailScreen.handleSendMessage's card-answer vs plain-message routing. */
    submitComposer: async (): Promise<"held" | "answered" | "plain"> => {
      if (latestTarget?.kind === "answered" || latestTarget?.kind === "loading") return "held";
      if (latestTarget?.kind === "answering" && (await send(latestTarget.questionId, draftKey))) {
        return "answered";
      }
      clearComposerDraftContent(draftKey);
      return "plain";
    },
    unmount: () => {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

afterEach(() => {
  mocks.answers.length = 0;
  mocks.dismissals.length = 0;
  mocks.resetAnswerHandler();
  mocks.setLiveState(undefined);
  mocks.setLiveError(null);
  mocks.setDocument(JSON.stringify({ schemaVersion: 1, drafts: {} }));
});

describe("Bot question card draft targeting on mobile", () => {
  it("leaves plain messages unattached when a card is open, answers via Something else, and clears choice after ordinary or answer sends", async () => {
    const threadId = ThreadId.make("bot-mobile-plain-and-optin");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB: NukoBotQuestion = {
      ...makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z"),
      unanchored: true,
    };
    const cardA: NukoBotQuestion = {
      ...makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z"),
      unanchored: true,
    };
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });
    const ui = mountComposer(threadId, { renderCards: true });
    try {
      // Open cards do not auto-target the composer.
      expect(ui.target()).toBeNull();
      expect(nukoQuestionPlaceholder()).toBe("Type your answer");
      act(() =>
        setComposerDraftText(draftKey, "What is the bridge", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        }),
      );
      ui.rerender();
      expect(ui.target()).toBeNull();
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual({ kind: "message" });
      await act(async () => expect(await ui.submitComposer()).toBe("plain"));
      expect(mocks.answers).toEqual([]);

      // Tapping Something else on card A (second rendered card), then adding an attachment and
      // sending as an ordinary message, clears the card choice so the next text stays plain.
      act(() => ui.buttons("Something else")[1]!.click());
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-a" });
      act(() =>
        appendComposerDraftAttachments(draftKey, [
          {
            type: "image",
            id: "att-1",
            name: "photo.png",
            mimeType: "image/png",
            sizeBytes: 128,
            previewUri: "file:///photo.png",
          },
        ]),
      );
      ui.rerender();
      await act(async () => expect(await ui.submitComposer()).toBe("plain"));
      expect(mocks.answers).toEqual([]);
      expect(getNukoAnswerChoice(draftKey)).toBeUndefined();
      ui.rerender();
      expect(ui.target()).toBeNull();

      // Explicitly tapping Something else on card A binds typed text and clears choice after send.
      act(() => ui.buttons("Something else")[1]!.click());
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-a" });
      act(() =>
        setComposerDraftText(draftKey, "Only after the release.", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        }),
      );
      ui.rerender();
      await act(async () => expect(await ui.submitComposer()).toBe("answered"));
      expect(mocks.answers).toEqual([
        expect.objectContaining({
          questionId: "card-a",
          answer: { text: "Only after the release." },
        }),
      ]);
      expect(getNukoAnswerChoice(draftKey)).toBeUndefined();
      mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, closed(cardA)] });
      ui.rerender();
      // Card B is still open, and a follow-up plain message does not attach to it.
      expect(ui.target()).toBeNull();
      act(() =>
        setComposerDraftText(draftKey, "Did we catch up?", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        }),
      );
      ui.rerender();
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual({ kind: "message" });
      await act(async () => expect(await ui.submitComposer()).toBe("plain"));
      expect(mocks.answers).toHaveLength(1);
    } finally {
      act(() => {
        clearNukoAnswerChoice(draftKey);
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("holds remote-answered drafts, handles RPC failure, late ack, /clear, and Send-as-message", async () => {
    const threadId = ThreadId.make("bot-mobile-remote");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });
    const ui = mountComposer(threadId);
    try {
      act(() => setNukoAnswerChoice(draftKey, { kind: "card", questionId: "card-a" }));
      ui.rerender();
      act(() =>
        setComposerDraftText(draftKey, "Only after the release.", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        }),
      );
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-a" });

      // Remote answer holds draft on A instead of silently retargeting to B.
      mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, closed(cardA)] });
      ui.rerender();
      expect(ui.target()).toMatchObject({
        kind: "answered",
        questionId: "card-a",
        next: { questionId: "card-b" },
      });
      expect(await ui.send("card-b", draftKey)).toBe(true);
      expect(mocks.answers).toEqual([]);

      // Answer next switches to B; transient RPC failure preserves draft + binding.
      act(() => ui.button("Answer next")!.click());
      ui.rerender();
      mocks.setAnswerHandler(async () => ({ _tag: "Failure" }));
      await act(async () => expect(await ui.send("card-b", draftKey)).toBe(true));
      expect(getComposerDraftSnapshot(draftKey)).toMatchObject({
        text: "Only after the release.",
        nukoAnswer: { kind: "question", questionId: "card-b" },
      });

      // Late ack after reassigning to card A preserves A's draft; /clear hides bar.
      let resolveInFlight!: (v: { _tag: "Success"; value: NukoQuestionAnswerResult }) => void;
      mocks.setAnswerHandler(() => new Promise((r) => (resolveInFlight = r)));
      const pending = ui.send("card-b", draftKey);
      act(() =>
        setComposerDraftNukoAnswer(draftKey, {
          kind: "question",
          questionId: "card-a",
          question: "Ship tonight?",
          explicit: true,
        }),
      );
      await act(async () => {
        resolveInFlight({ _tag: "Success", value: { accepted: true, question: closed(cardB) } });
        await pending;
      });
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toMatchObject({ questionId: "card-a" });

      act(() => setFreshSessionPending(draftKey, true));
      ui.rerender();
      expect(ui.target()).toBeNull();
      expect(await ui.send("card-a", draftKey)).toBe(false);
      act(() => setFreshSessionPending(draftKey, false));

      // Overlong bound draft with failed snapshot offers Try again and Send a message instead.
      mocks.setLiveState(undefined);
      mocks.setLiveError("The environment request failed.");
      mocks.refresh.mockClear();
      act(() => setComposerDraftText(draftKey, "x".repeat(4001)));
      ui.rerender();
      act(() => ui.button("Try again")!.click());
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
      act(() => ui.button("Send a message instead")!.click());
      expect(ui.target()).toBeNull();
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual({ kind: "message" });
    } finally {
      act(() => {
        clearNukoAnswerChoice(draftKey);
        setFreshSessionPending(draftKey, false);
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("restores persisted drafts.json binding on reload and separates native undo from fresh paste", async () => {
    const threadId = ThreadId.make("bot-mobile-restart-undo");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setDocument(
      JSON.stringify({
        schemaVersion: 1,
        drafts: {
          [draftKey]: {
            text: "Only after the release.",
            attachments: [],
            nukoAnswer: {
              kind: "question",
              questionId: "card-a",
              question: "Ship tonight?",
              explicit: true,
            },
          },
        },
      }),
    );
    clearComposerDraftContent(draftKey);
    resetComposerDraftsLoadState();
    ensureComposerDraftsLoaded();
    await vi.waitFor(() => expect(appAtomRegistry.get(composerDraftsLoadedAtom)).toBe(true));

    const ui = mountComposer(threadId);
    const history = createComposerDraftContextHistory();
    const changeText = (text: string, historyAction?: "undo" | "redo") => {
      const restored = history.restore(text, getComposerDraftSnapshot(draftKey), 0, historyAction);
      setComposerDraftText(draftKey, text, {
        nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
      });
      if (restored.nukoAnswer !== undefined)
        setComposerDraftNukoAnswer(draftKey, restored.nukoAnswer.binding ?? undefined);
    };
    try {
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-a" });
      mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, closed(cardA)] });
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answered", questionId: "card-a" });

      act(() => changeText(""));
      expect(ui.target()).toBeNull();
      act(() => changeText("Only after the release.", "undo"));
      expect(ui.target()).toMatchObject({ kind: "answered", questionId: "card-a" });
      act(() => changeText("", "redo"));
      act(() => changeText("Only after the release."));
      expect(ui.target()).toBeNull();
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual({ kind: "message" });
    } finally {
      history.dispose();
      act(() => {
        clearNukoAnswerChoice(draftKey);
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("preserves text from legacy pre-opt-in drafts.json without auto-answering an open card", async () => {
    const threadId = ThreadId.make("bot-mobile-legacy-draft");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardA] });
    mocks.setDocument(
      JSON.stringify({
        schemaVersion: 1,
        drafts: {
          [draftKey]: {
            text: "What is the bridge",
            attachments: [],
            // Saved by an older build without `explicit: true`.
            nukoAnswer: { kind: "question", questionId: "card-a", question: "Ship tonight?" },
          },
        },
      }),
    );
    clearComposerDraftContent(draftKey);
    resetComposerDraftsLoadState();
    ensureComposerDraftsLoaded();
    await vi.waitFor(() => expect(appAtomRegistry.get(composerDraftsLoadedAtom)).toBe(true));

    const ui = mountComposer(threadId);
    try {
      expect(getComposerDraftSnapshot(draftKey).text).toBe("What is the bridge");
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toBeUndefined();
      expect(ui.target()).toBeNull();
      await act(async () => expect(await ui.submitComposer()).toBe("plain"));
      expect(mocks.answers).toEqual([]);
    } finally {
      act(() => {
        clearNukoAnswerChoice(draftKey);
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });
});

// Grok-level multiple choice on the iPhone.
describe("Multiple-choice cards on mobile", () => {
  it("ticks options without binding composer Send, then submits ticks + text after tapping Something else", async () => {
    const threadId = ThreadId.make("bot-mobile-multi-typed");
    const draftKey = scopedThreadKey(envId, threadId);
    const features: NukoBotQuestion = {
      ...makeCard(
        "card-m-typed",
        "Which features should the film show?",
        "2026-12-04T01:00:00.000Z",
      ),
      options: ["Chat", "Cards", "Routines", "Memory", "Workers", "Phone"].map((label) => ({
        label,
      })),
      multiSelect: true,
      unanchored: true,
    };
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [features] });
    const ui = mountComposer(threadId, { renderCards: true });
    try {
      // Ticking boxes alone leaves composer Send as a plain message and preserves ticks.
      await act(async () => ui.button("Memory")!.click());
      expect(ui.button("Memory")!.getAttribute("aria-checked")).toBe("true");
      expect(ui.target()).toBeNull();
      act(() =>
        setComposerDraftText(draftKey, "What is the bridge", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        }),
      );
      ui.rerender();
      await act(async () => expect(await ui.submitComposer()).toBe("plain"));
      expect(mocks.answers).toEqual([]);
      expect(ui.button("Memory")!.getAttribute("aria-checked")).toBe("true");

      // Tapping Something else binds composer Send to submit both the ticks and typed words.
      act(() => ui.button("Something else")!.click());
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-m-typed" });
      act(() =>
        setComposerDraftText(draftKey, "And the Mac app.", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        }),
      );
      ui.rerender();
      await act(async () => expect(await ui.submitComposer()).toBe("answered"));
      expect(mocks.answers).toEqual([
        expect.objectContaining({
          questionId: "card-m-typed",
          answer: { options: [3], text: "And the Mac app." },
        }),
      ]);
      expect(getNukoAnswerChoice(draftKey)).toBeUndefined();
    } finally {
      act(() => {
        clearNukoAnswerChoice(draftKey);
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("ticks options with a haptic tap and sends them, with Send held until one is ticked", async () => {
    const threadId = ThreadId.make("bot-mobile-multi");
    const features: NukoBotQuestion = {
      ...makeCard("card-m", "Which features should the film show?", "2026-12-04T01:00:00.000Z"),
      options: ["Chat", "Cards", "Routines", "Memory", "Workers", "Phone"].map((label) => ({
        label,
      })),
      multiSelect: true,
      unanchored: true,
    };
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [features] });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <NukoComposerQuestionCards
            environmentId={envId}
            botThreadId={threadId}
            maxHeight={{ value: 400 } as never}
          />
        </RegistryContext.Provider>,
      ),
    );
    try {
      const find = (label: string) => {
        const node = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
        if (node === null) throw new Error(`Missing ${label}`);
        return node;
      };
      const send = () =>
        [...container.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent === "Send",
        )!;
      expect(container.textContent).toContain("Pick any that apply");
      expect(send().disabled).toBe(true);
      await act(async () => find("Phone").click());
      await act(async () => find("Chat").click());
      expect(haptics.selectionAsync).toHaveBeenCalledTimes(2);
      expect(find("Phone").getAttribute("aria-checked")).toBe("true");
      expect(find("Cards").getAttribute("aria-checked")).toBe("false");
      expect(send().disabled).toBe(false);
      await act(async () => send().click());
      expect(mocks.answers).toEqual([
        expect.objectContaining({ questionId: "card-m", answer: { options: [0, 5] } }),
      ]);
      await vi.waitFor(() => expect(haptics.notificationAsync).toHaveBeenCalledWith("success"));
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("dismisses an open card on mobile and renders dismissed/resolved states", async () => {
    const threadId = ThreadId.make("bot-mobile-dismiss");
    const openCard: NukoBotQuestion = {
      ...makeCard("card-d", "Accept the channel invite?", "2026-12-06T13:00:00.000Z"),
      unanchored: true,
    };
    const resolvedCard: NukoBotQuestion = {
      ...makeCard("card-r", "Old question?", "2026-12-06T12:00:00.000Z"),
      status: "answered",
      delivery: "delivered",
      answeredAt: "2026-12-06T12:30:00.000Z",
      closed: { by: "bot", reason: "Answered in chat" },
    };
    mocks.setLiveState({
      threadId,
      proposals: [],
      saves: [],
      questions: [openCard, resolvedCard],
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <NukoComposerQuestionCards
            environmentId={envId}
            botThreadId={threadId}
            maxHeight={{ value: 400 } as never}
          />
          <NukoQuestionCard
            environmentId={envId}
            botThreadId={threadId}
            event={{
              kind: "question",
              questionId: resolvedCard.questionId,
              question: resolvedCard.question,
              options: resolvedCard.options,
            }}
          />
        </RegistryContext.Provider>,
      ),
    );
    try {
      const dismissBtn = container.querySelector<HTMLButtonElement>(
        `[aria-label="Dismiss question"]`,
      );
      expect(dismissBtn).not.toBeNull();
      expect(container.textContent).toContain("Resolved: Answered in chat");
      await act(async () => dismissBtn!.click());
      expect(mocks.dismissals).toEqual([{ threadId, questionId: "card-d" }]);
      expect(mocks.answers).toEqual([]);
      await vi.waitFor(() => expect(haptics.notificationAsync).toHaveBeenCalledWith("success"));
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
  it("draws a card that carries a draft as a draft card, in the chat and above the message box", () => {
    const threadId = ThreadId.make("bot-mobile-draft-dispatch");
    const draft = { kind: "email" as const, to: "dana@acme.example", body: "Hi Dana." };
    const stranded: NukoBotQuestion = {
      ...makeCard("card-draft-stranded", "Send this one?", "2026-12-09T01:00:00.000Z"),
      options: [{ label: "Send" }, { label: "Discard" }],
      draft,
      unanchored: true,
    };
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [stranded] });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <NukoComposerQuestionCards
            environmentId={envId}
            botThreadId={threadId}
            maxHeight={{ value: 400 } as never}
          />
          <NukoQuestionCard
            environmentId={envId}
            botThreadId={threadId}
            event={{
              kind: "question",
              questionId: "card-draft-feed",
              question: "Send this to Dana?",
              options: [{ label: "Send" }, { label: "Discard" }],
              draft,
            }}
          />
        </RegistryContext.Provider>,
      ),
    );
    try {
      expect(
        [...container.querySelectorAll("[data-draft-card]")].map((node) =>
          node.getAttribute("data-draft-card"),
        ),
      ).toEqual(["card-draft-stranded", "card-draft-feed"]);
      // No lettered option rows or "Something else" for a draft.
      expect(container.textContent).not.toContain("Something else");
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("Large-text question options and composer stack on mobile", () => {
  it("grows option letter boxes with the letter and draws a tick over a hidden letter", async () => {
    const threadId = ThreadId.make("bot-mobile-option-letter-boxes");
    const features: NukoBotQuestion = {
      ...makeCard(
        "card-letter-boxes",
        "Which features should the film show?",
        "2026-12-04T01:00:00.000Z",
      ),
      options: ["Chat", "Cards", "Routines", "Memory", "Workers", "Phone"].map((label) => ({
        label,
      })),
      multiSelect: true,
      unanchored: true,
    };
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [features] });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <NukoComposerQuestionCards
            environmentId={envId}
            botThreadId={threadId}
            maxHeight={{ value: 400 } as never}
          />
        </RegistryContext.Provider>,
      ),
    );
    try {
      const letter = (value: string) =>
        [...container.querySelectorAll("span")].find((span) => span.textContent === value)!;
      const letterBox = (value: string) => letter(value).parentElement!;
      expect(letter("A").textContent).toBe("A");
      expect(letterBox("A").className).toContain("min-h-6");
      expect(letterBox("A").className).toContain("min-w-6");
      expect(letterBox("A").className).toContain("px-1");
      expect(letterBox("A").className).not.toMatch(/(?:^|\s)size-6(?:\s|$)/);
      expect(container.querySelector('[data-symbol="checkmark"]')).toBeNull();

      const yes = container.querySelector<HTMLButtonElement>('[aria-label="Chat"]')!;
      await act(async () => yes.click());
      expect(letter("A").className).toContain("text-transparent");
      const check = container.querySelector('[data-symbol="checkmark"]')!;
      expect(check.parentElement!.className).toContain("absolute");
      expect(check.parentElement!.className).toContain("inset-0");
      expect(letterBox("A").className).toContain("min-h-6");
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("collapses the answer line when the line and message box exceed the room and brings it back", () => {
    let latest: ReturnType<typeof useNukoComposerCardsMaxHeight> | null = null;
    let rerender: () => void = () => {};
    const openKeyboard = { value: -336 };
    const openProgress = { value: 1 };
    const closedKeyboard = { value: 0 };
    const closedProgress = { value: 0 };
    let keyboard = openKeyboard;
    let progress = openProgress;
    function Probe() {
      const [, setTick] = useState(0);
      rerender = () => setTick((tick) => tick + 1);
      const cards = useNukoComposerCardsMaxHeight({
        enabled: true,
        screenAreaHeight: 852,
        navigationHeaderHeight: 98,
        bottomInset: 0,
        keyboardTranslation: keyboard as never,
        keyboardProgress: progress as never,
        keyboardOffset: 34,
        keyboardStickyEnabled: true,
        initialComposerHeight: 300,
        composerSlotHidden: false,
      });
      latest = cards;
      return <div data-answer-style={JSON.stringify(cards.answerLineStyle)} />;
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const layout = (height: number) => ({ nativeEvent: { layout: { height } } }) as never;
    try {
      act(() => root.render(<Probe />));
      expect(latest!.answerLineHidden).toBe(false);
      expect(latest!.answerLineStyle).toEqual({ maxHeight: 10_000, opacity: 1 });

      act(() => {
        latest!.onComposerLayout(layout(360));
        latest!.onAnswerLineLayout(layout(140));
        rerender();
      });
      expect(latest!.answerLineHidden).toBe(true);
      expect(latest!.answerLineStyle).toEqual({ maxHeight: 0, opacity: 0 });

      keyboard = closedKeyboard;
      progress = closedProgress;
      act(() => rerender());
      expect(latest!.answerLineHidden).toBe(false);
      expect(latest!.answerLineStyle).toEqual({ maxHeight: 10_000, opacity: 1 });
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
