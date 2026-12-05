import {
  EnvironmentId,
  ThreadId,
  type NukoOpenWorkItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  shells: new Map<string, unknown>(),
  hasWorker: false,
  write: vi.fn(),
  dismiss: vi.fn(),
  permitDismiss: false,
}));
const key = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
const home = { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("bot") };
const other = { ...home, environmentId: EnvironmentId.make("other") };
const base = {
  threadId: ThreadId.make("same-worker"),
  startedAt: "2026-12-05T11:00:00.000Z",
  changedAt: "2026-12-05T12:10:00.000Z",
} as const;
const items = [
  {
    ...base,
    id: "first",
    title: "Linked QA",
    machine: "Builder",
    environmentId: EnvironmentId.make("builder"),
    state: "ended",
    outcome: "unreadable",
    unreported: true,
  },
  { ...base, id: "waiting", title: "Choose defaults", state: "needsInput" },
  { ...base, id: "quiet", title: "Index notes", state: "running", stalled: true },
  {
    ...base,
    id: "closed",
    title: "Old report",
    state: "closed",
    closedBy: "bot",
    reason: "The checklist replaced it.",
  },
] as const satisfies ReadonlyArray<NukoOpenWorkItem>;
const section = (
  ref: ScopedThreadRef,
  openWork?: ReadonlyArray<NukoOpenWorkItem>,
  hidden?: number,
  standbyOf?: { readonly homeEnvironmentId: EnvironmentId; readonly botThreadId: ThreadId },
  availability: "connected" | "offline" | "archived" | "muted" = "connected",
) =>
  fixture.shells.set(key(ref), {
    id: ref.threadId,
    environmentId: ref.environmentId,
    lineage: { parentThreadId: null },
    archivedAt: availability === "archived" ? base.changedAt : null,
    connectionPhase: availability === "offline" ? "offline" : "connected",
    botConfig: {
      openWork,
      openWorkHidden: hidden,
      standbyOf,
      notifications: { message: availability === "muted" ? "off" : undefined },
    },
  });

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (id: EnvironmentId | null) => id === home.environmentId && fixture.permitDismiss,
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ActivityIndicator: () => null,
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Pressable: ({
    children,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel: string;
    disabled: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: () => null,
  Switch: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({}) }));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({ title, onBack }: { title: string; onBack?: () => void }) => (
    <header>
      {title}
      {onBack ? <button onClick={onBack}>Back</button> : null}
    </header>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: (props: {
    children: ReactNode;
    accessibilityLabel: string;
    onPress: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../state/entities", () => ({
  useQuietThreadShell: (ref: ScopedThreadRef) => fixture.shells.get(key(ref)) ?? null,
  readThreadShell: (ref: ScopedThreadRef) => fixture.shells.get(key(ref)) ?? null,
  useProject: () => null,
}));
vi.mock("../../state/botFiles", () => ({
  botFilesEnvironment: { writeNote: { permissionAtom: () => null }, files: () => null },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, error: null, refresh: vi.fn() }),
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: {} }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (id: EnvironmentId) => id === home.environmentId && fixture.permitDismiss,
}));
vi.mock("../nuko/botChat/botChatState", () => ({
  botChatEnvironment: {
    dismissListedOpenWork: { permissionAtom: (id: EnvironmentId | null) => id },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === undefined ? fixture.write : fixture.dismiss),
}));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => Date.parse("2026-12-05T12:20:00Z") }));
vi.mock("./useBotBoard", () => ({
  useBotBoard: () => ({ needsYou: [], working: fixture.hasWorker ? [{}] : [], done: [] }),
}));
vi.mock("./BotAvatarChooser", () => ({ BotAvatarChooser: () => null }));
vi.mock("../nuko/botChat/NukoBotActionRow", () => ({ NukoPendingProactiveProposals: () => null }));
vi.mock("../nuko/routines/BotRoutinesSection", () => ({ BotRoutinesSection: () => null }));
vi.mock("../nuko/NukoBotChainSection", () => ({ NukoBotChainSection: () => null }));
vi.mock("../nuko/NukoBotGoalsSection", () => ({ NukoBotGoalsSection: () => null }));
vi.mock("../nuko/NukoBotHomeSection", () => ({ NukoBotHomeSection: () => null }));
vi.mock("../nuko/NukoBotBackupSection", () => ({ NukoBotBackupSection: () => null }));
vi.mock("../nuko/NukoBotProjectsSection", () => ({ NukoBotProjectsSection: () => null }));
vi.mock("../nuko/NukoBotToolsSection", () => ({ NukoBotToolsSection: () => null }));
vi.mock("../nuko/notifications/BotNotificationsSection", () => ({
  BotNotificationsSection: () => null,
}));
vi.mock("../nuko/details/NukoBotProfile", () => ({
  NukoBotProfile: () => null,
  useNukoBotDetailsFacts: () => ({ routinesOn: null, computer: "Local", projects: 0 }),
}));
vi.mock("../nuko/standby/NukoBotStandbySection", () => ({ NukoBotStandbySection: () => null }));
vi.mock("../nuko/workers/workerTools", () => ({ useNukoWorkerTools: () => new Map() }));

