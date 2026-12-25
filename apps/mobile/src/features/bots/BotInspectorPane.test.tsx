import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { NukoOpenWorkItem } from "@t3tools/contracts/nuko/openWork";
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

vi.mock("@effect/atom-react", async (orig) => {
  const m = await orig<typeof import("@effect/atom-react")>();
  return {
    ...m,
    useAtomValue: (id: unknown) =>
      typeof id === "object" && id !== null && "value" in id
        ? id.value
        : typeof id === "symbol" || (id === home.environmentId && fixture.permitDismiss),
  };
});
vi.mock("gt-react-native", async (orig) => {
  const gt = await orig<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mSource };
});
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  RefreshControl: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  View: (p: {
    children?: ReactNode;
    className?: string;
    accessible?: boolean;
    accessibilityLabel?: string;
    accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string;
  }) => (
    <div
      className={p.className}
      data-accessible={p.accessible ? "true" : undefined}
      aria-label={p.accessibilityLabel}
      aria-hidden={p.accessibilityElementsHidden ? "true" : undefined}
      data-important-for-accessibility={p.importantForAccessibility}
    >
      {p.children}
    </div>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (p: { children?: ReactNode; className?: string }) => (
    <span className={p.className}>{p.children}</span>
  ),
  AppTextInput: () => <input />,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (p: { name: string }) => <i data-symbol={p.name} />,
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
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (p: { children?: ReactNode; footer?: ReactNode }) => (
    <section>
      {p.children}
      {p.footer}
    </section>
  ),
}));
vi.mock("../../components/ui/Chip", () => ({
  Chip: (p: { label: string }) => <span>{p.label}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (p: { label: string; onPress: () => void }) => (
    <button onClick={p.onPress}>{p.label}</button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: (p: { label: string }) => <div>{p.label}</div>,
}));
vi.mock("../../lib/time", () => ({ relativeTime: () => "just now" }));
vi.mock("../threads/McpSignInSheet", () => ({ McpSignInSheet: () => null }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { kind?: string } | null) => ({
    data:
      query?.kind === "inspect"
        ? {
            driver: "codex",
            offered: [],
            choices: { skills: [], mcpServers: [] },
            checks: [
              {
                kind: "skill",
                name: "Deploy",
                from: { kind: "machine" },
                status: "ready",
                detail: "Present",
                arrives: "session",
              },
              {
                kind: "mcpServer",
                name: "GitHub",
                from: { kind: "machine" },
                status: "missing",
                detail: "Not configured",
              },
            ],
          }
        : query?.kind === "machines"
          ? { machines: [] }
          : null,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    quietThreadShellsAtom: {
      value: [
        {
          id: "bot",
          environmentId: "home",
          lineage: { parentThreadId: null },
          botConfig: {
            enabled: true,
            tools: {
              skills: [{ name: "Deploy", from: { kind: "machine" } }],
              mcpServers: [{ name: "GitHub", from: { kind: "machine" } }],
            },
          },
          modelSelection: { instanceId: "codex", model: "gpt" },
          activeProviderThreadId: null,
          connectionPhase: "connected",
          archivedAt: null,
        },
      ],
    },
  },
  threadEnvironment: {
    mcpSignInStart: { permissionAtom: () => ({}) },
    setNukoBotChain: {},
  },
}));
vi.mock("../nuko/standby/standbyState", () => ({
  standbyEnvironment: { status: () => ({ kind: "standby" }) },
}));
vi.mock("../nuko/botFailure", () => ({
  alertNukoBotFailure: vi.fn(),
  nukoBotFailureOf: () => ({ description: "failed" }),
}));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => Date.parse("2026-12-05T12:20:00Z") }));
vi.mock("../../state/entities", () => ({
  readThreadShell: (ref: ScopedThreadRef) => fixture.shells.get(key(ref)) ?? null,
  useProjects: () => [],
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: (id: EnvironmentId) => id === home.environmentId && fixture.permitDismiss,
  useEnvironmentScope: () => true,
}));
vi.mock("../nuko/botChat/botChatState", () => ({
  botChatEnvironment: {
    dismissListedOpenWork: { permissionAtom: (id: EnvironmentId | null) => id },
    inspectTools: () => ({ kind: "inspect" }),
    toolMachines: () => ({ kind: "machines" }),
    inspectToolsOn: () => ({ kind: "inspect" }),
    addToolSecret: { permissionAtom: () => ({}) },
    tryToolAgain: { permissionAtom: () => ({}) },
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.dismiss }));

import { RegistryContext } from "@effect/atom-react";
import { NukoBotOpenWorkSection } from "../nuko/NukoBotOpenWorkSection";
import { NukoBotToolsSection } from "../nuko/NukoBotToolsSection";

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

it("hides the decorative tools row symbol and reads each row by name, status and reason", () => {
  const container = document.createElement("div");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <RegistryContext.Provider value={{ refresh: () => {} } as never}>
          <NukoBotToolsSection threadRef={home} canWrite={false} />
        </RegistryContext.Provider>,
      ),
    );
    const readyRow = container.querySelector<HTMLElement>('[aria-label^="Deploy,"]');
    expect(readyRow?.getAttribute("data-accessible")).toBe("true");
    expect(readyRow?.getAttribute("aria-label")).toBe(
      "Deploy, Ready, Skill, This machine, Added by Nuko",
    );
    const missingRow = container.querySelector<HTMLElement>('[aria-label^="GitHub,"]');
    expect(missingRow?.getAttribute("aria-label")).toBe(
      "GitHub, Missing, MCP server, This machine, Not configured",
    );
    const readyIcon = container.querySelector('[data-symbol="checkmark.circle.fill"]');
    expect(readyIcon).not.toBeNull();
    const iconHolder = readyIcon!.closest<HTMLElement>('[aria-hidden="true"]');
    expect(iconHolder?.getAttribute("data-important-for-accessibility")).toBe(
      "no-hide-descendants",
    );
    expect(container.textContent).toContain("Skill · Ready · This machine · Added by Nuko");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
