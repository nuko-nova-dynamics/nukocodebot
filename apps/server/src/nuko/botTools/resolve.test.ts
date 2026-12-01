import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, type NukoBotTools, ProjectId } from "@t3tools/contracts";

import {
  nukoCodexEnabledServers,
  nukoMcpJsonTransport,
  nukoRelocateStdio,
  nukoSkillHeader,
} from "./inventory.ts";
import {
  nukoBotToolChoices,
  nukoMergeBotSessionTools,
  nukoProjectKey,
  type NukoProjectInventory,
  nukoResolveBotTools,
  type NukoToolInventory,
} from "./resolve.ts";

const here = EnvironmentId.make("env-here");
const app = { environmentId: here, projectId: ProjectId.make("app") };
const remote = { environmentId: EnvironmentId.make("env-other"), projectId: ProjectId.make("x") };
const fromApp = { kind: "project", project: app } as const;

const appInventory: NukoProjectInventory = {
  title: "acme/app",
  root: "/work/app",
  skills: [
    { name: "deploy", folder: "deploy", path: "/work/app/.claude/skills/deploy" },
    { name: "seed-db", folder: "seed", path: "/work/app/.agents/skills/seed" },
  ],
  servers: new Map([
    [
      "linear",
      {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: [{ name: "Authorization", value: "Bearer ${LINEAR_TOKEN}", sensitive: false }],
      },
    ],
    ["old", { unsupported: "It uses the old SSE transport." }],
  ]),
};

const inventory = (overrides: Partial<NukoToolInventory> = {}): NukoToolInventory => ({
  environmentId: here,
  driver: "claudeAgent",
  homeProjectId: undefined,
  machineSkills: [{ name: "land" }],
  machineServers: ["firecrawl"],
  nukoServers: {
    github: { enabled: false, transport: { type: "stdio", command: "gh-mcp", args: [], env: [] } },
  },
  projects: new Map([[nukoProjectKey(app), appInventory]]),
  secrets: new Map([["LINEAR_TOKEN", { value: "lin-secret-value" }]]),
  environment: () => undefined,
  ...overrides,
});

const everything: NukoBotTools = {
  skills: [
    { name: "land", from: { kind: "machine" } },
    { name: "deploy", from: fromApp },
  ],
  mcpServers: [
    { name: "firecrawl", from: { kind: "machine" } },
    { name: "github", from: { kind: "nuko" } },
    { name: "linear", from: fromApp },
  ],
  secrets: ["LINEAR_TOKEN"],
};

