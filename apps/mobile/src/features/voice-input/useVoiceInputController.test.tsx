import { act, useEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  session: null as import("./voiceInputSession").VoiceInputSession | null,
}));

vi.mock("@react-navigation/native", () => ({
  StackActions: { pop: () => ({}), push: () => ({}) },
  useFocusEffect: (callback: () => void | (() => void)) => useEffect(callback, [callback]),
  useRoute: () => ({ key: "thread", name: "Thread" }),
}));
vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: { getRootState: () => undefined, dispatch: () => {} },
}));
vi.mock("./voiceDestination", async () => {
  const { Atom } = await import("effect/reactivity");
  return { prewarmVoiceDestination: () => {}, voicePrewarmConnectionAtom: Atom.make(null) };
});
vi.mock("./VoiceInputProvider", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    voiceInputAvailableAtom: Atom.make(true),
    useGlobalVoiceInput: () => {
      const session = harness.session!;
      const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
      return { ...snapshot, isAvailable: true, isBusy: false, session };
    },
  };
});

import { useVoiceInputController } from "./useVoiceInputController";
import { VoiceInputSession } from "./voiceInputSession";

function Composer(props: {
  readonly hidden: boolean;
  readonly onChangeDraftMessage?: (value: string) => void;
  readonly onController?: (controller: ReturnType<typeof useVoiceInputController>) => void;
}) {
  const controller = useVoiceInputController({
    ownerKey: "thread-1",
    label: "Thread",
    readDraftMessage: () => "",
    selection: { start: 0, end: 0 },
    hidden: props.hidden,
    onChangeDraftMessage: props.onChangeDraftMessage ?? (() => {}),
    onChangeSelection: () => {},
  });
  props.onController?.(controller);
  return null;
}

function setup(transcribe?: () => Promise<string>) {
  const session = new VoiceInputSession({
    recorder: {
      uri: "file:///voice.m4a",
      prepareToRecordAsync: async () => {},
      record: () => {},
      stop: async () => {},
    },
    getTranscriber: () => ({
      prepare: async () => ({
        locale: "en-US",
        transcribe: transcribe ?? (async () => ""),
      }),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    canStart: () => true,
    sampleRecording: () => null,
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
  });
  harness.session = session;
  let latestController: ReturnType<typeof useVoiceInputController> | null = null;
  const root = createRoot(document.createElement("div"));
  return {
    session,
    controller: () => latestController!,
    render: (hidden: boolean, onChangeDraftMessage?: (value: string) => void) =>
      act(() =>
        root.render(
          <Composer
            hidden={hidden}
            onController={(next) => {
              latestController = next;
            }}
            {...(onChangeDraftMessage === undefined ? {} : { onChangeDraftMessage })}
          />,
        ),
      ),
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      session.dispose();
    },
  };
}

it("commits transcription through the latest mounted draft writer rather than the one captured at start", async () => {
  let resolveTranscript!: (text: string) => void;
  using voice = setup(
    () =>
      new Promise<string>((resolve) => {
        resolveTranscript = resolve;
      }),
  );
  const initialWriter = vi.fn();
  const updatedWriter = vi.fn();

  voice.render(false, initialWriter);
  act(() => voice.controller().start());
  await vi.waitFor(() => expect(voice.session.getSnapshot().state.phase).toBe("recording"));

  // Re-render with a newer draft writer (e.g. after tapping "Send a message instead").
  voice.render(false, updatedWriter);
  act(() => {
    void voice.session.controller.stop();
  });
  await vi.waitFor(() => expect(resolveTranscript).toBeDefined());
  await act(async () => {
    resolveTranscript("What is the bridge");
    await Promise.resolve();
  });
  await vi.waitFor(() => expect(voice.session.getSnapshot().state.phase).toBe("idle"));

  expect(initialWriter).not.toHaveBeenCalled();
  expect(updatedWriter).toHaveBeenCalledWith("What is the bridge", { start: 18, end: 18 });
});
