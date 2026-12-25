// oxlint-disable effecttsgo/node-builtin-import -- Real config files in a temporary home folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, expect, it } from "@effect/vitest";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

import { nukoMachineMcpServers } from "./discovery.ts";

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-mcp-home-"));
const project = NodePath.join(home, "code", "shop");
const otherShop = NodePath.join(home, "clients", "shop");
const write = (relative: string, value: unknown) => {
  const path = NodePath.join(home, relative);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
};
NodeFS.mkdirSync(project, { recursive: true });
NodeFS.mkdirSync(otherShop, { recursive: true });

write(".claude.json", {
  mcpServers: {
    "cua-driver": { command: "/usr/local/bin/cua-driver", args: ["mcp"] },
    "t3-mac": { type: "http", url: "https://mac.example/mcp" },
    linear: { type: "http", url: "https://mcp.linear.app/mcp" },
    tokened: {
      type: "http",
      url: "https://api.example/mcp",
      headers: { Authorization: "Bearer ${API_TOKEN}" },
    },
  },
  projects: {
    [project]: { mcpServers: { linear: { command: "linear-local" }, db: { command: "db-mcp" } } },
    [otherShop]: { mcpServers: { linear: { command: "linear-other" } } },
    [NodePath.join(home, "gone")]: { mcpServers: { stale: { command: "x" } } },
  },
});
const cdxOld = ".claude/plugins/cache/tools/cdx/0.8.9";
const cdxNew = ".claude/plugins/cache/tools/cdx/0.8.13";
for (const copy of [cdxOld, cdxNew])
  write(`${copy}/.claude-plugin/plugin.json`, {
    name: "cdx",
    mcpServers: {
      "computer-use": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/codex-cu-mcp.mjs"] },
    },
  });
write(`${cdxNew}/.mcp.json`, { "desktop-cua": { command: "node", args: ["cua.mjs"] } });
write(".claude/plugins/cache/vendor/vercel/1.0.0/.mcp.json", {
  mcpServers: { vercel: { type: "http", url: "https://mcp.vercel.com" } },
});
write(".claude/plugins/cache/vendor/off/1.0.0/.mcp.json", { off: { command: "off-mcp" } });
write(".claude/plugins/installed_plugins.json", {
  version: 2,
  plugins: {
    "cdx@tools": [
      { installPath: NodePath.join(home, cdxOld), version: "0.8.9" },
      { installPath: NodePath.join(home, cdxNew), version: "0.8.13" },
    ],
    "vercel@vendor": [
      {
        installPath: NodePath.join(home, ".claude/plugins/cache/vendor/vercel/1.0.0"),
        version: "1.0.0",
      },
    ],
    "off@vendor": [
      {
        installPath: NodePath.join(home, ".claude/plugins/cache/vendor/off/1.0.0"),
        version: "1.0.0",
      },
    ],
  },
});
write(".claude/settings.json", { enabledPlugins: { "off@vendor": false } });
write(
  ".codex/config.toml",
  `[mcp_servers.iphone-use]\ncommand = "iphone-use"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver]\ncommand = "/opt/other/cua-driver"\n`,
);
write(".config/Claude/claude_desktop_config.json", {
  mcpServers: { notes: { type: "sse", url: "https://notes.example/sse" } },
});

afterAll(() => NodeFS.rmSync(home, { recursive: true, force: true }));

it.effect(
  "finds every configured MCP server on the machine, each name once, without Nuko's own",
  () =>
    Effect.gen(function* () {
      const settings = {
        mcpServers: {
          sentry: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.sentry.dev/mcp", headers: [] },
          },
          paused: {
            enabled: false,
            transport: { type: "stdio", command: "paused", args: [], env: [] },
          },
        },
      } as unknown as ServerSettings;
      const servers = yield* nukoMachineMcpServers({
        home,
        platform: "linux",
        environment: { HOME: home },
        settings,
      });
      const byName = Object.fromEntries(servers.map((server) => [server.name, server]));
      expect(Object.keys(byName).toSorted()).toEqual(
        [
          "cua-driver",
          "cua-driver@codex",
          "db",
          "iphone-use",
          "linear",
          "linear@shop",
          "linear@shop-2",
          "notes",
          "plugin:cdx:computer-use",
          "plugin:cdx:desktop-cua",
          "plugin:vercel:vercel",
          "sentry",
          "tokened",
        ].toSorted(),
      );
      expect(byName.sentry!.source).toBe("Nuko settings");
      expect(byName.db).toMatchObject({ source: `Claude Code project ${project}`, cwd: project });
      expect(byName["plugin:cdx:computer-use"]!.transport).toEqual({
        type: "stdio",
        command: "node",
        args: [NodePath.join(home, cdxNew, "scripts/codex-cu-mcp.mjs")],
        env: [],
      });
      expect(byName.notes).toMatchObject({ source: "Claude desktop", sse: true });
      expect(byName.tokened!.transport).toBeUndefined();
      expect(byName.tokened!.unsupported).toContain("API_TOKEN");
    }).pipe(Effect.provide(NodeServices.layer)),
);