import { BotInspectorPane } from "./BotInspectorPane";

function mount() {
  fixture.shells.clear();
  fixture.hasWorker = false;
  fixture.write.mockClear();
  fixture.dismiss.mockReset();
  fixture.permitDismiss = false;
  const open = vi.fn();
  const container = document.createElement("div");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container);
  return {
    render: (ref: ScopedThreadRef) =>
      act(() => root.render(<BotInspectorPane threadRef={ref} onOpenThread={open} />)),
    button: (label: string) =>
      [...container.querySelectorAll("button")].find((b) =>
        (b.getAttribute("aria-label") ?? b.textContent)?.startsWith(label),
      ),
    text: () => container.textContent ?? "",
    close: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
    open,
  };
}

it("shows selected open work, not another environment's Bot or the Workers list", () => {
  const app = mount();
  try {
    section(home, items, 3);
    section(other, [{ ...base, id: "other", title: "Other owner item", state: "running" }]);
    app.render(home);
    expect(app.button("Workers")).toBeUndefined();
    expect(app.button("Open work")).toBeDefined();
    act(() => app.button("Open work")?.click());
    expect(app.text()).toMatch(
      /Linked QA.*Choose defaults.*Index notes.*Closed without a report.*Old report/,
    );
    expect(app.text()).toContain("Can't be read, not reported · 10m · Builder · On your list");
    expect(app.text()).toContain("Needs input · 10m");
    expect(app.text()).toContain("No activity · 10m");
    expect(app.text()).toContain("Closed by the Bot · 10m · The checklist replaced it.");
    expect(app.text()).toContain("3 more not shown");
    expect(app.text()).not.toContain("Other owner item");
    expect(app.button("Linked QA")).toBeUndefined();
    app.render(other);
    expect(app.text()).toContain("Other owner item");
    expect(app.text()).not.toContain("Linked QA");
    section(other, undefined, 2);
    app.render(other);
    expect(app.text()).toContain("2 more not shown");
    expect(app.text()).not.toContain("Other owner item");
    section(other);
    app.render(other);
    expect(app.text()).toContain("No open work listed");
    section(other, [{ ...base, id: "shadow", title: "Shadow only", state: "running" }], 9, {
      homeEnvironmentId: home.environmentId,
      botThreadId: home.threadId,
    });
    app.render(other);
    expect(app.text()).toContain("No open work listed");
    expect(app.text()).not.toMatch(/Shadow only|9 more not shown/);
    act(() => app.button("Back")?.click());
    expect(app.button("Open work")).toBeUndefined();
    expect(fixture.write).not.toHaveBeenCalled();
    expect(app.open).not.toHaveBeenCalled();
  } finally {
    app.close();
  }
});

it("retains ordinary Workers navigation when no open-work snapshot is present", () => {
  const app = mount();
  try {
    fixture.hasWorker = true;
    section(home);
    app.render(home);
    expect(app.button("Workers")).toBeDefined();
    expect(app.button("Open work")).toBeUndefined();
  } finally {
    app.close();
  }
});