describe("nukoResolveBotTools", () => {
  it("finds each name where it says it lives and builds the session's tools", () => {
    const resolved = nukoResolveBotTools(everything, inventory());
    expect(resolved.refusal).toBeNull();
    expect(resolved.checks.map((check) => [check.kind, check.name, check.status])).toEqual([
      ["skill", "land", "ready"],
      ["skill", "deploy", "ready"],
      ["mcpServer", "firecrawl", "ready"],
      ["mcpServer", "github", "ready"],
      ["mcpServer", "linear", "ready"],
      ["secret", "LINEAR_TOKEN", "ready"],
    ]);
    // Machine skills and servers already load natively; only project skills are linked.
    expect(resolved.skillLinks).toEqual([
      { folder: "deploy", target: "/work/app/.claude/skills/deploy" },
    ]);
    // A disabled Nuko server is still given to the Bot that names it, and the secret is filled in.
    expect(resolved.servers).toEqual([
      { name: "github", transport: { type: "stdio", command: "gh-mcp", args: [], env: [] } },
      {
        name: "linear",
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [{ name: "Authorization", value: "Bearer lin-secret-value", sensitive: false }],
        },
      },
    ]);
  });

  it("refuses with every missing name and says why", () => {
    const resolved = nukoResolveBotTools(
      {
        skills: [
          { name: "gone", from: { kind: "machine" } },
          { name: "nope", from: fromApp },
        ],
        mcpServers: [
          { name: "linear", from: fromApp },
          { name: "old", from: fromApp },
          { name: "slack", from: { kind: "nuko" } },
        ],
        secrets: ["LINEAR_TOKEN"],
      },
      inventory({ secrets: new Map([["LINEAR_TOKEN", { error: "Not found in 1Password." }]]) }),
    );
    const missing = resolved.checks.filter((check) => check.status === "missing");
    expect(missing.map((check) => check.name)).toEqual([
      "gone",
      "nope",
      "linear",
      "old",
      "slack",
      "LINEAR_TOKEN",
    ]);
    expect(resolved.servers).toEqual([]);
    expect(resolved.refusal).toContain("did not start");
    expect(resolved.refusal).toContain("secret LINEAR_TOKEN. Not found in 1Password.");
    expect(resolved.refusal).toContain("MCP server linear. It needs LINEAR_TOKEN.");
    // The Bot already names it; only this machine's vault lacks it.
    expect(resolved.refusal).toContain(
      "LINEAR_TOKEN is not in the 1Password vault Agent Secrets on this machine; save it there.",
    );
    expect(resolved.refusal).not.toContain("Add LINEAR_TOKEN to the Bot's secrets");
    expect(resolved.refusal).toContain("• secret LINEAR_TOKEN.");
    expect(resolved.refusal).toContain("on the Bot's page on desktop or web");
  });

  it("never fills a project's ${NAME} from the server's own environment", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "linear", from: fromApp }] },
      inventory({ secrets: new Map(), environment: () => "server-env-value" }),
    );
    expect(resolved.servers).toEqual([]);
    expect(resolved.refusal).toContain(
      "It needs LINEAR_TOKEN. Add LINEAR_TOKEN to the Bot's secrets and save it in the 1Password vault Agent Secrets.",
    );
  });

  it("lets a Nuko server read the server's environment, as T3 does", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "notes", from: { kind: "nuko" } }] },
      inventory({
        nukoServers: {
          notes: {
            enabled: true,
            transport: { type: "http", url: "https://notes.example/${NOTES_PATH}", headers: [] },
          },
        },
        environment: (name) => (name === "NOTES_PATH" ? "mcp" : undefined),
      }),
    );
    expect(resolved.refusal).toBeNull();
    expect(resolved.servers[0]?.transport).toMatchObject({ url: "https://notes.example/mcp" });
  });

  it("refuses project skills a Codex session can't load", () => {
    const tools: NukoBotTools = { skills: [{ name: "deploy", from: fromApp }] };
    expect(nukoResolveBotTools(tools, inventory({ driver: "codex" })).refusal).toContain(
      "Codex loads skills only from .agents/skills",
    );
    // A home project's .claude/skills is still not a Codex folder.
    expect(
      nukoResolveBotTools(tools, inventory({ driver: "codex", homeProjectId: "app" })).refusal,
    ).toContain("Codex loads skills only from .agents/skills");
  });

  it("refuses a project on another machine", () => {
    const tools: NukoBotTools = {
      skills: [{ name: "deploy", from: { kind: "project", project: remote } }],
    };
    expect(nukoResolveBotTools(tools, inventory()).refusal).toContain("on another machine");
  });

  it("never lets a secret reach a URL, command or argument", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "keyed", from: fromApp }], secrets: ["LINEAR_TOKEN"] },
      inventory({
        projects: new Map([
          [
            nukoProjectKey(app),
            {
              ...appInventory,
              servers: new Map([
                [
                  "keyed",
                  { type: "http", url: "https://x.example/${LINEAR_TOKEN}/mcp", headers: [] },
                ],
              ]),
            },
          ],
        ]),
      }),
    );
    expect(resolved.servers).toEqual([]);
    expect(resolved.refusal).toContain("only in headers or env values");
  });

  it("loads a home project skill natively only from the provider's own folder", () => {
    const seed: NukoBotTools = { skills: [{ name: "seed-db", from: fromApp }] };
    // seed-db lives in .agents/skills: native for Codex, linked for Claude.
    expect(
      nukoResolveBotTools(seed, inventory({ driver: "codex", homeProjectId: "app" })).refusal,
    ).toBeNull();
    const claude = nukoResolveBotTools(seed, inventory({ homeProjectId: "app" }));
    expect(claude.skillLinks).toEqual([
      { folder: "seed", target: "/work/app/.agents/skills/seed" },
    ]);
  });

  it("refuses MCP servers on a provider that doesn't load them", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "github", from: { kind: "nuko" } }] },
      inventory({ driver: "pi" }),
    );
    expect(resolved.servers).toEqual([]);
    expect(resolved.refusal).toContain("doesn't load MCP servers");
  });

  it("takes only stdio servers on an ACP agent, which may not accept HTTP ones", () => {
    const resolved = nukoResolveBotTools(
      {
        mcpServers: [
          { name: "github", from: { kind: "nuko" } },
          { name: "linear", from: fromApp },
        ],
        secrets: ["LINEAR_TOKEN"],
      },
      inventory({ driver: "kiro" }),
    );
    expect(resolved.servers.map((server) => server.name)).toEqual(["github"]);
    expect(resolved.refusal).toContain("ACP agent may not accept HTTP MCP servers");
  });

  it("refuses a server name Nuko can't pass to a session", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "Linear", from: fromApp }] },
      inventory(),
    );
    expect(resolved.refusal).toContain("starts with a lowercase letter");
    const long = "acme-analytics-warehouse-readonly-replica-eu-west";
    const tooLong = nukoResolveBotTools(
      { mcpServers: [{ name: long, from: fromApp }] },
      inventory(),
    );
    expect(tooLong.refusal).toContain("Its name has 49 characters, and Nuko allows at most 48.");
  });

  it("picks the provider's own copy of a skill both folders hold", () => {
    const both = {
      ...appInventory,
      skills: [
        { name: "deploy", folder: "deploy", path: "/work/app/.claude/skills/deploy" },
        { name: "deploy", folder: "deploy", path: "C:\\work\\app\\.agents\\skills\\deploy" },
      ],
    };
    const resolved = nukoResolveBotTools(
      { skills: [{ name: "deploy", from: fromApp }] },
      inventory({
        driver: "codex",
        homeProjectId: "app",
        projects: new Map([[nukoProjectKey(app), both]]),
      }),
    );
    expect(resolved.refusal).toBeNull();
    expect(resolved.skillLinks).toEqual([]);
  });

  it("lists what the Bot can pick on this machine", () => {
    const choices = nukoBotToolChoices(inventory());
    expect(choices.skills.map((skill) => [skill.name, skill.from.kind])).toEqual([
      ["deploy", "project"],
      ["land", "machine"],
      ["seed-db", "project"],
    ]);
    expect(choices.mcpServers.map((server) => [server.name, server.from.kind])).toEqual([
      ["firecrawl", "machine"],
      ["github", "nuko"],
      ["linear", "project"],
    ]);
  });
});

