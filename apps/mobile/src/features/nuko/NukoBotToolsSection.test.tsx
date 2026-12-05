import type { NukoBotToolCheck, ScopedThreadRef } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  shells: {},
  inspection: {},
  mutate: vi.fn(),
  refresh: vi.fn(),
}));
const from = { kind: "machine" } as const;
const checks: ReadonlyArray<NukoBotToolCheck> = [
  { name: "calendar", kind: "mcpServer", from, status: "ready", detail: "" },
  {
    name: "tickets",
    kind: "mcpServer",
    from,
    status: "missing",
    state: "needsSignIn",
    detail: "The server needs a fresh sign-in.",
  },
  {
    name: "inventory",
    kind: "mcpServer",
    from,
    status: "missing",
    detail: "No saved configuration.",
  },
];
const threadRef = { environmentId: "home", threadId: "bot" } as ScopedThreadRef;
const shell = {
  id: threadRef.threadId,
  environmentId: threadRef.environmentId,
  lineage: { parentThreadId: null },
  modelSelection: { instanceId: "test", model: "test" },
  activeProviderThreadId: null,
  botConfig: {
    tools: { mcpServers: [...checks.map(({ name }) => ({ name, from })), { name: "notes", from }] },
  },
};
const noQuery = { data: null, error: null, refresh: fixture.refresh };

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => (atom === fixture.shells ? [shell] : false),
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT };
});
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ fontScale: 1 }),
  View: (props: { children?: ReactNode; className?: string }) => (
    <div className={props.className}>{props.children}</div>
  ),
  Text: (props: { children?: ReactNode; className?: string }) => (
    <span className={props.className}>{props.children}</span>
  ),
  TextInput: () => null,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string; tintColorClassName: string }) => (
    <span data-symbol={props.name} data-tint={props.tintColorClassName} />
  ),
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Chip", () => ({ Chip: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ confirm: vi.fn(), alert: vi.fn() }));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (props: { children?: ReactNode }) => <section>{props.children}</section>,
}));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: unknown) =>
    query === fixture.inspection
      ? { ...noQuery, data: { checks, choices: { skills: [], mcpServers: [] } } }
      : noQuery,
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => false }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { quietThreadShellsAtom: fixture.shells },
  threadEnvironment: { mcpSignInStart: { permissionAtom: () => null }, setNukoBotChain: {} },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.mutate }));
vi.mock("../threads/McpSignInSheet", () => ({ McpSignInSheet: () => null }));
vi.mock("./botChat/botChatState", () => ({
  botChatEnvironment: {
    inspectTools: () => fixture.inspection,
    toolMachines: () => null,
    addToolSecret: { permissionAtom: () => null },
    tryToolAgain: { permissionAtom: () => null },
  },
}));
vi.mock("./standby/standbyState", () => ({ standbyEnvironment: { status: () => null } }));

import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { NukoBotToolsSection } from "./NukoBotToolsSection";

it.each([
  ["calendar", "MCP server · Ready · This machine", "checkmark.circle.fill", "accent-icon"],
  [
    "tickets",
    "MCP server · Needs sign-in · This machine · The server needs a fresh sign-in.",
    "exclamationmark.triangle",
    "accent-danger-foreground",
  ],
  [
    "inventory",
    "MCP server · Missing · This machine · No saved configuration.",
    "exclamationmark.triangle",
    "accent-danger-foreground",
  ],
  ["notes", "MCP server · This machine", "wrench.and.screwdriver", "accent-icon"],
])("renders the %s tool with its status text and icon tint", (name, description, icon, tint) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<NukoBotToolsSection threadRef={threadRef} canWrite={false} />));
    const row = [...container.querySelectorAll(".bg-grouped-card")].find((entry) =>
      [...entry.querySelectorAll("span")].some((span) => span.textContent === name),
    );
    const [titleText, descriptionText] = row?.querySelectorAll("span:not([data-symbol])") ?? [];
    const renderedIcon = row?.querySelector("[data-symbol]");
    expect(titleText?.textContent).toBe(name);
    expect(titleText?.classList.contains("text-foreground")).toBe(true);
    expect(titleText?.classList.contains("text-danger-foreground")).toBe(false);
    expect(descriptionText?.textContent).toBe(description);
    expect(descriptionText?.classList.contains("text-foreground-muted")).toBe(true);
    expect(renderedIcon?.getAttribute("data-symbol")).toBe(icon);
    expect(fixture.mutate).not.toHaveBeenCalled();
    expect(renderedIcon?.getAttribute("data-tint")).toBe(tint);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the title and icon danger tone on ordinary destructive rows", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<ListRowLayout icon="trash" label="Remove" tone="danger" />));
    expect(container.querySelector("span:not([data-symbol])")?.classList).toContain(
      "text-danger-foreground",
    );
    expect(container.querySelector("[data-symbol]")?.getAttribute("data-tint")).toBe(
      "accent-danger-foreground",
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
