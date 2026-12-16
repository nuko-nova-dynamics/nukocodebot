// oxlint-disable effecttsgo/node-builtin-import -- Real files and display sockets in a temporary folder.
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
      nukoBotTurn: { bot: "Bot" },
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
  desktop: {
    x11: string;
    sessions?: ReadonlyArray<NukoLoginSession>;
    platform?: NodeJS.Platform;
    binDir?: string;
    pathExt?: string;
  } = { x11: "x11" },
) =>
  nukoEnvironmentBotTools.pipe(
    Effect.provideService(Mcp.McpInvocationContext, scope),
    Effect.provideService(HostProcess.Platform, desktop.platform ?? "linux"),
    Effect.provideService(
      HostProcess.Environment,
      desktop.pathExt === undefined ? {} : { PATHEXT: desktop.pathExt },
    ),
    Effect.provideService(HostProcess.HomeDirectory, NodePath.join(root, "home")),
    // The login shell's PATH, as read: only it has the tools.
    Effect.provideService(NukoLoginPathCache, {
      value: {
        at: 0,
        path: `${NodePath.join(root, desktop.binDir ?? "login-bin")}${desktop.platform === "win32" ? ";" : ":"}/nonexistent`,
      },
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

it.effect(
  "reports an active local graphical seat as the desktop, and Xvfb or secondary displays as unseen",
  () =>
    Effect.gen(function* () {
      const remote = { ...seat, remote: true };
      const tty = { ...seat, type: "tty", display: "" };
      const xvfb = yield* probe(threadScope(true), {
        x11: "x11-xvfb",
        sessions: [remote, tty, { ...seat, active: false }, { ...seat, seat: "" }],
      });
      expect(xvfb.botTools).toMatchObject({ desktopSession: false, unseenDisplays: [":99"] });
      const active = yield* probe(threadScope(true), { x11: "x11-seat", sessions: [seat] });
      expect(active.botTools).toMatchObject({ desktopSession: true, unseenDisplays: [":99"] });
    }),
);

it.effect("gives a Bot's forwarded call the list, and nobody else", () =>
  Effect.gen(function* () {
    expect(yield* probe(linkedScope("full-access"))).toHaveProperty("botTools");
    expect(yield* probe(linkedScope("read-only"))).toEqual({});
    expect(yield* probe(threadScope(false))).toEqual({});
  }),
);

it.effect("leaves discovered macOS helper permissions unchecked without running the helper", () =>
  Effect.gen(function* () {
    const marker = NodePath.join(root, "helper-invoked");
    const script = `#!/bin/sh\nprintf hit > ${JSON.stringify(marker)}\n`;
    const peekaboo = file("mac-bin/peekaboo", script, 0o755);
    const darwin = yield* probe(linkedScope("full-access"), {
      x11: "x11",
      platform: "darwin",
      binDir: "mac-bin",
    });
    expect(darwin.botTools?.tools).toEqual([
      { name: "peekaboo", path: peekaboo, macOSPermissions: "not_checked" },
    ]);
    const linux = yield* probe(threadScope(true), { x11: "x11", binDir: "mac-bin" });
    expect(linux.botTools?.tools).toEqual([{ name: "peekaboo", path: peekaboo }]);
    expect(NodeFS.existsSync(marker)).toBe(false);
    expect(parseLoginSessions("Id=1\nType=wayland\nActive=yes\n")).toHaveLength(1);
  }),
);

it.effect("lists Windows tools by their PATHEXT names on a ;-separated PATH", () =>
  Effect.gen(function* () {
    const gh = file("win-bin/gh.exe", "", 0o755);
    const browser = file("win-bin/agent-browser.cmd", "", 0o755);
    file("win-bin/codex", "", 0o755);
    const windows = yield* probe(linkedScope("full-access"), {
      x11: "x11",
      platform: "win32",
      binDir: "win-bin",
      pathExt: ".EXE;.CMD",
    });
    expect(windows.botTools?.os).toBe("win32");
    expect(windows.botTools?.tools).toEqual([
      { name: "agent-browser", path: browser, instructions: skill },
      { name: "gh", path: gh },
    ]);
  }),
);
