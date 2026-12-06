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
  return {
    answers,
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
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 320, height: 600, fontScale: 1 }),
  View: (p: { children?: ReactNode }) => <div>{p.children}</div>,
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
vi.mock("react-native-reanimated", () => ({
  default: { View: (p: { children?: ReactNode }) => <div>{p.children}</div> },
  useAnimatedStyle: () => ({}),
  useDerivedValue: () => ({ value: 0 }),
  useSharedValue: <T,>(initial: T) => ({ value: initial, set: () => {} }),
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
  writeFileAtomically: async (_f: unknown, t: string) => mocks.setDocument(t),
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: (p: { children?: ReactNode }) => <span>{p.children}</span>,
}));
vi.mock("gt-react-native", async (orig) => {
  const gt = await orig<typeof import("gt-react-native")>();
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
  useNukoAnswerTarget,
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

function mountComposer(threadId: ThreadId) {
  const thread = {
    id: threadId,
    lineage: { parentThreadId: null },
    botConfig: { enabled: true, muteChildren: false },
  } as const;
  let latestTarget: NukoAnswerTarget | null = null;
  let send: (questionId: string, draftKey: string) => Promise<boolean> = async () => false;
  function Harness() {
    latestTarget = useNukoAnswerTarget(envId, thread);
    send = useNukoAnswerFromComposer(envId, threadId);
    return latestTarget === null ? null : <NukoAnswerLine target={latestTarget} />;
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
    rerender,
    target: () => latestTarget,
    button: (label: string) =>
      [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(label)),
    send: (q: string, k: string) => send(q, k),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

afterEach(() => {
  mocks.answers.length = 0;
  mocks.resetAnswerHandler();
  mocks.setLiveState(undefined);
  mocks.setLiveError(null);
  mocks.setDocument(JSON.stringify({ schemaVersion: 1, drafts: {} }));
});

describe("Bot question card draft targeting on mobile", () => {
  it("holds remote-answered drafts, handles RPC failure, late ack, /clear, and Send-as-message", async () => {
    const threadId = ThreadId.make("bot-mobile-remote");
    const draftKey = scopedThreadKey(envId, threadId);
    const cardB = makeCard("card-b", "Use staging?", "2026-12-04T01:00:00.000Z");
    const cardA = makeCard("card-a", "Ship tonight?", "2026-12-04T02:00:00.000Z");
    mocks.setLiveState({ threadId, proposals: [], saves: [], questions: [cardB, cardA] });
    const ui = mountComposer(threadId);
    try {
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
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-b" });
      act(() => changeText("Only after the release.", "undo"));
      expect(ui.target()).toMatchObject({ kind: "answered", questionId: "card-a" });
      act(() => changeText("", "redo"));
      act(() => changeText("Only after the release."));
      expect(ui.target()).toMatchObject({ kind: "answering", questionId: "card-b" });
    } finally {
      history.dispose();
      act(() => clearComposerDraftContent(draftKey));
      ui.unmount();
    }
  });
});

// Grok-level multiple choice on the iPhone.
describe("Multiple-choice cards on mobile", () => {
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
});
