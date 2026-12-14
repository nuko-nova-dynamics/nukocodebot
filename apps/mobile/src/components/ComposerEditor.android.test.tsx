import { RegistryContext } from "@effect/atom-react";
import { act, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

interface NativeEvent {
  readonly value: string;
  readonly selection: { readonly start: number; readonly end: number };
  readonly eventCount: number;
  readonly historyAction?: "undo" | "redo";
}

interface NativeProps {
  readonly ref?: Ref<unknown>;
  readonly controlledDocumentJson: string;
  readonly onComposerChange: (event: { readonly nativeEvent: NativeEvent }) => void;
  readonly onComposerSelectionChange?: (event: { readonly nativeEvent: NativeEvent }) => void;
}

const native = vi.hoisted(() => ({
  text: "",
  eventCount: 0,
  props: null as NativeProps | null,
}));

function NativeView(props: NativeProps) {
  const propsRef = useRef(props);
  useLayoutEffect(() => {
    Object.assign(native, { text: "", eventCount: 0 });
  }, []);
  useLayoutEffect(() => {
    propsRef.current = props;
    native.props = props;
  });
  const { controlledDocumentJson } = props;
  useLayoutEffect(() => {
    const document = JSON.parse(controlledDocumentJson) as {
      value: string;
      mostRecentEventCount: number;
    };
    if (document.mostRecentEventCount < native.eventCount) return;
    native.text = document.value;
  }, [controlledDocumentJson]);
  return null;
}

function emitChange(value: string, historyAction?: "undo" | "redo") {
  native.eventCount += 1;
  native.text = value;
  native.props!.onComposerChange({
    nativeEvent: {
      value,
      selection: { start: value.length, end: value.length },
      eventCount: native.eventCount,
      ...(historyAction === undefined ? {} : { historyAction }),
    },
  });
}

function emitSelection(value: string, historyAction?: "undo" | "redo") {
  native.eventCount += 1;
  native.text = value;
  native.props!.onComposerSelectionChange?.({
    nativeEvent: {
      value,
      selection: { start: value.length, end: value.length },
      eventCount: native.eventCount,
      ...(historyAction === undefined ? {} : { historyAction }),
    },
  });
}

vi.mock("expo", () => ({ requireNativeView: () => NativeView }));
vi.mock("expo-paste-input", () => ({
  TextInputWrapper: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../native/T3ComposerEditor", () => import("../native/T3ComposerEditor.native"));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  StyleSheet: { flatten: (style: unknown) => style },
}));
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    write() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("./ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./ui/AppText", () => ({ AppText: ({ children }: { children?: ReactNode }) => children }));
vi.mock("./ComposerContextSheet", () => ({ ComposerContextSheet: () => null }));
vi.mock("./AssistantCitationSheet", () => ({ AssistantCitationSheet: () => null }));
vi.mock("../features/threads/useOpenThreadLink", () => ({ useOpenThreadLink: () => vi.fn() }));
vi.mock("../state/peerLinks", () => ({ useLinkedEnvironments: () => [] }));
vi.mock("../state/model-mentions", () => ({ useModelMentions: () => [] }));
vi.mock("../state/preferences", async () => {
  const { Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make({ _tag: "Initial" }) };
});
vi.mock("../lib/composerContextClipboard", () => ({ importComposerContextClipboard: vi.fn() }));
vi.mock("../lib/useNativePaste", () => ({ useNativePaste: () => vi.fn() }));
vi.mock("../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../lib/nativeComposerTheme", () => ({ createNativeComposerTheme: () => ({}) }));
vi.mock("../lib/contextChipIconSource", () => ({ contextChipIconUri: () => "" }));
vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ fontFamilies: { regular: "sans-serif" } }),
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "0000" }));
vi.mock("../state/assets", () => ({ assetEnvironment: {} }));
vi.mock("../state/attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("../state/session", () => ({ environmentSession: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createEnvironmentRpcCommand: () => Symbol("rpc-command"),
  settlePromise: vi.fn(),
  squashAtomCommandFailure: vi.fn(),
}));

import { appAtomRegistry } from "../state/atom-registry";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
} from "../state/use-composer-drafts";
import { ComposerEditor } from "./ComposerEditor";

it("restores card A's binding on Android native undo (and redo) and never matches pasted identical text", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const draftKey = "environment:bot-android-undo";
  const cardA = {
    kind: "question",
    questionId: "card-a",
    question: "Ship tonight?",
    explicit: true,
  } as const;
  const cardB = {
    kind: "question",
    questionId: "card-b",
    question: "Use staging?",
    explicit: true,
  } as const;
  let activeCard: typeof cardA | typeof cardB = cardA;

  function BotComposer() {
    const draft = useComposerDraft(draftKey);
    return (
      <ComposerEditor
        draftKey={draftKey}
        value={draft.text}
        onChangeText={(text) =>
          setComposerDraftText(draftKey, text, { nukoAnswerOnStart: activeCard })
        }
      />
    );
  }

  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <BotComposer />
      </RegistryContext.Provider>,
    ),
  );
  try {
    // 1. Delete "Yes" typed for A -> A closes elsewhere so B is active -> Android undo restores A.
    await act(async () => emitChange("Yes"));
    expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual(cardA);
    await act(async () => emitChange(""));
    activeCard = cardB;
    await act(async () => emitChange("Yes", "undo"));
    expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual(cardA);

    // Redo clears the draft and a second undo restores A again.
    await act(async () => emitChange("", "redo"));
    await act(async () => emitChange("Yes", "undo"));
    expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual(cardA);

    // 2. Android selection-change preceding text-change during 1-char undo still restores A.
    activeCard = cardA;
    await act(async () => clearComposerDraftContent(draftKey));
    await act(async () => emitChange("1"));
    expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual(cardA);
    await act(async () => emitChange(""));
    activeCard = cardB;
    await act(async () => {
      emitSelection("1", "undo");
      emitChange("1", "undo");
    });
    expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual(cardA);

    // 3. Pasting identical "Yes" without historyAction binds to B, never restoring A by text match.
    activeCard = cardA;
    await act(async () => clearComposerDraftContent(draftKey));
    await act(async () => emitChange("Yes"));
    await act(async () => emitChange(""));
    activeCard = cardB;
    await act(async () => emitChange("Yes"));
    expect(getComposerDraftSnapshot(draftKey).nukoAnswer).toEqual(cardB);
  } finally {
    await act(async () => {
      clearComposerDraftContent(draftKey);
      root.unmount();
    });
  }
});
