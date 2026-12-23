import { resetAnswerGuardForTests } from "@t3tools/client-runtime/nuko/answer-guard";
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
  const dismissed: Array<string> = [];
  const paste = { handler: null as ((uris: ReadonlyArray<string>) => void) | null };
  const converting = { resolve: null as ((value: unknown) => void) | null };
  return {
    paste,
    converting,
    answers,
    dismissed,
    inputs,
    getLiveState: () => liveState,
    setLiveState: (next: NukoBotChatState | undefined) => {
      liveState = next;
    },
  };
});

vi.mock("../layout/nukoLayout", () => ({ useNukoLayout: () => ({ layout: "classic" }) }));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Platform: { OS: "ios" },
  View: (p: { children?: ReactNode }) => <div>{p.children}</div>,
  ScrollView: (p: { children?: ReactNode }) => <div>{p.children}</div>,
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
vi.mock("expo-paste-input", () => ({
  TextInputWrapper: (p: { children?: ReactNode }) => <div>{p.children}</div>,
}));
vi.mock("../../../components/ui/Menu", () => ({
  Menu: (p: {
    children?: ReactNode;
    actions: ReadonlyArray<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div>
      {p.children}
      {p.actions.map((action) => (
        <button
          key={action.id}
          type="button"
          onClick={() => p.onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../../lib/attachmentUpload", async () => {
  const Effect = await import("effect/Effect");
  return {
    uploadComposerAttachment: () =>
      Effect.succeed("pending-11111111-2222-4333-8444-555555555555-jpg"),
  };
});
vi.mock("../../../lib/composerImages", () => ({
  pickComposerMedia: async () => ({
    attachments: [
      {
        id: "picked",
        type: "image",
        name: "receipt.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 1200,
        previewUri: "file:///receipt.jpg",
      },
    ],
    error: null,
  }),
  pickComposerFiles: async () => ({ files: [], error: null }),
  convertPastedImagesToAttachments: () =>
    new Promise((resolve) => {
      mocks.converting.resolve = resolve;
    }),
  removePersistedComposerAttachmentFile: async () => undefined,
}));
vi.mock("../../threads/ComposerCamera", () => ({
  useComposerCamera: () => ({ camera: null, captureMedia: async () => null }),
}));
vi.mock("../../../state/preferences", () => ({
  loadResizeImageAttachments: async () => true,
}));
vi.mock("../../../lib/useNativePaste", () => ({
  useNativePaste: (handler: (uris: ReadonlyArray<string>) => void) => {
    mocks.paste.handler = handler;
    return () => undefined;
  },
}));
vi.mock("./botChatState", () => ({
  botChatEnvironment: {
    draftMailboxes: () => Symbol("mailboxes"),
    draftContacts: () => Symbol("contacts"),
    live: () => Symbol("live"),
    answerQuestion: { kind: "answer", permissionAtom: () => Symbol("perm") },
    retryAnswer: { kind: "retry" },
    replyToQuestion: { kind: "reply" },
    dismissQuestion: { kind: "dismiss" },
    keepDraft: { kind: "keep" },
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
    (command: { kind: string }) =>
    async ({ input }: { input: NukoQuestionAnswerInput }) => {
      if (command.kind === "dismiss") mocks.dismissed.push(input.questionId);
      mocks.answers.push(input);
      return { _tag: "Success", value: { accepted: true } };
    },
}));

import { clearDraftWork } from "./draftWork";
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
  resetAnswerGuardForTests();
  mocks.answers.length = 0;
  mocks.dismissed.length = 0;
  clearDraftWork("draft-1");
  mocks.inputs.clear();
  mocks.setLiveState(undefined);
});

describe("NukoDraftCard (mobile)", () => {
  it("sends exactly the subject and body Alex edited", async () => {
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

  it("keeps what Alex typed when the card leaves the screen and comes back", async () => {
    const first = mount(card());
    await first.press("Edit");
    first.type("Email body", "Hi Dana,\n\nHalf-written.");
    first.unmount();

    const again = mount(card());
    expect(again.container.textContent).toContain("Half-written.");
    await again.press("Send");
    expect(mocks.answers[0]?.answer).toMatchObject({
      draft: { body: "Hi Dana,\n\nHalf-written." },
    });
    again.unmount();
  });

  it("offers Send again and Dismiss when the answer did not reach the Bot", async () => {
    const ui = mount(
      card({
        status: "answered",
        answer: { option: 0 },
        answeredAt: "2026-12-09T02:01:00.000Z",
        delivery: "failed",
      }),
    );
    expect(ui.button("Send again")).toBeDefined();
    await ui.press("Dismiss");
    expect(mocks.dismissed).toEqual(["draft-1"]);
    ui.unmount();
  });

  it("sends Alex's reply to the Bot and keeps the draft open", async () => {
    const ui = mount(card());
    await ui.press("Reply");
    ui.type("Reply to the Bot", "Too long. Say only that the booth works.");
    await ui.press("Send to Bot");
    expect(mocks.answers).toEqual([
      {
        threadId,
        questionId: "draft-1",
        text: "Too long. Say only that the booth works.",
        client: "ios",
      },
    ]);
    expect(ui.container.textContent).toContain("Your reply went to the Bot.");
    expect(ui.button("Send")!.disabled).toBe(false);
    expect(ui.button("Discard")).toBeDefined();
    ui.unmount();
  });

  it("offers to show changes only when the text changed", () => {
    const version = (questionId: string, before: Partial<NukoBotDraft>) => {
      const replaces = { questionId: "old", draft: { ...draft, ...before } };
      return mount(card({ questionId, replaces }));
    };
    const subject = version("draft-new-subject", { subject: "Livestream" });
    expect(subject.container.textContent).toContain("Also changed: Subject");
    expect(subject.container.innerHTML).not.toMatch(/(Hide|Show) changes/);
    subject.unmount();
    const text = version("draft-new-text", { body: "Hi Dana" });
    expect(text.container.innerHTML).toMatch(/Hide changes/);
    text.unmount();
  });

  it("offers only Keep and Discard while a change is asked for", async () => {
    const asked = card({ change: { id: "change-1", at: "2026-12-09T02:02:00.000Z" } });
    const ui = mount(asked);
    expect(ui.container.textContent).toContain("You asked for a change.");
    for (const label of ["Send", "Edit", "Reply"]) expect(ui.button(label)).toBeUndefined();
    await ui.press("Keep it as it was");
    await ui.press("Discard");
    expect(mocks.answers).toMatchObject([
      { questionId: "draft-1", changeId: "change-1" },
      { questionId: "draft-1", answer: NUKO_DRAFT_DISCARD_ANSWER },
    ]);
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

  it("sends the email with the recipients and files Alex left in the editor", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "management@acme-fitness.example",
      subject: "Membership hold",
      body: "Please hold my membership for December.",
      mail: {
        from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
        to: ["management@acme-fitness.example"],
        cc: ["Ana Ruiz <ana.ruiz@example.com>"],
        attachments: [
          { name: "form.pdf", file: { type: "behest-upload", uploadId: "uploads/a/b/form.pdf" } },
        ],
      },
    };
    const ui = mount(card({ draft: mailDraft }));
    // The card shows where it goes, by address, and its files.
    expect(ui.container.textContent).toContain("alex@acme.test");
    expect(ui.container.textContent).toContain("Ana Ruiz <ana.ruiz@example.com>");
    expect(ui.container.textContent).toContain("form.pdf");
    await ui.press("Edit");
    ui.type("Bcc", "me@example.com,");
    const remove = (label: string) =>
      act(async () =>
        (ui.container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement).click(),
      );
    await remove("Remove Ana Ruiz <ana.ruiz@example.com>");
    await remove("Remove form.pdf");
    await ui.press("Photo Library");
    // The upload settles, and Send waits for it.
    await vi.waitFor(() => expect(ui.container.textContent).not.toContain("Uploading files"));
    await ui.press("Done");
    await ui.press("Send");
    expect(mocks.answers).toHaveLength(1);
    expect(mocks.answers[0]!.answer).toEqual({
      option: 0,
      draft: {
        ...mailDraft,
        mail: {
          from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
          to: ["management@acme-fitness.example"],
          bcc: ["me@example.com"],
          attachments: [
            {
              name: "receipt.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 1200,
              file: {
                type: "nuko",
                attachmentId: "pending-11111111-2222-4333-8444-555555555555-jpg",
              },
            },
          ],
        },
      },
    });
    ui.unmount();
  });

  it("holds Send while a pasted image is converted and uploaded", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "a@b.example",
      subject: "Receipt",
      body: "Attached.",
      mail: {
        from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
        to: ["a@b.example"],
      },
    };
    const ui = mount(card({ draft: mailDraft }));
    await ui.press("Edit");
    act(() => mocks.paste.handler!(["file:///pasted.png"]));
    await ui.press("Done");
    expect(ui.button("Send")!.disabled).toBe(true);
    await act(async () =>
      mocks.converting.resolve!({
        attachments: [
          {
            id: "p",
            type: "image",
            name: "pasted.png",
            mimeType: "image/png",
            sizeBytes: 10,
            previewUri: "file:///p.png",
          },
        ],
        error: null,
      }),
    );
    await vi.waitFor(() => expect(ui.button("Send")!.disabled).toBe(false));
    await ui.press("Send");
    expect(mocks.answers[0]!.answer).toMatchObject({
      draft: { mail: { attachments: [{ name: "pasted.png" }] } },
    });
    ui.unmount();
  });

  it("makes typed recipients chips on Done, and stays open on one that is not an address", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "a@b.example",
      subject: "Hi",
      body: "Hello.",
      mail: {
        from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
        to: ["a@b.example"],
      },
    };
    const ui = mount(card({ draft: mailDraft }));
    await ui.press("Edit");
    ui.type("To", "dana@acme");
    await ui.press("Done");
    expect(ui.container.textContent).toContain("Not an email address: dana@acme");
    ui.type("To", "dana@acme.example");
    await ui.press("Done");
    expect(ui.container.querySelector("[data-modal]")).toBeNull();
    await ui.press("Send");
    expect(mocks.answers[0]!.answer).toMatchObject({
      draft: { mail: { to: ["a@b.example", "dana@acme.example"] } },
    });
    ui.unmount();
  });

  it("leaves out a pasted image Alex removed before it was in", async () => {
    const mailDraft: NukoBotDraft = {
      kind: "email",
      to: "a@b.example",
      subject: "Receipt",
      body: "No image after all.",
      mail: {
        from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
        to: ["a@b.example"],
      },
    };
    const ui = mount(card({ draft: mailDraft }));
    await ui.press("Edit");
    act(() => mocks.paste.handler!(["file:///pasted.png"]));
    await act(async () =>
      (
        ui.container.querySelector('button[aria-label="Remove Pasted image"]') as HTMLButtonElement
      ).click(),
    );
    await act(async () =>
      mocks.converting.resolve!({
        attachments: [
          {
            id: "p",
            type: "image",
            name: "pasted.png",
            mimeType: "image/png",
            sizeBytes: 10,
            previewUri: "file:///p.png",
          },
        ],
        error: null,
      }),
    );
    await ui.press("Done");
    expect(ui.container.textContent).not.toContain("pasted.png");
    await ui.press("Send");
    expect(
      (mocks.answers[0]!.answer as { draft: NukoBotDraft }).draft.mail?.attachments,
    ).toBeUndefined();
    ui.unmount();
  });
});
