import {
  EnvironmentId,
  NUKO_BOT_DRAFT_BODY_MAX_CHARS,
  ThreadId,
  type NukoBotChatState,
  type NukoBotDraft,
  type NukoBotQuestion,
  type NukoQuestionAnswerInput,
} from "@t3tools/contracts";
import { NUKO_DRAFT_DISCARD_ANSWER } from "@t3tools/shared/nuko/draftCard";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => {
  let liveState: NukoBotChatState | undefined;
  const answers: Array<NukoQuestionAnswerInput> = [];
  /** The latest props of each text field, by its accessibility label, so a test can type. */
  const inputs = new Map<string, { onChangeText: (text: string) => void; value: string }>();
  return {
    answers,
    inputs,
    getLiveState: () => liveState,
    setLiveState: (next: NukoBotChatState | undefined) => {
      liveState = next;
    },
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: (p: { children?: ReactNode }) => <div>{p.children}</div>,
  Modal: (p: { children?: ReactNode; visible?: boolean }) =>
    p.visible ? <div data-modal>{p.children}</div> : null,
  Pressable: (p: {
    children?: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={p.accessibilityLabel}
      disabled={p.disabled}
      onClick={p.onPress}
    >
      {p.children}
    </button>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    ScrollView: (p: { children?: ReactNode }) => <div data-composer-preview>{p.children}</div>,
  },
  useAnimatedStyle: () => ({}),
  useSharedValue: <T,>(initial: T) => ({ value: initial, set: () => {} }),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: (p: { children?: ReactNode }) => <div>{p.children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@effect/atom-react", async (orig) => {
  const m = await orig<typeof import("@effect/atom-react")>();
  return { ...m, useAtomValue: () => true };
});
vi.mock("expo-haptics", () => ({
  selectionAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: (p: { children?: ReactNode }) => <span>{p.children}</span>,
  AppTextInput: (p: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (text: string) => void;
  }) => {
    mocks.inputs.set(p.accessibilityLabel, { onChangeText: p.onChangeText, value: p.value });
    return <textarea aria-label={p.accessibilityLabel} value={p.value} readOnly />;
  },
}));
vi.mock("../../../components/ui/SheetHeader", () => ({
  SheetHeader: (p: { confirm: { label: string; onPress: () => void } }) => (
    <button type="button" onClick={p.confirm.onPress}>
      {p.confirm.label}
    </button>
  ),
}));
vi.mock("./botChatState", () => ({
  botChatEnvironment: {
    live: () => Symbol("live"),
    answerQuestion: { kind: "answer", permissionAtom: () => Symbol("perm") },
    retryAnswer: { kind: "retry" },
    questionState: () => Symbol("question-state"),
  },
}));
vi.mock("gt-react-native", async (orig) => {
  const gt = await orig<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT };
});
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: mocks.getLiveState() ?? null, error: null }),
}));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand:
    () =>
    async ({ input }: { input: NukoQuestionAnswerInput }) => {
      mocks.answers.push(input);
      return { _tag: "Success", value: { accepted: true } };
    },
}));

import { NukoDraftCard } from "./NukoDraftCard";

const envId = EnvironmentId.make("env-mobile-draft");
const threadId = ThreadId.make("bot-draft");
const draft: NukoBotDraft = {
  kind: "email",
  to: "dana@acme.example",
  subject: "Sunday livestream",
  body: "Hi Dana,\n\nYes, the new booth works.",
};
const card = (over: Partial<NukoBotQuestion> = {}): NukoBotQuestion => ({
  questionId: "draft-1",
  createdAt: "2026-12-09T02:00:00.000Z",
  question: "Send this to Dana?",
  options: [{ label: "Send" }, { label: "Discard" }],
  draft,
  status: "open",
  answer: null,
  answeredAt: null,
  delivery: null,
  unanchored: false,
  ...over,
});