it("dismisses only an authorized listed round and keeps the server's row until projection", async () => {
  const app = mount();
  try {
    const listed = (dismissRound: number) => [{ ...items[0], dismissRound }, ...items.slice(1)];
    fixture.permitDismiss = true;
    section(home, items, 3);
    app.render(home);
    act(() => app.button("Open work")?.click());
    expect(app.button("Dismiss")).toBeUndefined(); // Older server: no per-row capability.
    for (const entered of ["offline", "archived", "muted"] as const) {
      section(home, listed(1), 3, undefined, entered);
      app.render(home);
      expect(app.button("Dismiss")).toBeUndefined();
    }
    section(other, listed(1), 3);
    app.render(other);
    expect(app.button("Dismiss")).toBeUndefined();
    section(home, listed(1), 3);
    app.render(home);
    const stale = app.button("Dismiss, Linked QA")!;
    expect(stale).toBeDefined();
    fixture.permitDismiss = false; // Authorization disappeared before React painted.
    act(() => stale.click());
    expect(fixture.dismiss).not.toHaveBeenCalled();
    fixture.permitDismiss = true;
    section(home, listed(2), 3); // Same id and timestamp, different round.
    act(() => stale.click());
    expect(fixture.dismiss).not.toHaveBeenCalled();
    app.render(home);
    let finish!: (reply: unknown) => void;
    fixture.dismiss.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const current = app.button("Dismiss, Linked QA")!;
    act(() => {
      current.click();
      current.click();
    });
    expect(fixture.dismiss).toHaveBeenCalledExactlyOnceWith({
      environmentId: home.environmentId,
      input: { threadId: home.threadId, itemId: items[0].id, round: 2 },
    });
    expect(app.button("Dismiss")?.disabled).toBe(true);
    await act(async () => finish({ _tag: "Failure" }));
    expect(app.text()).toContain("Dismissal not confirmed. You can try again.");
    expect(app.button("Dismiss")?.disabled).toBe(false);
    expect(fixture.dismiss).toHaveBeenCalledTimes(1);

    fixture.dismiss.mockResolvedValueOnce({
      _tag: "Success",
      value: { status: "alreadyDismissed" },
    });
    await act(async () => app.button("Dismiss")?.click());
    expect(fixture.dismiss).toHaveBeenCalledTimes(2);
    expect(app.text()).toContain("Dismissal accepted. Waiting for the list to update.");
    expect(app.text()).toContain("On your list");
    expect(app.text()).not.toContain("Dismissed by you");
    expect(app.text()).toContain("3 more not shown");
    expect(app.button("Dismiss")?.disabled).toBe(true);

    section(home, listed(3), 3);
    app.render(home);
    expect(app.button("Dismiss")?.disabled).toBe(false);
    fixture.dismiss.mockResolvedValueOnce({ _tag: "Success", value: { status: "notAvailable" } });
    await act(async () => app.button("Dismiss")?.click());
    expect(app.button("Dismiss")?.disabled).toBe(false);
    expect(app.text()).toContain("Dismissal is unavailable right now. You can try again.");
    expect(fixture.dismiss).toHaveBeenCalledTimes(3);
    expect(app.text()).not.toContain("Dismissed by you");
    fixture.dismiss.mockResolvedValueOnce({ _tag: "Success", value: { status: "dismissed" } });
    await act(async () => app.button("Dismiss")?.click());
    expect(fixture.dismiss).toHaveBeenCalledTimes(4);
    expect(fixture.dismiss).toHaveBeenLastCalledWith({
      environmentId: home.environmentId,
      input: { threadId: home.threadId, itemId: items[0].id, round: 3 },
    });
    expect(app.text()).toContain("Dismissal accepted. Waiting for the list to update.");
    expect(app.button("Dismiss")?.disabled).toBe(true);
    expect(app.text()).toContain("On your list");
    expect(app.text()).not.toContain("Dismissed by you");
    expect(app.text()).toContain("3 more not shown");
    section(home, [{ ...items[0], state: "closed", closedBy: "julio" }, ...items.slice(1)], 3);
    app.render(home);
    expect(app.button("Dismiss")).toBeUndefined();
    expect(app.text()).toContain("Dismissed by you");
    expect(app.text()).toContain("3 more not shown");
  } finally {
    app.close();
  }
});