describe("reading a project's files", () => {
  it("names a skill from its frontmatter, else its folder", () => {
    expect(
      nukoSkillHeader("seed", "---\nname: seed-db\ndescription: Seeds it.\n---\nBody"),
    ).toEqual({ name: "seed-db", description: "Seeds it." });
    expect(nukoSkillHeader("plain", "No frontmatter")).toEqual({
      name: "plain",
      description: undefined,
    });
  });

  it("reads .mcp.json entries as Nuko transports", () => {
    expect(nukoMcpJsonTransport({ command: "npx", args: ["-y", "srv"], env: { A: "1" } })).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "srv"],
      env: [{ name: "A", value: "1", sensitive: false }],
    });
    expect(nukoMcpJsonTransport({ type: "http", url: "https://x/mcp" })).toEqual({
      type: "http",
      url: "https://x/mcp",
      headers: [],
    });
    expect(nukoMcpJsonTransport({ type: "sse", url: "https://x/sse" })).toHaveProperty(
      "unsupported",
    );
  });
});

describe("a Bot's session tools", () => {
  it("refuses a project server named like one every session already gets", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "linear", from: fromApp }], secrets: ["LINEAR_TOKEN"] },
      inventory({
        nukoServers: {
          linear: {
            enabled: true,
            transport: { type: "http", url: "https://other/mcp", headers: [] },
          },
        },
      }),
    );
    expect(resolved.servers).toEqual([]);
    expect(resolved.refusal).toContain("Rename one of them");
  });

  it("switches a picked skill back on, and uses the Bot's copy of a server it picked", () => {
    const base = {
      servers: [
        { name: "github", transport: { type: "stdio" as const, command: "gh", args: [], env: [] } },
      ],
      disabledSkills: ["Land", "other"],
    };
    const merged = nukoMergeBotSessionTools(base, {
      checks: [
        { kind: "skill", name: "land", from: { kind: "machine" }, status: "ready", detail: "" },
      ],
      servers: [
        { name: "github", transport: { type: "stdio", command: "elsewhere", args: [], env: [] } },
        { name: "notes", transport: { type: "http", url: "https://notes/mcp", headers: [] } },
      ],
    });
    expect(merged.disabledSkills).toEqual(["other"]);
    expect(
      merged.servers.map((server) => [
        server.name,
        "command" in server.transport ? server.transport.command : server.transport.url,
      ]),
    ).toEqual([
      ["github", "elsewhere"],
      ["notes", "https://notes/mcp"],
    ]);
  });

  it("makes a project server's relative paths absolute, so it runs from another folder", () => {
    const files = new Map([
      ["./tools/mcp", "/work/app/tools/mcp"],
      ["scripts/mcp.js", "/work/app/scripts/mcp.js"],
    ]);
    expect(
      nukoRelocateStdio(
        { type: "stdio", command: "node", args: ["scripts/mcp.js", "--port", "${PORT}"], env: [] },
        (word) => files.get(word),
      ),
    ).toEqual({
      type: "stdio",
      command: "node",
      args: ["/work/app/scripts/mcp.js", "--port", "${PORT}"],
      env: [],
    });
    expect(
      nukoRelocateStdio({ type: "stdio", command: "./tools/mcp", args: [], env: [] }, (word) =>
        files.get(word),
      ),
    ).toMatchObject({ command: "/work/app/tools/mcp" });
  });
});

it("reads only the enabled MCP servers from a Codex config", () => {
  const toml = [
    'model = "x"',
    "[mcp_servers.linear]",
    'url = "https://mcp.linear.app/mcp"',
    "enabled = false",
    "[mcp_servers.linear.env]",
    'A = "1"',
    '[mcp_servers."github-mcp"]',
    'command = "gh"',
    "[profiles.fast]",
    "enabled = false",
  ].join("\n");
  expect(nukoCodexEnabledServers(toml)).toEqual(["github-mcp"]);
});
