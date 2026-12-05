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
import { type SharedValue, useSharedValue } from "react-native-reanimated";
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
  let fontScale = 1;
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
  return {
    answers,
    refresh,
    getFontScale: () => fontScale,
    setFontScale: (next: number) => {
      fontScale = next;
    },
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
  useWindowDimensions: () => ({ width: 320, height: 600, fontScale: mocks.getFontScale() }),
  View: (props: { children?: ReactNode; className?: string }) => (
    <div data-class={props.className}>{props.children}</div>
  ),
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    className?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel}
      data-class={props.className}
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

// Shared and derived values read through on every access, so a test sees what the UI thread
// would, and writing one re-renders nothing, as on device.
// Like Reanimated's native mappers: a worklet runs on render and again when a shared value in its
// own closure changes. Inputs are found in arrays and plain objects, never inside a function.
vi.mock("react-native-reanimated", async () => {
  const { useRef } = await import("react");
  const subscribers = Symbol("subscribers");
  type Shared<T> = { value: T; set: (next: T) => void; [subscribers]: Set<() => void> };
  const makeShared = <T,>(initial: T): Shared<T> => {
    let current = initial;
    const subs = new Set<() => void>();
    const shared: Shared<T> = {
      [subscribers]: subs,
      get value() {
        return current;
      },
      set value(next: T) {
        current = next;
        for (const run of subs) run();
      },
      set: (next: T) => {
        shared.value = next;
      },
    };
    return shared;
  };
  const inputsOf = (input: unknown, found: Array<Set<() => void>>) => {
    if (Array.isArray(input)) {
      for (const item of input) if (item) inputsOf(item, found);
    } else if (typeof input === "object" && input !== null && subscribers in input) {
      found.push((input as Shared<unknown>)[subscribers]);
    } else if (typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype) {
      for (const item of Object.values(input as Record<string, unknown>)) {
        if (item) inputsOf(item, found);
      }
    }
    return found;
  };
  const useMapper = <T,>(updater: () => T, apply: (next: T) => void) => {
    const stop = useRef<(() => void) | null>(null);
    stop.current?.();
    const inputs = inputsOf((updater as { __closure?: unknown }).__closure ?? [], []);
    const run = () => apply(updater());
    for (const subs of inputs) subs.add(run);
    stop.current = () => {
      for (const subs of inputs) subs.delete(run);
    };
    run();
  };
  return {
    default: {
      View: (props: {
        children?: ReactNode;
        className?: string;
        style?: { maxHeight?: number };
      }) => (
        <div data-max-height={props.style?.maxHeight} data-class={props.className}>
          {props.children}
        </div>
      ),
    },
    useAnimatedStyle: <T extends object>(updater: () => T) => {
      const style = useRef<T | null>(null);
      style.current ??= {} as T;
      const current = style.current;
      useMapper(updater, (next) => Object.assign(current, next));
      return current;
    },
    useDerivedValue: <T,>(updater: () => T) => {
      const derived = useRef<Shared<T> | null>(null);
      derived.current ??= makeShared(undefined as T);
      const shared = derived.current;
      useMapper(updater, (next) => shared.set(next));
      return shared;
    },
    useSharedValue: <T,>(initial: T) => {
      const shared = useRef<Shared<T> | null>(null);
      shared.current ??= makeShared(initial);
      return shared.current;
    },
  };
});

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
  AppText: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessible?: boolean;
    numberOfLines?: number;
  }) => (
    <span
      aria-label={props.accessibilityLabel}
      data-accessible={props.accessible}
      data-lines={props.numberOfLines}
    >
      {props.children}
    </span>
  ),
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
  useNukoComposerCardsMaxHeight,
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
  mocks.setFontScale(1);
  mocks.setLiveState(undefined);
  mocks.setDocument(JSON.stringify({ schemaVersion: 1, drafts: {} }));
});

describe("Bot question card draft targeting on mobile", () => {
  it("keeps the exact question and draft while the Answering label grows at large text", () => {
    const threadId = ThreadId.make("bot-mobile-large-answer-label");
    const draftKey = scopedThreadKey(envId, threadId);
    const question =
      "Which release note should the review include after all three safety checks finish?";
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", question, "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });
    const ui = mountComposer(threadId);
    const label = () =>
      [...ui.container.querySelectorAll("span[data-lines]")].find((node) =>
        node.textContent?.startsWith("Answering:"),
      );
    try {
      for (const scale of [1, 1.49]) {
        mocks.setFontScale(scale);
        ui.rerender();
        expect(label()?.getAttribute("data-lines")).toBe("1");
        expect(label()?.parentElement?.dataset.class).toContain("flex-row");
        expect(ui.container.querySelector("button")?.dataset.class).toContain("max-w-[45%]");
      }
      act(() => {
        setComposerDraftText(draftKey, "Keep the entire draft.\nIncluding this line.", {
          nukoAnswerOnStart: nukoAnswerOnDraftStart(ui.target()),
        });
      });
      for (const scale of [1.5, 2, 3]) {
        mocks.setFontScale(scale);
        ui.rerender();
        expect(label()?.parentElement?.dataset.class).toContain("flex-col");
        expect(label()?.getAttribute("data-lines")).toBe("2");
        expect(label()?.getAttribute("data-accessible")).toBe("true");
        expect(label()?.getAttribute("aria-label")).toBe(`Answering: ${question}`);
        expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-a" });
        expect(getComposerDraftSnapshot(draftKey).text).toBe(
          "Keep the entire draft.\nIncluding this line.",
        );
      }
      const button = [...ui.container.querySelectorAll("button")].find((node) =>
        node.textContent?.includes("Send a message instead"),
      );
      expect(button).toBeDefined();
      act(() => button!.click());
      expect(getComposerDraftSnapshot(draftKey)).toMatchObject({
        text: "Keep the entire draft.\nIncluding this line.",
        nukoAnswer: { kind: "message" },
      });
      expect(mocks.answers).toHaveLength(0);
    } finally {
      ui.unmount();
    }
  });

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

