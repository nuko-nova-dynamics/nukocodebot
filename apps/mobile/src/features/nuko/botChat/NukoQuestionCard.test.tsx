import {
  EnvironmentId,
  ThreadId,
  type NukoBotChatState,
  type NukoBotQuestion,
  type NukoQuestionAnswerInput,
  type NukoQuestionAnswerResult,
} from "@t3tools/contracts";
import { nukoAnswerOnDraftStart } from "@t3tools/shared/nuko/chatCards";
import { RegistryContext } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { scopedThreadKey } from "../../../lib/scopedEntities";
import { appAtomRegistry } from "../../../state/atom-registry";
import {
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

const mocks = vi.hoisted(() => {
  let liveState: NukoBotChatState | undefined = undefined;
  let liveError: string | null = null;
  const refresh = vi.fn();
  let document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  let answerHandler: (
    input: NukoQuestionAnswerInput,
  ) => Promise<{ _tag: "Success"; value: NukoQuestionAnswerResult } | { _tag: "Failure" }> = async (
    input,
  ) => ({
    _tag: "Success",
    value: {
      accepted: true,
      question: {
        questionId: input.questionId,
        createdAt: "2026-12-04T02:00:00.000Z",
        question: "Ship tonight?",
        options: [{ label: "Yes" }, { label: "No" }],
        status: "answered",
        answer: input.answer,
        answeredAt: "2026-12-04T02:01:00.000Z",
        delivery: "pending",
        unanchored: false,
      },
    },
  });
  const answers: Array<NukoQuestionAnswerInput> = [];
  const keyboard = { isVisible: false, height: 0 };
  return {
    answers,
    keyboard,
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
    runAnswer: async (input: NukoQuestionAnswerInput) => {
      answers.push(input);
      return answerHandler(input);
    },
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  ScrollView: (props: { children?: ReactNode; style?: { maxHeight?: number } }) => (
    <div data-scroll-max-height={props.style?.maxHeight}>{props.children}</div>
  ),
  useWindowDimensions: () => ({ width: 390, height: 800, scale: 3, fontScale: 1 }),
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));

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

// The card's permission atom is a stand-in symbol here; Julio may answer.
vi.mock("@effect/atom-react", async (importOriginal) => {
  const atomReact = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...atomReact,
    useAtomValue: ((atom: unknown) =>
      typeof atom === "symbol"
        ? true
        : (atomReact.useAtomValue as (atom: unknown) => unknown)(
            atom,
          )) as typeof atomReact.useAtomValue,
  };
});

vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: <T,>(select: (state: { isVisible: boolean; height: number }) => T) =>
    select(mocks.keyboard),
}));

vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock("./botChatState", () => ({
  botChatEnvironment: {
    live: () => Symbol("live"),
    answerQuestion: { permissionAtom: () => Symbol("perm") },
    retryAnswer: Symbol("retry"),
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
  writeFileAtomically: async (_file: unknown, text: string) => {
    mocks.setDocument(text);
  },
}));

vi.mock("../../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));

vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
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
    () =>
    async ({ input }: { input: NukoQuestionAnswerInput }) =>
      mocks.runAnswer(input),
}));

import {
  NukoAnswerLine,
  NukoComposerQuestionCards,
  useNukoAnswerFromComposer,
  useNukoComposerCardsRoom,
  useNukoAnswerTarget,
  type NukoAnswerTarget,
} from "./NukoQuestionCard";

const envId = EnvironmentId.make("env-mobile-qcards");
const makeCard = (
  questionId: string,
  question: string,
  createdAt: string,
  fields: Partial<NukoBotQuestion> = {},
): NukoBotQuestion => ({
  questionId,
  createdAt,
  question,
  options: [{ label: "Yes" }, { label: "No" }],
  status: "open",
  answer: null,
  answeredAt: null,
  delivery: null,
  unanchored: false,
  ...fields,
});

