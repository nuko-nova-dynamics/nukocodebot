import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const menuCalls: Array<{
  title?: string;
  actions: ReadonlyArray<{ id?: string; title: string }>;
  onPressAction: (event: { nativeEvent: { event: string } }) => void;
}> = [];
const saves: Array<{ resolve: (result: { _tag: string }) => void; input: unknown }> = [];

vi.mock("react-native", () => ({
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => [
    {
      id: "bot",
      environmentId: "env",
      lineage: { parentThreadId: null },
      botConfig: {
        enabled: true,
        muteChildren: false,
        goals: [
          {
            id: "g-normal",
            text: "Keep the changelog current",
            priority: "normal",
            state: "open",
            setBy: "julio",
            createdAt: "2026-11-20T10:00:00.000Z",
            changedAt: "2026-11-20T10:00:00.000Z",
          },
          {
            id: "g-high",
            text: "Cut the 2.0 release",
            priority: "high",
            due: "2026-12-23",
            cadence: "active",
            waitingOn: "PR #281 merge",
            criteria: "Green CI and changelog updated",
            verifyCommand: "vp run check:changed",
            state: "open",
            setBy: "bot",
            createdAt: "2026-11-21T10:00:00.000Z",
            changedAt: "2026-11-21T10:00:00.000Z",
          },
        ],
      },
    },
  ],
}));
vi.mock("@t3tools/client-runtime/errors", () => ({ errorDisplayMessage: () => "refused" }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  isAtomCommandInterrupted: () => false,
  squashAtomCommandFailure: (result: unknown) => result,
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  AppTextInput: (props: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
    onSubmitEditing: () => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={(event) => props.onChangeText(event.target.value)}
      onKeyDown={(event) => (event.key === "Enter" ? props.onSubmitEditing() : undefined)}
    />
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => undefined }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    title?: string;
    actions: ReadonlyArray<{ id?: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => {
    menuCalls.push(props);
    return <div data-goal-menu>{props.children}</div>;
  },
}));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: (props: { label: string; description?: string }) => (
    <div data-goal>
      {props.label} | {props.description}
    </div>
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (props: { children?: ReactNode }) => <section>{props.children}</section>,
}));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => `id-${saves.length}-0000` }));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => Date.parse("2026-11-30T12:00:00Z") }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { quietThreadShellsAtom: {} },
  threadEnvironment: { setNukoBotChain: {} },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => (input: unknown) =>
    new Promise((resolve) => saves.push({ resolve, input })),
}));

import { NukoBotGoalsSection } from "./NukoBotGoalsSection";

it("lists goals in order, adds a goal once, and keeps a refused draft", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  try {
    act(() =>
      root.render(
        <NukoBotGoalsSection
          threadRef={{ environmentId: "env", threadId: "bot" } as never}
          canWrite
        />,
      ),
    );
    expect([...container.querySelectorAll("[data-goal]")].map((row) => row.textContent)).toEqual([
      "Cut the 2.0 release | High · Active · Due Dec 23 · Waiting on PR #281 merge · Criteria: Green CI and changelog updated · Verify: vp run check:changed · Set by the Bot",
      "Keep the changelog current | Set by you",
    ]);

    const blockedMenu = menuCalls.find((call) => call.title === "Cut the 2.0 release");
    expect(blockedMenu?.actions.map((action) => action.id)).toEqual([
      "clear-blocker:0|PR #281 merge",
      "done",
      "remove",
    ]);
    act(() =>
      blockedMenu!.onPressAction({
        nativeEvent: { event: "clear-blocker:0|PR #281 merge" },
      }),
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]!.input).toMatchObject({
      input: {
        threadId: "bot",
        nukoBotChain: {
          changeGoal: {
            id: "g-high",
            waitingOn: null,
            expectedWaitingOn: "PR #281 merge",
            expectedRevision: 0,
          },
        },
      },
    });
    await act(async () => saves[0]!.resolve({ _tag: "Success" }));

    act(() => byLabel("Add a goal")!.click());
    const input = byLabel("Goal") as HTMLInputElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Ship it",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      byLabel("Done")!.click();
      byLabel("Done")!.click();
    });
    expect(saves).toHaveLength(2);

    await act(async () => saves[1]!.resolve({ _tag: "Failure" }));
    expect((byLabel("Goal") as HTMLInputElement).value).toBe("Ship it");

    act(() => byLabel("Done")!.click());
    expect(saves).toHaveLength(3);
    await act(async () => saves[2]!.resolve({ _tag: "Success" }));
    expect(byLabel("Goal")).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
