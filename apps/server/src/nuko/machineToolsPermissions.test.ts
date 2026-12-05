// @effect-diagnostics nodeBuiltinImport:off - Disposable inventory files; no native tool or socket.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Mcp from "../mcp/McpInvocationContext.ts";
import { NukoLoginPathCache } from "./loginPath.ts";
import { NukoBotTools, NukoDesktopProbe, nukoEnvironmentBotTools } from "./machineTools.ts";

const decodeMachineTools = Schema.decodeUnknownSync(NukoBotTools);

const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-tools-")));
const file = (name: string, content: string, mode = 0o644) => {
  const path = NodePath.join(root, name);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode });
  return path;
};
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));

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

const syntheticConsole = file("permission-fixture/console", "");
const helperInvoked = NodePath.join(root, "permission-fixture", "helper-invoked");
const fixtureExecutable = `#!/bin/sh\nprintf fixture > ${JSON.stringify(helperInvoked)}\n`;
const helpers = [
  { name: "cua-driver", path: file("permission-bin/cua-driver", fixtureExecutable, 0o755) },
  { name: "peekaboo", path: file("permission-bin/peekaboo", fixtureExecutable, 0o755) },
] as const;
const permissionBin = NodePath.join(root, "permission-bin");
const gh = file("ordinary-bin/gh", fixtureExecutable, 0o755);

const permissionProbe = (
  scope: Mcp.McpInvocationScope,
  platform: NodeJS.Platform,
  cache = { value: { at: 0, path: permissionBin } },
) =>
  nukoEnvironmentBotTools.pipe(
    Effect.provideService(Mcp.McpInvocationContext, scope),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.HomeDirectory, NodePath.join(root, "home")),
    Effect.provideService(NukoLoginPathCache, cache),
    Effect.provideService(NukoDesktopProbe, {
      console: syntheticConsole,
      runtimeDirectory: NodePath.join(root, "runtime"),
      x11Directory: NodePath.join(root, "x11"),
      sessions: () => {
        if (platform === "darwin") throw new Error("Darwin must not query login sessions");
        return Promise.resolve([]);
      },
    }),
  );

it.effect(
  "explicitly leaves both discovered macOS helper permissions unchecked even with a console",
  () =>
    Effect.gen(function* () {
      const cache = { value: { at: 0, path: permissionBin } };
      const read = permissionProbe(linkedScope("full-access"), "darwin", cache);
      const first = (yield* read).botTools;
      const next = (yield* read).botTools;
      expect(next).toBe(first);
      const metadata = decodeMachineTools(first);
      expect(metadata).toEqual({
        os: "darwin",
        desktopSession: NodeFS.statSync(syntheticConsole).uid === process.getuid?.(),
        tools: helpers.map((helper) => ({ ...helper, macOSPermissions: "not_checked" })),
      });
      expect(NodeFS.existsSync(helperInvoked)).toBe(false);
    }),
);

it.effect("keeps permissions absent for unrelated/absent tools and from other callers", () =>
  Effect.gen(function* () {
    const linux = (yield* permissionProbe(threadScope(true), "linux")).botTools;
    expect(linux?.tools).toEqual(helpers);
    const otherTools = yield* permissionProbe(threadScope(true), "darwin", {
      value: { at: 0, path: NodePath.join(root, "ordinary-bin") },
    });
    expect(otherTools.botTools?.tools).toEqual([{ name: "gh", path: gh }]);
    expect(yield* permissionProbe(threadScope(false), "darwin")).toEqual({});
    expect(yield* permissionProbe(linkedScope("read-only"), "darwin")).toEqual({});
    expect(NodeFS.existsSync(helperInvoked)).toBe(false);
  }),
);
