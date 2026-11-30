// @effect-diagnostics nodeBuiltinImport:off - Real files and display sockets in a temporary folder.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as Mcp from "../mcp/McpInvocationContext.ts";
import { NukoLoginPathCache } from "./loginPath.ts";
import {
  NukoDesktopProbe,
  type NukoLoginSession,
  nukoEnvironmentBotTools,
  parseLoginSessions,
} from "./machineTools.ts";

const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-hands-")));
const file = (relative: string, content: string, mode = 0o644) => {
  const path = NodePath.join(root, relative);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode });
  return path;
};

const agentBrowser = file("login-bin/agent-browser", "#!/bin/sh\n", 0o755);
const gh = file("login-bin/gh", "#!/bin/sh\n", 0o755);
file("login-bin/codex", "not runnable");
const skill = file("home/.claude/skills/agent-browser/SKILL.md", "# agent-browser");
for (const folder of ["runtime", "x11", "x11-xvfb", "x11-seat"]) {
  NodeFS.mkdirSync(NodePath.join(root, folder));
}

// Display sockets this user owns: Xvfb's :99 alone, or a seat's :0 beside it.
const sockets: Array<NodeNet.Server> = [];
const listen = (path: string) =>
  new Promise<void>((resolve) => {
    const server = NodeNet.createServer();
    sockets.push(server);
    server.listen(path, resolve);
  });
beforeAll(async () => {
  await listen(NodePath.join(root, "x11-xvfb", "X99"));
  await listen(NodePath.join(root, "x11-seat", "X0"));
  await listen(NodePath.join(root, "x11-seat", "X99"));
});
afterAll(async () => {
  await Promise.all(sockets.map((server) => new Promise((resolve) => server.close(resolve))));
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const home = EnvironmentId.make("home");
const threadScope = (bot: boolean): Mcp.McpInvocationScope => ({
  environmentId: home,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "hands",
  client: undefined,
  thread: {
    threadId: ThreadId.make("bot-1"),
    providerSessionId: "provider",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    bot,
  },
});
const linkedScope = (access: "full-access" | "read-only"): Mcp.McpInvocationScope => ({
  environmentId: EnvironmentId.make("mac"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "link",
  thread: undefined,
  client: {
    sessionId: "link",
    label: "Home",
    linked: true,
    peerEnvironmentId: home,
    access,
    senderThread: {
      environmentId: home,
      threadId: ThreadId.make("bot-1"),
      title: "Bot",
      nukoBotTurnNote: "Bot call",
    },
  },
});

const seat: NukoLoginSession = {
  type: "x11",
  active: true,
  seat: "seat0",
  remote: false,
  display: ":0",
};

const probe = (
  scope: Mcp.McpInvocationScope,
  desktop: { x11: string; sessions?: ReadonlyArray<NukoLoginSession> } = { x11: "x11" },
) =>
  nukoEnvironmentBotTools.pipe(
    Effect.provideService(Mcp.McpInvocationContext, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.HomeDirectory, NodePath.join(root, "home")),
    // The login shell's PATH, as read: only it has the tools.
    Effect.provideService(NukoLoginPathCache, {
      value: { at: 0, path: `${NodePath.join(root, "login-bin")}:/nonexistent` },
    }),
    Effect.provideService(NukoDesktopProbe, {
      console: NodePath.join(root, "console"),
      runtimeDirectory: NodePath.join(root, "runtime"),
      x11Directory: NodePath.join(root, desktop.x11),
      sessions: () => Promise.resolve(desktop.sessions ?? []),
    }),
  );

it.effect("lists the tools on the login PATH with their instructions, and no desktop", () =>
  Effect.gen(function* () {
    expect(yield* probe(threadScope(true))).toEqual({
      botTools: {
        os: "linux",
        desktopSession: false,
        tools: [
          { name: "agent-browser", path: agentBrowser, instructions: skill },
          { name: "gh", path: gh },
        ],
      },
    });
  }),
);

it.effect("reports an Xvfb display as unseen, not as a person's desktop", () =>
  Effect.gen(function* () {
    const remote = { ...seat, remote: true };
    const tty = { ...seat, type: "tty", display: "" };
    const { botTools } = yield* probe(threadScope(true), {
      x11: "x11-xvfb",
      sessions: [remote, tty, { ...seat, active: false }, { ...seat, seat: "" }],
    });
    expect(botTools).toMatchObject({ desktopSession: false, unseenDisplays: [":99"] });
  }),
);

it.effect(
  "reports an active local graphical seat as the desktop, and other displays as unseen",
  () =>
    Effect.gen(function* () {
      const { botTools } = yield* probe(threadScope(true), { x11: "x11-seat", sessions: [seat] });
      expect(botTools).toMatchObject({ desktopSession: true, unseenDisplays: [":99"] });
    }),
);

it.effect("gives a Bot's forwarded call the list, and nobody else", () =>
  Effect.gen(function* () {
    expect(yield* probe(linkedScope("full-access"))).toHaveProperty("botTools");
    expect(yield* probe(linkedScope("read-only"))).toEqual({});
    expect(yield* probe(threadScope(false))).toEqual({});
  }),
);

it.effect("lists tools from the same PATH snapshot a command gets, until both expire", () =>
  Effect.gen(function* () {
    const snapshot: { at: number; path: string; tools?: never } = {
      at: 0,
      path: NodePath.join(root, "login-bin"),
    };
    const cache = { value: snapshot };
    const listed = yield* nukoEnvironmentBotTools.pipe(
      Effect.provideService(Mcp.McpInvocationContext, threadScope(true)),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.HomeDirectory, NodePath.join(root, "home")),
      Effect.provideService(NukoLoginPathCache, cache),
      Effect.provideService(NukoDesktopProbe, {
        console: NodePath.join(root, "console"),
        runtimeDirectory: NodePath.join(root, "runtime"),
        x11Directory: NodePath.join(root, "x11"),
        sessions: () => Promise.resolve([]),
      }),
    );
    expect(cache.value).toBe(snapshot);
    expect(cache.value.tools).toBe(listed.botTools);
  }),
);

it("reads loginctl's session blocks", () => {
  const shown =
    "Id=3\nSeat=\nDisplay=\nRemote=yes\nType=tty\nActive=yes\n\nId=2\nSeat=seat0\nDisplay=:0\nRemote=no\nType=x11\nActive=yes\n";
  expect(parseLoginSessions(shown)).toEqual([
    { type: "tty", active: true, seat: "", remote: true, display: "" },
    seat,
  ]);
});