function mountComposer(threadId: ThreadId) {
  const thread = {
    id: threadId,
    lineage: { parentThreadId: null },
    botConfig: { enabled: true, muteChildren: false },
  } as const;
  let latestTarget: NukoAnswerTarget | null = null;
  let sendFromComposer: (questionId: string, draftKey: string) => Promise<boolean> = async () =>
    false;

  function Harness() {
    latestTarget = useNukoAnswerTarget(envId, thread);
    sendFromComposer = useNukoAnswerFromComposer(envId, threadId);
    return latestTarget === null ? null : <NukoAnswerLine target={latestTarget} />;
  }

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const rerender = () => {
    act(() => {
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <Harness />
        </RegistryContext.Provider>,
      );
    });
  };
  rerender();
  return {
    container,
    rerender,
    target: () => latestTarget,
    sendFromComposer: (questionId: string, draftKey: string) =>
      sendFromComposer(questionId, draftKey),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

afterEach(() => {
  mocks.answers.length = 0;
  mocks.keyboard.isVisible = false;
  mocks.keyboard.height = 0;
  mocks.setLiveState(undefined);
  mocks.setDocument(JSON.stringify({ schemaVersion: 1, drafts: {} }));
});

describe("Bot question card draft targeting on mobile", () => {
  it("holds a draft when card A is answered elsewhere instead of switching the bar to card B", async () => {
    const threadId = ThreadId.make("bot-mobile-remote");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });

    const ui = mountComposer(threadId);
    try {
      expect(ui.container.textContent).toContain("Answering: Ship tonight?");
      expect(ui.target()?.kind).toBe("answering");

      // Typing locks the draft to card A.
      act(() => {
        setComposerDraftText(draftKey, "Only after the release.", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        });
      });
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-a" });

      // Another device answers card A while card B still waits.
      mocks.setLiveState({
        threadId,
        proposals: [],
        saves: [],
        questions: [
          cardB,
          {
            ...cardA,
            status: "answered",
            answer: { option: 0 },
            answeredAt: "2026-12-04T02:01:00.000Z",
            delivery: "delivered",
          },
        ],
      });
      ui.rerender();

      expect(ui.target()).toMatchObject({
        kind: "answered",
        questionId: "card-a",
        next: { questionId: "card-b", question: "Use staging?" },
      });
      expect(ui.container.textContent).toContain("Already answered: Ship tonight?");
      expect(ui.container.textContent).not.toContain("Answering: Use staging?");

      // Stale send for card B must neither answer card B nor fall through to an ordinary message.
      expect(await ui.sendFromComposer("card-b", draftKey)).toBe(true);
      expect(mocks.answers).toEqual([]);

      // Fixing a typo keeps the draft bound to card A.
      act(() => {
        setComposerDraftText(draftKey, "Only after the release.!", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        });
      });
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answered", questionId: "card-a" });

      // Tapping "Answer next" visibly switches the bar to card B and lets Send answer card B.
      const answerNextButton = [...ui.container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Answer next"),
      );
      expect(answerNextButton).toBeDefined();
      act(() => {
        answerNextButton!.click();
      });
      ui.rerender();
      expect(ui.container.textContent).toContain("Answering: Use staging?");
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-b" });

      let sent = false;
      await act(async () => {
        sent = await ui.sendFromComposer("card-b", draftKey);
      });
      expect(sent).toBe(true);
      expect(mocks.answers).toEqual([
        expect.objectContaining({
          questionId: "card-b",
          answer: { text: "Only after the release.!" },
        }),
      ]);
      expect(getComposerDraftSnapshot(draftKey).text).toBe("");
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toBeUndefined();
    } finally {
      act(() => {
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("persists the draft's card binding across an app restart, whether A stays open or closes while away", async () => {
    const threadId = ThreadId.make("bot-mobile-restart");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");

    // Seed persisted drafts.json as written before an app restart.
    mocks.setDocument(
      JSON.stringify({
        schemaVersion: 1,
        drafts: {
          [draftKey]: {
            text: "Only after the release.",
            attachments: [],
            nukoAnswer: { kind: "question", questionId: "card-a", question: "Ship tonight?" },
          },
        },
      }),
    );
    clearComposerDraftContent(draftKey);
    resetComposerDraftsLoadState();
    ensureComposerDraftsLoaded();
    await vi.waitFor(() => expect(appAtomRegistry.get(composerDraftsLoadedAtom)).toBe(true));

    // Before the live stream reconnects (`questions === undefined`), the bar still names card A.
    const ui = mountComposer(threadId);
    try {
      expect(ui.target()).toMatchObject({
        kind: "answering",
        questionId: "card-a",
        question: "Ship tonight?",
      });
      expect(ui.container.textContent).toContain("Answering: Ship tonight?");

      // Live stream reconnects showing card A was answered on another device while card B waits.
      mocks.setLiveState({
        threadId,
        proposals: [],
        saves: [],
        questions: [
          cardB,
          {
            ...cardA,
            status: "answered",
            answer: { option: 1 },
            answeredAt: "2026-12-04T02:02:00.000Z",
            delivery: "delivered",
          },
        ],
      });
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answered", questionId: "card-a" });
      expect(ui.container.textContent).toContain("Already answered: Ship tonight?");

      // Tapping "Send a message instead" clears the warning so Send posts an ordinary message.
      const messageButton = [...ui.container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Send a message instead"),
      );
      expect(messageButton).toBeDefined();
      act(() => {
        messageButton!.click();
      });
      ui.rerender();
      expect(ui.target()).toBeNull();
      expect(ui.container.textContent).toBe("");
      expect(await ui.sendFromComposer("card-b", draftKey)).toBe(false);
    } finally {
      act(() => {
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("keeps the card binding on transient RPC failure and hides the bar when freshContext is armed", async () => {
    const threadId = ThreadId.make("bot-mobile-retry-fresh");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardA] });
    mocks.setAnswerHandler(async () => ({ _tag: "Failure" }));

    const ui = mountComposer(threadId);
    try {
      act(() => {
        setComposerDraftText(draftKey, "Wait until Monday.", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        });
      });
      ui.rerender();

      // Failed RPC keeps both text and card-a binding.
      let handled = false;
      await act(async () => {
        handled = await ui.sendFromComposer("card-a", draftKey);
      });
      expect(handled).toBe(true);
      expect(getComposerDraftSnapshot(draftKey).text).toBe("Wait until Monday.");
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual({
        kind: "question",
        questionId: "card-a",
        question: "Ship tonight?",
      });

      // Arming /clear hides the answer bar so Send and the bar agree on an ordinary message.
      act(() => {
        setFreshSessionPending(draftKey, true);
      });
      ui.rerender();
      expect(ui.target()).toBeNull();
      expect(await ui.sendFromComposer("card-a", draftKey)).toBe(false);
    } finally {
      act(() => {
        setFreshSessionPending(draftKey, false);
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  // Codex round 1 Blocker 4, Should 2, Should 3:
  it("preserves a reassigned draft on late ack, clears bar on older servers, and avoids re-rendering on keystrokes", async () => {
    const threadId = ThreadId.make("bot-mobile-r1-fixes");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardA] });

    let resolveAnswer!: (value: { _tag: "Success"; value: NukoQuestionAnswerResult }) => void;
    mocks.setAnswerHandler(
      () =>
        new Promise((resolve) => {
          resolveAnswer = resolve;
        }),
    );

    const thread = {
      id: threadId,
      lineage: { parentThreadId: null },
      botConfig: { enabled: true, muteChildren: false },
    } as const;
    let renders = 0;
    let latestTarget: NukoAnswerTarget | null = null;
    let sendFromComposer: (questionId: string, key: string) => Promise<boolean> = async () => false;

    function CountingHarness() {
      renders += 1;
      latestTarget = useNukoAnswerTarget(envId, thread);
      sendFromComposer = useNukoAnswerFromComposer(envId, threadId);
      return latestTarget === null ? null : <NukoAnswerLine target={latestTarget} />;
    }

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const renderHarness = () => {
      act(() => {
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <CountingHarness />
          </RegistryContext.Provider>,
        );
      });
    };

    try {
      renderHarness();
      act(() => {
        setComposerDraftText(draftKey, "O", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(latestTarget),
        });
      });
      const rendersAfterFirstChar = renders;

      // Should 3: typing more characters into an already-bound draft must not re-render.
      act(() => {
        setComposerDraftText(draftKey, "Only");
        setComposerDraftText(draftKey, "Only after");
        setComposerDraftText(draftKey, "Only after the release.");
      });
      expect(renders).toBe(rendersAfterFirstChar);

      // Blocker 4: reassigning to card B while A's answer is in flight keeps B's draft on late ack.
      const pending = sendFromComposer("card-a", draftKey);
      act(() => {
        setComposerDraftNukoAnswer(draftKey, {
          kind: "question",
          questionId: "card-b",
          question: "Use staging?",
        });
      });
      await act(async () => {
        resolveAnswer({
          _tag: "Success",
          value: {
            accepted: true,
            question: {
              ...cardA,
              status: "answered",
              answer: { text: "Only after the release." },
              answeredAt: "2026-12-04T02:01:00.000Z",
              delivery: "pending",
            },
          },
        });
        await pending;
      });
      expect(getComposerDraftSnapshot(draftKey).text).toBe("Only after the release.");
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual({
        kind: "question",
        questionId: "card-b",
        question: "Use staging?",
      });

      // Should 2: settled older-server response without `questions` hides the bar.
      mocks.setLiveState({ threadId, proposals: [], saves: [] });
      renderHarness();
      expect(latestTarget).toBeNull();

      // Round 3 Should: a failed first card snapshot on an overlong question-bound draft offers
      // Try again and Send a message instead rather than wedging Send at Loading….
      mocks.setLiveState(undefined);
      mocks.setLiveError("The environment request failed.");
      mocks.refresh.mockClear();
      act(() => {
        setComposerDraftText(draftKey, "x".repeat(4001));
        setComposerDraftNukoAnswer(draftKey, {
          kind: "question",
          questionId: "card-a",
          question: "Ship tonight?",
        });
      });
      renderHarness();
      expect(latestTarget).toMatchObject({ kind: "loading" });
      expect(container.textContent).toContain("The environment request failed.");
      const retryButton = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Try again"),
      );
      expect(retryButton).toBeDefined();
      act(() => {
        retryButton?.click();
      });
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
      const sendInsteadButton = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Send a message instead"),
      );
      expect(sendInsteadButton).toBeDefined();
      act(() => {
        sendInsteadButton?.click();
      });
      expect(latestTarget).toBeNull();
      expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual({ kind: "message" });
      mocks.setLiveError(null);
    } finally {
      act(() => {
        clearComposerDraftContent(draftKey);
        root.unmount();
      });
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  // Native delete + undo on iPhone must restore card A's binding whether A stays open or closed
  // elsewhere while B waits.
  it("preserves card A's binding across native delete and undo on iPhone", async () => {
    const threadId = ThreadId.make("bot-mobile-undo");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });

    const ui = mountComposer(threadId);
    const history = createComposerDraftContextHistory();
    const changeText = (text: string, historyAction?: "undo" | "redo") => {
      const restored = history.restore(text, getComposerDraftSnapshot(draftKey), 0, historyAction);
      setComposerDraftText(draftKey, text, {
        nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
      });
      if (restored.nukoAnswer !== undefined) {
        setComposerDraftNukoAnswer(draftKey, restored.nukoAnswer.binding ?? undefined);
      }
    };

    try {
      // 1. Undo while card A is still open restores A's binding and answers A.
      act(() => {
        changeText("O");
        changeText("Only after the release.");
        changeText("");
      });
      act(() => {
        changeText("Only after the release.", "undo");
      });
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-a" });
      expect(ui.container.textContent).toContain("Answering: Ship tonight?");

      // 2. Delete again, close card A elsewhere while B waits, then undo -> holds A, never binds B.
      act(() => {
        changeText("");
      });
      mocks.setLiveState({
        threadId,
        proposals: [],
        saves: [],
        questions: [
          cardB,
          {
            ...cardA,
            status: "answered",
            answer: { option: 0 },
            answeredAt: "2026-12-04T02:01:00.000Z",
            delivery: "delivered",
          },
        ],
      });
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-b" });

      act(() => {
        changeText("Only after the release.", "undo");
      });
      expect(ui.target()).toMatchObject({
        kind: "answered",
        questionId: "card-a",
        question: "Ship tonight?",
        next: { questionId: "card-b", question: "Use staging?" },
      });
      expect(ui.container.textContent).toContain("Already answered: Ship tonight?");
      expect(ui.container.textContent).toContain("Answer next");
      expect(ui.container.textContent).toContain("Send a message instead");

      // Redo clears the draft and a second Undo restores card A's binding again.
      act(() => {
        changeText("", "redo");
      });
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-b" });
      act(() => {
        changeText("Only after the release.", "undo");
      });
      expect(ui.target()).toMatchObject({ kind: "answered", questionId: "card-a" });
    } finally {
      history.dispose();
      act(() => {
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("restores a single-character card A draft on iPhone undo instead of binding it to card B", async () => {
    const threadId = ThreadId.make("bot-mobile-undo-short");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });

    const ui = mountComposer(threadId);
    const history = createComposerDraftContextHistory();
    const changeText = (text: string, historyAction?: "undo" | "redo") => {
      const restored = history.restore(text, getComposerDraftSnapshot(draftKey), 0, historyAction);
      setComposerDraftText(draftKey, text, {
        nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
      });
      if (restored.nukoAnswer !== undefined) {
        setComposerDraftNukoAnswer(draftKey, restored.nukoAnswer.binding ?? undefined);
      }
    };

    try {
      act(() => {
        changeText("1");
        changeText("");
      });
      mocks.setLiveState({
        threadId,
        proposals: [],
        saves: [],
        questions: [
          cardB,
          {
            ...cardA,
            status: "answered",
            answer: { option: 0 },
            answeredAt: "2026-12-04T02:01:00.000Z",
            delivery: "delivered",
          },
        ],
      });
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-b" });

      // Undo restores "1" with card A's binding -> "Already answered", never binds to B.
      act(() => {
        changeText("1", "undo");
      });
      expect(ui.target()).toMatchObject({
        kind: "answered",
        questionId: "card-a",
        question: "Ship tonight?",
        next: { questionId: "card-b", question: "Use staging?" },
      });
    } finally {
      history.dispose();
      act(() => {
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });

  it("binds pasted or freshly typed identical text to card B rather than matching a deleted card A draft", async () => {
    const threadId = ThreadId.make("bot-mobile-paste-same-text");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });

    const ui = mountComposer(threadId);
    const history = createComposerDraftContextHistory();
    const changeText = (text: string, historyAction?: "undo" | "redo") => {
      const restored = history.restore(text, getComposerDraftSnapshot(draftKey), 0, historyAction);
      setComposerDraftText(draftKey, text, {
        nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
      });
      if (restored.nukoAnswer !== undefined) {
        setComposerDraftNukoAnswer(draftKey, restored.nukoAnswer.binding ?? undefined);
      }
    };

    try {
      act(() => {
        changeText("Y");
        changeText("Yes");
        changeText("");
      });
      mocks.setLiveState({
        threadId,
        proposals: [],
        saves: [],
        questions: [
          cardB,
          {
            ...cardA,
            status: "answered",
            answer: { option: 0 },
            answeredAt: "2026-12-04T02:01:00.000Z",
            delivery: "delivered",
          },
        ],
      });
      ui.rerender();
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-b" });

      // Pasting "Yes" into the empty box is a fresh edit (not undo), so it binds to card B.
      act(() => {
        changeText("Yes");
      });
      expect(ui.target()).toMatchObject({
        kind: "answering",
        questionId: "card-b",
        question: "Use staging?",
      });
    } finally {
      history.dispose();
      act(() => {
        clearComposerDraftContent(draftKey);
      });
      ui.unmount();
    }
  });
});

// PR review: several cards stranded above the message box (a rewind past their questions, or a
// tool result never saved) pushed the older ones off the screen. Codex round 13: with large text
// the message box below them can leave less room than that.
describe("Bot question cards above the message box on mobile", () => {
  const renderStranded = (room: number) => {
    const threadId = ThreadId.make("bot-mobile-stranded");
    const stranded = ["card-1", "card-2", "card-3"].map((questionId, index) =>
      makeCard(questionId, `Question ${index + 1}?`, `2026-12-04T0${index + 1}:00:00.000Z`, {
        unanchored: true,
      }),
    );
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: stranded });
    mocks.keyboard.isVisible = true;
    mocks.keyboard.height = 300;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <NukoComposerQuestionCards
            environmentId={envId}
            botThreadId={threadId}
            room={room}
            onLayout={() => undefined}
          />
        </RegistryContext.Provider>,
      );
    });
    return {
      stranded,
      scroll: container.querySelector("[data-scroll-max-height]"),
      [Symbol.dispose]: () => {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
      },
    };
  };

  it("scroll within 40% of the screen above the keyboard, as on web", () => {
    using ui = renderStranded(1_000);
    expect(ui.scroll?.getAttribute("data-scroll-max-height")).toBe(String((800 - 300) * 0.4));
    for (const card of ui.stranded) expect(ui.scroll?.textContent).toContain(card.question);
  });

  it("never take more than the room the message box leaves below the header", () => {
    using ui = renderStranded(85);
    expect(ui.scroll?.getAttribute("data-scroll-max-height")).toBe("85");
  });
});

// Codex round 14: the overlay was measured only while the cards had height, so once the room hit
// zero, a shrinking message box never gave it back.
describe("Room for the cards above the message box on mobile", () => {
  const layout = (height: number) => ({ nativeEvent: { layout: { height } } }) as never;
  const mountRoom = (stranded: boolean) => {
    const threadId = ThreadId.make("bot-mobile-room");
    mocks.setLiveState({
      threadId,
      proposals: [],
      saves: [],
      questions: stranded
        ? [makeCard("card-1", "Question 1?", "2026-12-04T01:00:00.000Z", { unanchored: true })]
        : [],
    });
    let latest: ReturnType<typeof useNukoComposerCardsRoom> | null = null;
    function Harness() {
      latest = useNukoComposerCardsRoom({
        environmentId: envId,
        botThreadId: threadId,
        viewportHeight: 500,
      });
      return null;
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => {
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <Harness />
        </RegistryContext.Provider>,
      );
    });
    const room = () => latest!;
    return {
      room,
      layout: (events: { readonly overlay?: number; readonly cards?: number }) =>
        act(() => {
          if (events.cards !== undefined) room().onCardsLayout(layout(events.cards));
          if (events.overlay !== undefined) room().onOverlayLayout(layout(events.overlay));
        }),
      [Symbol.dispose]: () => {
        act(() => root.unmount());
        vi.unstubAllGlobals();
      },
    };
  };

  it("gives the room back when the message box shrinks after it ran out", () => {
    using ui = mountRoom(true);
    ui.layout({ cards: 100, overlay: 300 });
    expect(ui.room().room).toBe(500 - 200 - 12);
    // Large text and a long draft: the cards' cap reaches zero.
    ui.layout({ cards: 0, overlay: 512 });
    expect(ui.room().room).toBeLessThanOrEqual(0);
    // The draft is deleted; the cards' wrapper stays at zero, so only the overlay reports.
    ui.layout({ overlay: 300 });
    expect(ui.room().room).toBe(500 - 300 - 12);
  });

  it("does not measure the overlay while no card is stranded", () => {
    using ui = mountRoom(false);
    const before = ui.room().room;
    ui.layout({ overlay: 420 });
    expect(ui.room().room).toBe(before);
  });
});