// PR review, then Codex rounds 13 to 15: several cards stranded above the message box pushed the
// older ones off the screen, and a room worked out from two measurements went stale when cards came
// and went. The room now comes from one measurement, the stack below the cards.
describe("Cards above the message box on mobile", () => {
  const layout = (height: number) => ({ nativeEvent: { layout: { height } } }) as never;
  const threadId = ThreadId.make("bot-mobile-stranded");
  const stranded = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      makeCard(
        `card-${index + 1}`,
        `Question ${index + 1}?`,
        `2026-12-04T0${index + 1}:00:00.000Z`,
        {
          unanchored: true,
        },
      ),
    );
  const showCards = (count: number) =>
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: stranded(count) });

  /** The screen as `ThreadDetailScreen` wires it: viewport 500, no header, keyboard closed. */
  const mountScreen = (
    input: { readonly slotHidden?: boolean; readonly keyboardOffset?: number } = {},
  ) => {
    const keyboard: { translation?: SharedValue<number>; progress?: SharedValue<number> } = {};
    let renders = 0;
    let latest: ReturnType<typeof useNukoComposerCardsMaxHeight> | null = null;
    const props = { slotHidden: input.slotHidden ?? false };
    function Screen() {
      renders += 1;
      keyboard.translation = useSharedValue(0);
      keyboard.progress = useSharedValue(0);
      latest = useNukoComposerCardsMaxHeight({
        enabled: true,
        screenAreaHeight: 500,
        navigationHeaderHeight: 0,
        bottomInset: 0,
        keyboardTranslation: keyboard.translation,
        keyboardProgress: keyboard.progress,
        keyboardOffset: input.keyboardOffset ?? 0,
        keyboardStickyEnabled: true,
        initialBelowHeight: 100,
        composerSlotHidden: props.slotHidden,
      });
      return (
        <NukoComposerQuestionCards
          environmentId={envId}
          botThreadId={threadId}
          maxHeight={latest.maxHeight}
        />
      );
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = () =>
      act(() => {
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <Screen />
          </RegistryContext.Provider>,
        );
      });
    render();
    return {
      render,
      renders: () => renders,
      setSlotHidden: (hidden: boolean) => {
        props.slotHidden = hidden;
        render();
      },
      above: (height: number) => latest!.onAboveLayout(layout(height)),
      below: (height: number) => latest!.onBelowLayout(layout(height)),
      maxHeight: () => latest!.maxHeight.value,
      /** A keyboard frame, as `useReanimatedKeyboardAnimation` reports it on the UI thread. */
      keyboardFrame: (height: number, progress: number) => {
        keyboard.translation!.set(-height);
        keyboard.progress!.set(progress);
      },
      keyboardProgressTo: (progress: number) => keyboard.progress!.set(progress),
      /** The slot's style as the UI thread holds it; the mock hands back the plain style. */
      slotMaxHeight: () =>
        (latest!.slotStyle as unknown as { readonly maxHeight: number }).maxHeight,
      cardsClass: () =>
        container.querySelector("[data-max-height]")?.getAttribute("data-class") ?? "",
      drawnMaxHeight: () =>
        container.querySelector("[data-max-height]")?.getAttribute("data-max-height"),
      text: () => container.textContent ?? "",
      [Symbol.dispose]: () => {
        act(() => root.unmount());
        vi.unstubAllGlobals();
      },
    };
  };

  it("scroll every card within the cap, and draw nothing without one", () => {
    showCards(3);
    using screen = mountScreen();
    screen.below(288);
    screen.render();
    expect(screen.drawnMaxHeight()).toBe(String(200));
    for (const card of stranded(3)) expect(screen.text()).toContain(card.question);
    showCards(0);
    screen.render();
    expect(screen.drawnMaxHeight()).toBeUndefined();
  });

  // Codex round 15: the last card leaves, then a new one arrives while nothing below it changes.
  it("gives a new card its room after the last one left, with no layout in between", () => {
    showCards(1);
    using screen = mountScreen();
    screen.below(288);
    expect(screen.maxHeight()).toBe(200);
    showCards(0);
    screen.render();
    showCards(1);
    screen.render();
    expect(screen.drawnMaxHeight()).toBe(String(200));
  });

  it("keeps what the stack below reported while no card showed", () => {
    showCards(0);
    using screen = mountScreen();
    screen.below(420);
    showCards(1);
    screen.render();
    expect(screen.drawnMaxHeight()).toBe(String(500 - 420 - 12));
  });

  // Codex round 14: once the room ran out, a shrinking message box gave it back.
  it("follows the message box growing until the room is gone and shrinking back", () => {
    showCards(2);
    using screen = mountScreen();
    screen.below(200);
    expect(screen.maxHeight()).toBe(200);
    screen.below(460);
    expect(screen.maxHeight()).toBe(28);
    screen.below(512);
    expect(screen.maxHeight()).toBe(0);
    screen.below(200);
    expect(screen.maxHeight()).toBe(200);
  });

  it("ignores the zero height of a hidden composer slot", () => {
    showCards(1);
    using screen = mountScreen();
    screen.below(280);
    screen.setSlotHidden(true);
    screen.below(0);
    screen.setSlotHidden(false);
    expect(screen.maxHeight()).toBe(Math.min(500 - 280 - 12, 200));
    // A late zero from the hidden frame changes nothing either.
    screen.below(0);
    expect(screen.maxHeight()).toBe(Math.min(500 - 280 - 12, 200));
  });

  // Codex round 16: an approval for a long command opened above the stranded cards.
  it("gives the panels above the cards their room and takes it back when they close", () => {
    showCards(3);
    using screen = mountScreen();
    screen.below(100);
    expect(screen.maxHeight()).toBe(200);
    screen.above(300);
    expect(screen.maxHeight()).toBe(500 - 300 - 100 - 12);
    screen.above(420);
    expect(screen.maxHeight()).toBe(0);
    screen.above(0);
    expect(screen.maxHeight()).toBe(200);
  });

  // Codex round 16: the Answering line or a pasted draft grew the stack before it was measured.
  it("lets layout shrink the cards within one bound while the stack below grows", () => {
    showCards(3);
    using screen = mountScreen();
    screen.above(40);
    screen.below(100);
    expect(screen.cardsClass().split(" ")).toContain("shrink");
    expect(screen.slotMaxHeight()).toBe(500 - 40 - 12);
    // The stack below grows by 160 and is measured a frame later: the bound has not moved, so
    // the 160 comes out of the cards, and the measurement then agrees with layout.
    screen.below(260);
    expect(screen.slotMaxHeight()).toBe(500 - 40 - 12);
    expect(screen.maxHeight()).toBe(Math.min(500 - 40 - 260 - 12, 200));
    // A stack below taller than the room keeps its height.
    screen.below(600);
    expect(screen.slotMaxHeight()).toBe(600);
  });

  // Codex round 17: the keyboard rose frame by frame while nothing re-rendered.
  it("follows the keyboard frame by frame without a render", () => {
    showCards(3);
    using screen = mountScreen();
    screen.above(40);
    screen.below(100);
    const before = screen.renders();
    for (const [height, progress] of [
      [0, 0],
      [120, 0.35],
      [240, 0.7],
      [336, 1],
      [120, 0.35],
      [0, 0],
    ] as const) {
      screen.keyboardFrame(height, progress);
      expect(screen.maxHeight()).toBeCloseTo(
        Math.max(0, Math.min(500 - height - 40 - 100 - 12, (500 - height) * 0.4)),
      );
      expect(screen.slotMaxHeight()).toBe(Math.max(500 - height - 40 - 12, 100));
    }
    expect(screen.renders()).toBe(before);
  });

  it("updates the card and slot heights when only keyboard progress changes", () => {
    showCards(3);
    using screen = mountScreen({ keyboardOffset: 34 });
    screen.above(40);
    screen.below(100);
    const before = screen.renders();
    screen.keyboardFrame(336, 0);

    // A progress-only frame must run the mapper without updating translation or rendering React.
    const heights = [0, 0.5, 1, 0.25, 0].map((progress) => {
      screen.keyboardProgressTo(progress);
      return [screen.maxHeight(), screen.slotMaxHeight()];
    });
    expect(screen.renders()).toBe(before);
    expect(heights).toEqual([
      [12, 112],
      [29, 129],
      [46, 146],
      [20.5, 120.5],
      [12, 112],
    ]);
  });

  it("re-renders nothing while the message box animates its height", () => {
    showCards(2);
    using screen = mountScreen();
    const before = screen.renders();
    for (const height of [120, 160, 200, 260, 340, 440, 500, 400, 300, 200, 120]) {
      screen.below(height);
      expect(screen.maxHeight()).toBe(Math.max(0, Math.min(500 - height - 12, 200)));
    }
    // Nor while a panel above opens and closes.
    for (const height of [0, 180, 360, 0]) {
      screen.above(height);
      expect(screen.maxHeight()).toBe(Math.max(0, Math.min(500 - height - 120 - 12, 200)));
    }
    expect(screen.renders()).toBe(before);
  });
});