function mount(question: NukoBotQuestion, options: { readonly composer?: boolean } = {}) {
  mocks.setLiveState({ questions: [question] } as unknown as NukoBotChatState);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    act(() =>
      root.render(
        <NukoDraftCard
          environmentId={envId}
          botThreadId={threadId}
          questionId={question.questionId}
          question={question.question}
          draft={draft}
          {...(options.composer ? { composerMaxHeight: { value: 300 } as never } : {})}
        />,
      ),
    );
  render();
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  return {
    container,
    button,
    press: async (label: string) => {
      await act(async () => button(label)!.click());
    },
    type: (field: string, text: string) => act(() => mocks.inputs.get(field)!.onChangeText(text)),
    /** The card as the server lists it now. */
    update: (next: NukoBotQuestion) => {
      mocks.setLiveState({ questions: [next] } as unknown as NukoBotChatState);
      render();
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
  mocks.inputs.clear();
  mocks.setLiveState(undefined);
});

describe("NukoDraftCard (mobile)", () => {
  it("sends exactly the subject and body Julio edited", async () => {
    const ui = mount(card());
    await ui.press("Edit");
    ui.type("Subject", "Sunday livestream: booth");
    ui.type("Email body", "Hi Dana,\n\nThe new booth works. See you Sunday.");
    await ui.press("Done");
    // The card shows the edited text it will send.
    expect(ui.container.textContent).toContain("The new booth works. See you Sunday.");
    await ui.press("Send");

    const edit = {
      subject: "Sunday livestream: booth",
      body: "Hi Dana,\n\nThe new booth works. See you Sunday.",
    };
    expect(mocks.answers).toHaveLength(1);
    expect(mocks.answers[0]).toEqual({
      threadId,
      questionId: "draft-1",
      answer: { option: 0, draft: { kind: "email", to: "dana@acme.example", ...edit } },
      client: "ios",
    });
    ui.unmount();
  });

  it("answers Discard with the discard option", async () => {
    const ui = mount(card());
    await ui.press("Discard");
    expect(mocks.answers.map((input) => input.answer)).toEqual([NUKO_DRAFT_DISCARD_ANSWER]);
    ui.unmount();
  });

  it("turns Send off for an empty, over-long, or multi-line-subject edit", async () => {
    const ui = mount(card());
    await ui.press("Edit");
    ui.type("Email body", "   ");
    expect(ui.button("Send")!.disabled).toBe(true);
    ui.type("Email body", "x".repeat(NUKO_BOT_DRAFT_BODY_MAX_CHARS + 1));
    expect(ui.button("Send")!.disabled).toBe(true);
    expect(ui.container.textContent).toContain("Too long to send.");
    ui.type("Email body", "Fine.");
    ui.type("Subject", "Two\nlines");
    expect(ui.button("Send")!.disabled).toBe(true);
    ui.type("Subject", "One line");
    expect(ui.button("Send")!.disabled).toBe(false);
    ui.unmount();
  });

  it("drops unsent edits once the card is discarded", async () => {
    const ui = mount(card());
    await ui.press("Edit");
    ui.type("Email body", "An edit that never went.");
    await ui.press("Done");
    ui.update(
      card({
        status: "answered",
        answer: { option: 1 },
        answeredAt: "2026-12-09T02:01:00.000Z",
        delivery: "delivered",
      }),
    );
    expect(ui.container.textContent).toContain("Yes, the new booth works.");
    expect(ui.container.textContent).not.toContain("An edit that never went.");
    ui.unmount();
  });

  it("shows the text as sent, and says it was edited", () => {
    const sent = { ...draft, body: "Edited body." };
    const ui = mount(
      card({
        status: "answered",
        answer: { option: 0 },
        sentDraft: sent,
        answeredAt: "2026-12-09T02:01:00.000Z",
        delivery: "delivered",
      }),
    );
    expect(ui.container.textContent).toContain("Edited body.");
    expect(ui.container.textContent).toContain("Approved with your edits");
    expect(ui.button("Send")).toBeUndefined();
    ui.unmount();
  });

  it("above the message box, shows the whole body in its preview, with every action outside it", () => {
    const body = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}`).join("\n");
    const long = { ...draft, body };
    const ui = mount(card({ draft: long }), { composer: true });
    ui.update(card({ draft: long }));
    const preview = ui.container.querySelector("[data-composer-preview]");
    expect(preview?.textContent).toContain("Line 30");
    expect(ui.button("Show all")).toBeUndefined();
    for (const label of ["Edit", "Discard", "Send"]) {
      expect(ui.button(label)).toBeDefined();
      expect(preview?.contains(ui.button(label)!)).toBe(false);
    }
    ui.unmount();
  });
});
