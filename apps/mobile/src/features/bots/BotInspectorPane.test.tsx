import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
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
  shells: new Map<string, EnvironmentThreadShell>(),
  dismiss: vi.fn(),
  permitDismiss: false,
}));
const key = (ref: ScopedThreadRef) => JSON.stringify([ref.environmentId, ref.threadId]);
const home = { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("bot") };
const other = { ...home, environmentId: EnvironmentId.make("other") };
const listedItem = (dismissRound?: number): NukoOpenWorkItem => ({
  id: "first",
  threadId: ThreadId.make("same-worker"),
  startedAt: "2026-12-05T11:00:00.000Z",
  changedAt: "2026-12-05T12:10:00.000Z",
  title: "Linked QA",
  state: "ended",
  outcome: "unreadable",
  unreported: true,
  ...(dismissRound !== undefined ? { dismissRound } : {}),
});
const makeShell = (
  ref: ScopedThreadRef,
  openWork?: ReadonlyArray<NukoOpenWorkItem>,
  opts: {
    standbyOf?: { homeEnvironmentId: EnvironmentId; botThreadId: ThreadId };
    availability?: "connected" | "offline" | "archived" | "muted";
  } = {},
) => {
  const shell = {
    id: ref.threadId,
    environmentId: ref.environmentId,
    lineage: { parentThreadId: null },
    archivedAt: opts.availability === "archived" ? "2026-12-05T12:10:00.000Z" : null,
    connectionPhase: opts.availability === "offline" ? "offline" : "connected",
    botConfig: {
      enabled: true,
      openWork,
      standbyOf: opts.standbyOf,
      notifications: { message: opts.availability === "muted" ? "off" : undefined },
    },
  } as unknown as EnvironmentThreadShell;
  fixture.shells.set(key(ref), shell);
  return shell;
};

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (id: EnvironmentId | null) => id === home.environmentId && fixture.permitDismiss,
}));
vi.mock("gt-react-native", async (orig) => {
  const gt = await orig<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (p: { children?: ReactNode }) => <span>{p.children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (p: {
    accessibilityLabel: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
    label: string;
  }) => (
    <button
      aria-label={p.accessibilityLabel}
      disabled={p.disabled || p.loading}
      onClick={p.onPress}
    >
      {p.label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: (p: {
    label: string;
    description?: string;
    meta?: ReactNode;
    accessory?: ReactNode;
  }) => (
    <div>
      <span>{p.label}</span>
      <span>{p.description}</span>
      {p.meta}
      {p.accessory}
    </div>
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (p: { children?: ReactNode }) => <section>{p.children}</section>,
}));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => Date.parse("2026-12-05T12:20:00Z") }));
vi.mock("../../state/entities", () => ({
  readThreadShell: (ref: ScopedThreadRef) => fixture.shells.get(key(ref)) ?? null,
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (id: EnvironmentId) => id === home.environmentId && fixture.permitDismiss,
}));
vi.mock("../nuko/botChat/botChatState", () => ({
  botChatEnvironment: {
    dismissListedOpenWork: { permissionAtom: (id: EnvironmentId | null) => id },
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.dismiss }));

import { NukoBotOpenWorkSection } from "../nuko/NukoBotOpenWorkSection";

it("scopes dismissal to authorized live home Bots and enforces versioned rounds", async () => {
  fixture.shells.clear();
  fixture.dismiss.mockReset();
  fixture.permitDismiss = true;
  const container = document.createElement("div");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container);
  const render = (ref: ScopedThreadRef, bot: EnvironmentThreadShell, items: NukoOpenWorkItem[]) =>
    act(() =>
      root.render(<NukoBotOpenWorkSection bot={bot} target={ref} items={items} hidden={0} />),
    );
  const dismissBtn = () =>
    [...container.querySelectorAll("button")].find((b) =>
      b.getAttribute("aria-label")?.startsWith("Dismiss"),
    );

  try {
    render(home, makeShell(home, [listedItem()]), [listedItem()]);
    expect(dismissBtn()).toBeUndefined();
    render(
      home,
      makeShell(home, [listedItem(1)], {
        standbyOf: { homeEnvironmentId: other.environmentId, botThreadId: other.threadId },
      }),
      [listedItem(1)],
    );
    expect(dismissBtn()).toBeUndefined();
    for (const availability of ["offline", "archived", "muted"] as const) {
      render(home, makeShell(home, [listedItem(1)], { availability }), [listedItem(1)]);
      expect(dismissBtn()).toBeUndefined();
    }
    render(other, makeShell(other, [listedItem(1)]), [listedItem(1)]);
    expect(dismissBtn()).toBeUndefined();

    // Stale authorization or stale round is rejected before sending RPC.
    render(home, makeShell(home, [listedItem(1)]), [listedItem(1)]);
    const stale = dismissBtn()!;
    fixture.permitDismiss = false;
    act(() => stale.click());
    fixture.permitDismiss = true;
    makeShell(home, [listedItem(2)]);
    act(() => stale.click());
    expect(fixture.dismiss).not.toHaveBeenCalled();

    render(home, fixture.shells.get(key(home))!, [listedItem(2)]);
    fixture.dismiss.mockResolvedValueOnce({ _tag: "Failure" });
    await act(async () => dismissBtn()!.click());
    expect(fixture.dismiss).toHaveBeenCalledExactlyOnceWith({
      environmentId: home.environmentId,
      input: { threadId: home.threadId, itemId: "first", round: 2 },
    });
    expect(dismissBtn()?.disabled).toBe(false);

    fixture.dismiss.mockResolvedValueOnce({ _tag: "Success", value: { status: "dismissed" } });
    await act(async () => dismissBtn()!.click());
    expect(dismissBtn()?.disabled).toBe(true);
    expect(container.textContent).not.toContain("Dismissed by you");

    const closed: NukoOpenWorkItem[] = [{ ...listedItem(2), state: "closed", closedBy: "owner" }];
    render(home, makeShell(home, closed), closed);
    expect(dismissBtn()).toBeUndefined();
    expect(container.textContent).toContain("Dismissed by you");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("says how an unreported run ended, as web does", () => {
  fixture.shells.clear();
  fixture.permitDismiss = false;
  const container = document.createElement("div");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container);
  const ended = (outcome?: NukoOpenWorkItem["outcome"]): NukoOpenWorkItem => {
    const { outcome: _unreadable, ...item } = listedItem();
    return { ...item, ...(outcome === undefined ? {} : { outcome }), id: outcome ?? "none" };
  };
  try {
    const items = [
      ended("completed"),
      ended("failed"),
      ended("interrupted"),
      ended("cancelled"),
      ended("unreadable"),
      ended(),
    ];
    act(() =>
      root.render(
        <NukoBotOpenWorkSection
          bot={makeShell(home, items)}
          target={home}
          items={items}
          hidden={0}
        />,
      ),
    );
    for (const label of [
      "Run completed, not reported",
      "Run failed, not reported",
      "Run interrupted, not reported",
      "Run cancelled, not reported",
      "Can't be read, not reported",
      "Ended, not reported",
    ]) {
      expect(container.textContent).toContain(label);
    }
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
