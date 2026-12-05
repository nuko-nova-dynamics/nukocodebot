import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { EnvironmentId, type NukoBotTools, ProjectId } from "@t3tools/contracts";

import {
  nukoCodexConfigServers,
  nukoJsonConfigServers,
  nukoMcpJsonTransport,
  nukoProjectInventory,
  nukoReadSkillFolder,
  nukoRelocateStdio,
  nukoSkillFolders,
  nukoSkillHeader,
} from "./inventory.ts";
import {
  NUKO_SERVER_FAILED_STARTS_MAX,
  nukoBotToolChoices,
  nukoCarriedSkillsNote,
  nukoErrorExcerpt,
  nukoHomeServerOffers,
  nukoHomeSkillClash,
  nukoNewToolNotices,
  nukoPlaceBotTools,
  nukoUnavailableToolsNote,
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
  mcpJsonServers: ["linear", "old"],
};

const inventory = (overrides: Partial<NukoToolInventory> = {}): NukoToolInventory => ({
  environmentId: here,
  driver: "claudeAgent",
  homeProjectId: undefined,
  machineSkills: [{ name: "land" }],
  otherMachineSkills: [],
  machineServers: ["firecrawl"],
  otherMachineServers: new Map(),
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

describe("nukoPlaceBotTools", () => {
  it("saves a name from the one other source that has it, and says so", () => {
    const placed = nukoPlaceBotTools(
      {
        skills: [{ name: "deploy", from: { kind: "machine" } }],
        mcpServers: [
          { name: "github", from: { kind: "machine" } },
          { name: "firecrawl", from: { kind: "machine" } },
        ],
      },
      inventory(),
    );
    expect(placed.refusal).toBeNull();
    expect(placed.tools).toEqual({
      skills: [{ name: "deploy", from: fromApp }],
      mcpServers: [
        { name: "github", from: { kind: "nuko" } },
        { name: "firecrawl", from: { kind: "machine" } },
      ],
    });
    expect(placed.moved.map(({ kind, name, note }) => [kind, name, note])).toEqual([
      [
        "skill",
        "deploy",
        "It is not in this machine; it is in project acme/app (projectId app), so it is saved from there.",
      ],
      [
        "mcpServer",
        "github",
        "It is not in this machine; it is in Nuko's MCP settings, so it is saved from there.",
      ],
    ]);
    // Saved under the found source, the name resolves as ready.
    expect(
      nukoResolveBotTools(placed.tools, inventory()).checks.map((check) => check.status),
    ).toEqual(["ready", "ready", "ready"]);
  });

  it("lists the candidates for a name more than one other source has", () => {
    const placed = nukoPlaceBotTools(
      { mcpServers: [{ name: "linear", from: { kind: "machine" } }] },
      inventory({
        nukoServers: {
          linear: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
          },
        },
      }),
    );
    expect(placed.moved).toEqual([]);
    expect(placed.refusal).toBe(
      "The MCP server linear is not in this machine, and more than one other place has it: Nuko's MCP settings; project acme/app (projectId app). Name the one you mean with from (and projectId for a project).",
    );
  });

  it("leaves names that are where they say, or found nowhere, and lists the latter", () => {
    const tools: NukoBotTools = { skills: [{ name: "nowhere", from: { kind: "machine" } }] };
    expect(nukoPlaceBotTools(tools, inventory())).toEqual({
      tools,
      moved: [],
      refusal: null,
      nowhere: tools,
    });
    expect(nukoPlaceBotTools(everything, inventory())).toEqual({
      tools: everything,
      moved: [],
      refusal: null,
      nowhere: {},
    });
  });

  const lib = { environmentId: here, projectId: ProjectId.make("lib") };
  const fromLib = { kind: "project", project: lib } as const;
  const libInventory: NukoProjectInventory = {
    title: "acme/lib",
    root: "/work/lib",
    skills: [],
    servers: new Map(),
    mcpJsonServers: [],
  };
  const machine = { kind: "machine" } as const;
  const nuko = { kind: "nuko" } as const;
  const withLib = (project: NukoProjectInventory | null) =>
    new Map([
      [nukoProjectKey(app), appInventory],
      [nukoProjectKey(lib), project],
    ]);
  // deploy is in project app, github in Nuko's settings, linear in project app: each one is found
  // in a readable source other than the one named, which would move it if nothing else might hold it.
  it.each([
    {
      source: "a machine skill folder",
      unreadable: [{ kind: "skill", from: machine, what: "/home/u/.claude/skills" }],
      elsewhere: { skills: [{ name: "deploy", from: fromLib }] },
      named: { skills: [{ name: "deploy", from: machine }] },
    },
    {
      source: "a provider's MCP config",
      unreadable: [{ kind: "mcpServer", from: machine, what: "Codex's MCP config" }],
      elsewhere: { mcpServers: [{ name: "github", from: fromApp }] },
      named: { mcpServers: [{ name: "github", from: machine }] },
    },
    {
      source: "Nuko's MCP settings",
      unreadable: [{ kind: "mcpServer", from: nuko, what: "Nuko's MCP settings" }],
      overrides: { nukoServers: {} },
      elsewhere: { mcpServers: [{ name: "linear", from: machine }] },
      named: { mcpServers: [{ name: "linear", from: nuko }] },
    },
    {
      source: "a project's skill folder",
      unreadable: [{ kind: "skill", from: fromLib, what: "project acme/lib's .claude/skills" }],
      elsewhere: { skills: [{ name: "deploy", from: machine }] },
      named: { skills: [{ name: "deploy", from: fromLib }] },
    },
    {
      source: "a project's .mcp.json",
      unreadable: [{ kind: "mcpServer", from: fromLib, what: "project acme/lib's .mcp.json" }],
      elsewhere: { mcpServers: [{ name: "github", from: machine }] },
      named: { mcpServers: [{ name: "github", from: fromLib }] },
    },
    {
      source: "a whole project",
      unreadable: [
        { kind: "skill", from: fromLib, what: "project lib" },
        { kind: "mcpServer", from: fromLib, what: "project lib" },
      ],
      projects: withLib(null),
      elsewhere: {
        skills: [{ name: "deploy", from: machine }],
        mcpServers: [{ name: "github", from: machine }],
      },
      named: { skills: [{ name: "deploy", from: fromLib }] },
    },
  ] as const)(
    "moves no name while $source can't be read, and says which",
    ({ unreadable, elsewhere, named, ...rest }) => {
      const here = inventory({
        projects: "projects" in rest ? rest.projects : withLib(libInventory),
        ...("overrides" in rest ? rest.overrides : {}),
        unreadable,
      });
      // Whether the unreadable source is another one that may have it, or the one it was named from.
      for (const tools of [elsewhere, named] as ReadonlyArray<NukoBotTools>) {
        const placed = nukoPlaceBotTools(tools, here);
        expect(placed.tools).toEqual(tools);
        expect(placed.moved).toEqual([]);
        const lines = placed.refusal?.split("\n") ?? [];
        expect(lines).toHaveLength((tools.skills?.length ?? 0) + (tools.mcpServers?.length ?? 0));
        for (const line of lines)
          expect(line).toContain(`Nuko can't read ${unreadable[0].what}, which may have it.`);
      }
    },
  );

  it("leaves a skill to its home project only when the home delivers it", () => {
    const deploy = { skills: [{ name: "deploy", from: { kind: "machine" as const } }] };
    const refusalFor = (here: NukoToolInventory, name = "deploy") =>
      nukoPlaceBotTools({ skills: [{ name, from: { kind: "machine" } }] }, here).refusal;
    // Delivered: left to the home, with nothing refused.
    expect(
      nukoPlaceBotTools(deploy, inventory({ homeProjectId: app.projectId })).refusal,
    ).toBeNull();
    // Switched off in the project's skill settings.
    expect(
      refusalFor(inventory({ homeProjectId: app.projectId, disabledSkills: ["deploy"] })),
    ).toBe(
      "The skill deploy is only in project acme/app (projectId app), this Bot's home project, and the Bot would not get it from there. It is switched off in its home project's skill settings. Switch it on there. Otherwise leave it out.",
    );
    // One more than Nuko carries for a provider that does not load the folder itself.
    const many = Array.from({ length: 33 }, (_, index) => ({
      name: `s${index}`,
      folder: `s${index}`,
      path: `/work/app/.claude/skills/s${index}`,
    }));
    const crowded = inventory({
      driver: "codex",
      homeProjectId: app.projectId,
      projects: new Map([[nukoProjectKey(app), { ...appInventory, skills: many }]]),
    });
    expect(refusalFor(crowded, "s31")).toBeNull();
    expect(refusalFor(crowded, "s32")).toContain(
      "the Bot would not get it from there. Nuko carries at most 32",
    );
  });

  it("refuses a name that would stop a home skill that loads now from loading", () => {
    // On Claude, a home skill outside .claude/skills is linked by its folder name, and so is a
    // picked project skill; the pick takes the folder first.
    const here = inventory({
      homeProjectId: app.projectId,
      projects: withLib({
        ...libInventory,
        skills: [{ name: "lint", folder: "review", path: "/work/lib/.claude/skills/review" }],
      }),
    });
    const home: NukoProjectInventory = {
      ...appInventory,
      skills: [{ name: "review", folder: "review", path: "/work/app/.agents/skills/review" }],
    };
    const withHome = {
      ...here,
      projects: new Map([...here.projects, [nukoProjectKey(app), home]]),
    };
    expect(nukoPlaceBotTools({ skills: [{ name: "lint", from: fromLib }] }, withHome).refusal).toBe(
      "Adding these names would stop the home project's skill review from loading. Another picked skill already uses the folder name review. Leave out the name that clashes with it.",
    );
    // A pick already saved that clashes is no news: the home skill did not load before either.
    expect(
      nukoPlaceBotTools({ skills: [{ name: "lint", from: fromLib }] }, withHome, {
        skills: [{ name: "lint", from: fromLib }],
      }).refusal,
    ).toBeNull();
  });

  it("catches case-insensitive and Unicode NFC/NFD link folder clashes across picks and home skills", () => {
    const withHome = (pickFolder: string, homeFolder: string) =>
      inventory({
        homeProjectId: app.projectId,
        projects: new Map([
          [
            nukoProjectKey(lib),
            {
              ...libInventory,
              skills: [
                {
                  name: "lint",
                  folder: pickFolder,
                  path: `/work/lib/.claude/skills/${pickFolder}`,
                },
              ],
            },
          ],
          [
            nukoProjectKey(app),
            {
              ...appInventory,
              skills: [
                {
                  name: "review",
                  folder: homeFolder,
                  path: `/work/app/.agents/skills/${homeFolder}`,
                },
              ],
            },
          ],
        ]),
      });
    // Case-insensitive clash (macOS APFS/HFS+ default).
    const cased = withHome("Review", "review");
    expect(nukoPlaceBotTools({ skills: [{ name: "lint", from: fromLib }] }, cased).refusal).toBe(
      "Adding these names would stop the home project's skill review from loading. Another picked skill already uses the folder name review. Leave out the name that clashes with it.",
    );
    const resolvedCased = nukoResolveBotTools({ skills: [{ name: "lint", from: fromLib }] }, cased);
    expect(resolvedCased.skillLinks.map((link) => link.folder)).toEqual(["Review"]);
    expect(
      resolvedCased.checks.find((check) => check.homeProject === true && check.name === "review")
        ?.state,
    ).toBe("cantRun");

    // Unicode NFC vs NFD clash (and combined case + NFD).
    const nfc = "caf\u00e9";
    const nfd = "cafe\u0301";
    const upperNfd = "CAFE\u0301";
    for (const [pickFolder, homeFolder] of [
      [nfd, nfc],
      [nfc, nfd],
      [upperNfd, nfc],
    ] as const) {
      const unicode = withHome(pickFolder, homeFolder);
      expect(
        nukoPlaceBotTools({ skills: [{ name: "lint", from: fromLib }] }, unicode).refusal,
      ).toContain("stop the home project's skill review from loading");
      const resolvedUnicode = nukoResolveBotTools(
        { skills: [{ name: "lint", from: fromLib }] },
        unicode,
      );
      expect(resolvedUnicode.skillLinks).toHaveLength(1);
    }
  });

  it("refuses a name from a deleted project that no other place has, and moves one another has", () => {
    // Gone from the store, so read as nothing, not as unreadable.
    const gone = inventory({ projects: withLib(null) });
    expect(
      nukoPlaceBotTools({ mcpServers: [{ name: "zendesk", from: fromLib }] }, gone).refusal,
    ).toBe(
      "The MCP server zendesk is named from projectId lib, which is no longer on this machine, and no other place here has it. Name the place that has it, or leave it out.",
    );
    expect(
      nukoPlaceBotTools({ mcpServers: [{ name: "github", from: fromLib }] }, gone).tools,
    ).toEqual({ mcpServers: [{ name: "github", from: nuko }] });
  });

  it("still places a name its own source has, or one no unreadable source of its kind may hold", () => {
    const here = inventory({
      unreadable: [{ kind: "skill", from: machine, what: "/home/u/.claude/skills" }],
    });
    const placed = nukoPlaceBotTools(
      {
        skills: [{ name: "land", from: machine }],
        mcpServers: [{ name: "github", from: machine }],
      },
      here,
    );
    expect(placed.refusal).toBeNull();
    expect(placed.tools).toEqual({
      skills: [{ name: "land", from: machine }],
      mcpServers: [{ name: "github", from: nuko }],
    });
  });
});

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
      {
        folder: "deploy",
        target: "/work/app/.claude/skills/deploy",
        name: "deploy",
        from: fromApp,
      },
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
    expect(resolved.refusal).toContain("start without them");
    // The turn is told what is missing and to stop rather than work around it.
    const note = nukoUnavailableToolsNote(resolved.checks, null)!;
    expect(note).toContain("- secret LINEAR_TOKEN: Not found in 1Password.");
    expect(note).toContain("Do not use another tool or a workaround in its place.");
    expect(nukoUnavailableToolsNote([], null)).toBeUndefined();
    expect(nukoUnavailableToolsNote([], "Nuko could not look them up.")).toContain(
      "Nuko could not look them up.",
    );
    expect(resolved.refusal).toContain("secret LINEAR_TOKEN. Not found in 1Password.");
    expect(resolved.refusal).toContain("MCP server linear. It needs LINEAR_TOKEN.");
    // The Bot already names it; only this machine's vault lacks it.
    expect(resolved.refusal).toContain(
      "LINEAR_TOKEN is not in the 1Password vault Agent Secrets on this machine; save it there.",
    );
    expect(resolved.refusal).not.toContain("Add LINEAR_TOKEN to the Bot's secrets");
    expect(resolved.refusal).toContain("• secret LINEAR_TOKEN.");
    expect(resolved.refusal).toContain("under Skills & tools on the Bot's page");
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

  it("names the Bot secret a server needs only when Add can save it here", () => {
    const secretOf = (tools: NukoBotTools, error: string) =>
      nukoResolveBotTools(
        tools,
        inventory({ secrets: new Map([["LINEAR_TOKEN", { error }]]) }),
      ).checks.find((check) => check.kind === "mcpServer")?.secret;
    const linear = { name: "linear", from: fromApp };
    expect(
      secretOf({ mcpServers: [linear], secrets: ["LINEAR_TOKEN"] }, "Not found in 1Password."),
    ).toBe("LINEAR_TOKEN");
    // Not one of the Bot's secrets, or a machine without 1Password access.
    expect(secretOf({ mcpServers: [linear] }, "Not found in 1Password.")).toBeUndefined();
    expect(
      secretOf(
        { mcpServers: [linear], secrets: ["LINEAR_TOKEN"] },
        "This machine has no 1Password access.",
      ),
    ).toBeUndefined();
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

  it("carries a project skill on every provider that can't load its folder", () => {
    const tools: NukoBotTools = { skills: [{ name: "deploy", from: fromApp }] };
    for (const driver of ["codex", "opencode", "cursor", "kiro", "acpRegistry"]) {
      const resolved = nukoResolveBotTools(tools, inventory({ driver }));
      expect(resolved.refusal).toBeNull();
      expect(resolved.checks[0]?.status).toBe("ready");
      expect(resolved.skillLinks).toEqual([]);
      expect(resolved.carriedSkills).toEqual([
        { name: "deploy", path: "/work/app/.claude/skills/deploy", userInvokedOnly: false },
      ]);
    }
    // A home project's .claude/skills is still not a Codex folder, but OpenCode reads it.
    expect(
      nukoResolveBotTools(tools, inventory({ driver: "codex", homeProjectId: "app" }))
        .carriedSkills,
    ).toHaveLength(1);
    expect(
      nukoResolveBotTools(tools, inventory({ driver: "opencode", homeProjectId: "app" }))
        .carriedSkills,
    ).toEqual([]);
    // Claude still loads it from the Bot's linked folder, as before.
    const claude = nukoResolveBotTools(tools, inventory());
    expect(claude.carriedSkills).toEqual([]);
    expect(claude.skillLinks).toHaveLength(1);
  });

  it("lists carried skills in the turn, leaving out the ones the user starts", () => {
    const skills = [
      {
        name: "triage",
        folder: "triage",
        path: "/w/.agents/skills/triage",
        description: "x".repeat(2000),
        claudeOnlySettings: true,
        provider: "Claude",
      },
      {
        name: "release",
        folder: "release",
        path: "/w/.agents/skills/release",
        description: "Cut a release.",
        userInvokedOnly: true,
        provider: "Claude",
      },
    ];
    const resolved = nukoResolveBotTools(
      {
        skills: [
          { name: "triage", from: { kind: "machine" } },
          { name: "release", from: { kind: "machine" } },
        ],
      },
      inventory({ driver: "codex", otherMachineSkills: skills }),
    );
    expect(resolved.refusal).toBeNull();
    expect(resolved.carriedSkills[0]?.description).toHaveLength(1024);
    expect(resolved.checks[0]?.detail).toContain("Its Claude-only settings do not apply on Codex.");
    expect(resolved.checks[1]?.detail).toContain("the Bot loads it when you name it");
    const note = nukoCarriedSkillsNote(resolved.carriedSkills)!;
    expect(note).toContain("t3_bot_skill");
    expect(note).toContain("- triage: xxx");
    expect(note).not.toContain("release");
    expect(nukoCarriedSkillsNote([])).toBeUndefined();
    // A routine run has no t3_bot_skill, so it reads each skill from its folder.
    const runNote = nukoCarriedSkillsNote(resolved.carriedSkills, true)!;
    expect(runNote).not.toContain("t3_bot_skill");
    expect(runNote).toContain("x (/w/.agents/skills/triage/SKILL.md)");
    expect(runNote).toMatch(/- release.*only when the task names it\)/);
  });

  it("clips carried skill descriptions without splitting a Unicode code point", () => {
    const descriptions = [
      "a".repeat(1_025),
      "a".repeat(1_022) + "🧪tail",
      "a".repeat(1_023) + "🧪tail",
    ];
    const skills = descriptions.map((description, index) => ({
      name: `fixture-${index}`,
      folder: `fixture-${index}`,
      path: `/fixture/.agents/skills/fixture-${index}`,
      description,
      provider: "Claude",
    }));
    const resolved = nukoResolveBotTools(
      { skills: skills.map(({ name }) => ({ name, from: { kind: "machine" } })) },
      inventory({ driver: "codex", otherMachineSkills: skills }),
    );
    expect(resolved.refusal).toBeNull();
    const carried = resolved.carriedSkills.map(({ description }) => description!);
    const botNote = nukoCarriedSkillsNote(resolved.carriedSkills)!;
    const routineNote = nukoCarriedSkillsNote(resolved.carriedSkills, true)!;
    expect({
      descriptionsWellFormed: carried.map((description) => description.isWellFormed()),
      botNoteWellFormed: botNote.isWellFormed(),
      routineNoteWellFormed: routineNote.isWellFormed(),
    }).toEqual({
      descriptionsWellFormed: [true, true, true],
      botNoteWellFormed: true,
      routineNoteWellFormed: true,
    });
    expect(carried).toEqual(["a".repeat(1_024), "a".repeat(1_022) + "🧪", "a".repeat(1_023)]);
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

  it("gives a Bot its home project's skills with nothing picked, natively or carried", () => {
    const home = (driver: string) =>
      nukoResolveBotTools({}, inventory({ driver, homeProjectId: "app" }));
    const shape = (resolved: ReturnType<typeof home>) =>
      resolved.checks.map((check) => [check.name, check.status, check.arrives, check.homeProject]);
    // Claude loads its own .claude/skills there and takes .agents/skills as a linked folder.
    const claude = home("claudeAgent");
    expect(shape(claude)).toEqual([
      ["deploy", "ready", "provider", true],
      ["seed-db", "ready", "session", true],
    ]);
    expect(claude.skillLinks.map((link) => link.target)).toEqual(["/work/app/.agents/skills/seed"]);
    // Codex reads only .agents/skills, so Nuko carries the other one.
    const codex = home("codex");
    expect(shape(codex)).toEqual([
      ["deploy", "ready", "carried", true],
      ["seed-db", "ready", "provider", true],
    ]);
    expect(codex.carriedSkills.map((skill) => skill.name)).toEqual(["deploy"]);
    for (const resolved of [claude, codex]) {
      expect(resolved.refusal).toBeNull();
      expect(resolved.checks.every((check) => check.fix === undefined)).toBe(true);
      // Its servers are only offered: none reaches the session, nor starts from .mcp.json.
      expect(resolved.servers).toEqual([]);
      expect(resolved.blockedProjectServers).toEqual(["linear", "old"]);
    }
    // A picked one stays blocked there too: it arrives only as one of Nuko's resolved servers.
    const picked = nukoResolveBotTools(
      { mcpServers: [{ name: "linear", from: fromApp }], secrets: ["LINEAR_TOKEN"] },
      inventory({ homeProjectId: "app" }),
    );
    expect(picked.blockedProjectServers).toEqual(["linear", "old"]);
    expect(picked.servers.map((server) => server.name)).toEqual(["linear"]);
    expect(
      nukoHomeServerOffers({}, inventory({ homeProjectId: "app" })).map((offer) => offer.name),
    ).toEqual(["linear"]);
    expect(
      nukoHomeServerOffers(
        { mcpServers: [{ name: "linear", from: fromApp }] },
        inventory({ homeProjectId: "app" }),
      ),
    ).toEqual([]);
  });

  it("never asks the user about a home skill only the project can change", () => {
    const linked = {
      ...appInventory,
      skills: [
        ...appInventory.skills,
        {
          name: "notes",
          folder: "notes",
          path: "/work/app/.claude/skills/notes",
          linkedOutside: true,
        },
      ],
    };
    const resolved = nukoResolveBotTools(
      { skills: [{ name: "land", from: { kind: "machine" } }] },
      inventory({
        driver: "codex",
        homeProjectId: "app",
        projects: new Map([[nukoProjectKey(app), linked]]),
      }),
    );
    expect(resolved.checks.map((check) => [check.name, check.homeProject ?? false])).toEqual([
      ["land", false],
      ["deploy", true],
      ["seed-db", true],
      ["notes", true],
    ]);
    expect(resolved.checks.at(-1)?.state).toBe("cantRun");
    expect(resolved.refusal).toBeNull();
    expect(resolved.announce).toEqual([]);
    expect(nukoUnavailableToolsNote(resolved.checks, null)).toBeUndefined();
  });

  it("gives a home skill's name to the home copy, and shows a pick of that name as Can't run", () => {
    const resolved = nukoResolveBotTools(
      { skills: [{ name: "Deploy", from: fromApp }] },
      inventory({ homeProjectId: "app" }),
    );
    expect(resolved.checks[0]).toMatchObject({
      name: "Deploy",
      state: "cantRun",
      fix: "remove",
      detail:
        "The home project already has a skill named Deploy, and the Bot gets it automatically.",
    });
    expect(resolved.checks[1]).toMatchObject({
      name: "deploy",
      status: "ready",
      homeProject: true,
    });
    expect(
      nukoMergeBotSessionTools({ servers: [], disabledSkills: [] }, resolved).disabledSkills,
    ).toEqual([]);
    // A save refuses only a new pick; one saved before the project gained the skill stays.
    const before: NukoBotTools = { skills: [{ name: "seed-db", from: { kind: "machine" } }] };
    const after: NukoBotTools = {
      skills: [...before.skills!, { name: "deploy", from: { kind: "machine" } }],
    };
    expect(nukoHomeSkillClash(["deploy", "seed-db"], before, after)).toBe(
      "The home project already has a skill named deploy, and the Bot gets it automatically.",
    );
    expect(nukoHomeSkillClash(["seed-db"], before, before)).toBeNull();
  });

  it("keeps a personal pick Ready over a home skill of its name, since Claude runs the personal one", () => {
    const resolved = nukoResolveBotTools(
      { skills: [{ name: "Deploy", from: { kind: "machine" } }] },
      inventory({ homeProjectId: "app", machineSkills: [{ name: "Deploy" }] }),
    );
    expect(resolved.checks[0]).toMatchObject({
      name: "Deploy",
      status: "ready",
      detail: "Loaded from this machine's skills.",
    });
    const home = resolved.checks.find((check) => check.homeProject === true);
    expect(home).toMatchObject({
      name: "deploy",
      state: "cantRun",
      detail: "Your deploy skill from this machine takes its place.",
    });
    expect(home?.fix).toBeUndefined();
    expect(resolved.skillLinks.map((link) => link.name)).toEqual(["seed-db"]);
    expect(nukoUnavailableToolsNote(resolved.checks, null)).toBeUndefined();
  });

  it("shows a home skill as Can't run on Claude with no picks when a personal one shares its name", () => {
    const resolved = nukoResolveBotTools(
      {},
      inventory({ homeProjectId: "app", machineSkills: [{ name: "Deploy" }] }),
    );
    expect(resolved.checks.find((check) => check.name === "deploy")).toMatchObject({
      homeProject: true,
      state: "cantRun",
      detail: "Your deploy skill from this machine takes its place.",
    });
    expect(nukoUnavailableToolsNote(resolved.checks, null)).toBeUndefined();
  });

  it("lets only the exact grandfathered pick keep a home skill's name", () => {
    const before: NukoBotTools = { skills: [{ name: "deploy", from: { kind: "machine" } }] };
    expect(nukoHomeSkillClash(["deploy"], before, before)).toBeNull();
    const after: NukoBotTools = { skills: [...before.skills!, { name: "deploy", from: fromApp }] };
    expect(nukoHomeSkillClash(["deploy"], before, after)).toBe(
      "The home project already has a skill named deploy, and the Bot gets it automatically.",
    );
  });

  it("leaves a pick named like a home skill out of the turn note, so the home copy gets used", () => {
    const resolved = nukoResolveBotTools(
      {
        skills: [{ name: "Deploy", from: { kind: "machine" } }],
        secrets: ["SENTRY_TOKEN"],
      },
      inventory({ homeProjectId: "app" }),
    );
    expect(resolved.checks.find((check) => check.name === "Deploy")?.state).toBe("cantRun");
    const note = nukoUnavailableToolsNote(resolved.checks, null)!;
    expect(note).toContain("- secret SENTRY_TOKEN:");
    expect(note).not.toContain("Deploy");
    expect(
      nukoUnavailableToolsNote(
        resolved.checks.filter((check) => check.kind === "skill"),
        null,
      ),
    ).toBeUndefined();
  });

  it("caps only the home skills Nuko carries, never those the provider loads itself", () => {
    const many = (folder: string) =>
      Array.from({ length: 33 }, (_, index) => ({
        name: `skill-${String(index).padStart(2, "0")}`,
        folder: `skill-${index}`,
        path: `/work/app/${folder}/skills/skill-${index}`,
      }));
    const on = (folder: string) =>
      nukoResolveBotTools(
        {},
        inventory({
          driver: "codex",
          homeProjectId: "app",
          projects: new Map([[nukoProjectKey(app), { ...appInventory, skills: many(folder) }]]),
        }),
      );
    expect(on(".agents").checks.every((check) => check.status === "ready")).toBe(true);
    const carried = on(".claude");
    expect(carried.carriedSkills).toHaveLength(32);
    expect(carried.checks.at(-1)).toMatchObject({ name: "skill-32", state: "cantRun" });
  });

  it("leaves a home skill switched off in its project's settings off", () => {
    const off = nukoResolveBotTools(
      {},
      inventory({ driver: "codex", homeProjectId: "app", disabledSkills: ["Deploy"] }),
    );
    expect(off.carriedSkills).toEqual([]);
    expect(off.checks[0]).toMatchObject({ name: "deploy", status: "missing", homeProject: true });
    expect(off.refusal).toBeNull();
  });

  it("names the provider that can't take a server, and refuses it there", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "github", from: { kind: "nuko" } }] },
      inventory({ driver: "pi" }),
    );
    expect(resolved.servers).toEqual([]);
    expect(resolved.refusal).toContain("Can't run on Pi");
    const external = nukoResolveBotTools(
      { mcpServers: [{ name: "github", from: { kind: "nuko" } }] },
      inventory({ driver: "opencode", externalServer: true }),
    );
    expect(external.refusal).toContain("attaches to a server Nuko didn't start");
  });

  it("gives every ACP agent, Antigravity and Muse both stdio and HTTP servers", () => {
    for (const driver of ["kiro", "fx", "acpRegistry", "antigravity", "muse"]) {
      const resolved = nukoResolveBotTools(
        {
          mcpServers: [
            { name: "github", from: { kind: "nuko" } },
            { name: "linear", from: fromApp },
          ],
          secrets: ["LINEAR_TOKEN"],
        },
        inventory({ driver }),
      );
      expect(resolved.refusal).toBeNull();
      expect(resolved.servers.map((server) => server.name)).toEqual(["github", "linear"]);
    }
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
      inventory({ driver: "codex", projects: new Map([[nukoProjectKey(app), both]]) }),
    );
    expect(resolved.refusal).toBeNull();
    expect(resolved.carriedSkills.map((skill) => skill.path)).toEqual([
      "C:\\work\\app\\.agents\\skills\\deploy",
    ]);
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

describe("finer statuses", () => {
  it("says how each ready name arrives and what fixes each missing one", () => {
    const resolved = nukoResolveBotTools(
      {
        ...everything,
        skills: [...(everything.skills ?? []), { name: "gone", from: { kind: "machine" } }],
        secrets: ["LINEAR_TOKEN", "SENTRY_TOKEN"],
      },
      inventory({
        secrets: new Map([
          ["LINEAR_TOKEN", { value: "lin-secret-value" }],
          ["SENTRY_TOKEN", { error: "Not found in the 1Password vault Agent Secrets." }],
        ]),
      }),
    );
    expect(
      resolved.checks.map((check) => [
        check.name,
        check.status,
        check.state,
        check.arrives,
        check.fix,
      ]),
    ).toEqual([
      ["land", "ready", "ready", "provider", undefined],
      ["deploy", "ready", "ready", "session", undefined],
      ["gone", "missing", "notFound", undefined, "remove"],
      ["firecrawl", "ready", "ready", "provider", undefined],
      ["github", "ready", "ready", "session", undefined],
      ["linear", "ready", "ready", "session", undefined],
      ["LINEAR_TOKEN", "ready", "ready", "session", undefined],
      ["SENTRY_TOKEN", "missing", "needsSecret", undefined, "addSecret"],
    ]);
    expect(resolved.announce.map((check) => check.name)).toEqual(["gone", "SENTRY_TOKEN"]);
  });

  it("marks a skill Nuko carries and a server the provider can't take", () => {
    const resolved = nukoResolveBotTools(
      {
        skills: [{ name: "deploy", from: fromApp }],
        mcpServers: [{ name: "github", from: { kind: "nuko" } }],
      },
      inventory({ driver: "pi" }),
    );
    expect(
      resolved.checks.map((check) => [check.name, check.state, check.arrives, check.fix]),
    ).toEqual([
      ["deploy", "ready", "carried", undefined],
      ["github", "cantRun", undefined, "remove"],
    ]);
  });

  it("applies the provider's reports, and leaves out a server that keeps failing to start", () => {
    const tools: NukoBotTools = {
      mcpServers: [
        { name: "github", from: { kind: "nuko" } },
        { name: "linear", from: fromApp },
      ],
      secrets: ["LINEAR_TOKEN"],
    };
    const failing = nukoResolveBotTools(
      tools,
      inventory({
        serverReports: new Map([
          ["github", { status: "failed", error: "ECONNREFUSED\nat connect", failedStarts: 2 }],
          ["linear", { status: "needsSignIn", failedStarts: 0 }],
        ]),
      }),
    );
    expect(
      failing.checks.map((check) => [check.name, check.status, check.state, check.fix]),
    ).toEqual([
      ["github", "missing", "failing", "tryAgain"],
      ["linear", "missing", "needsSignIn", "signIn"],
      ["LINEAR_TOKEN", "ready", "ready", undefined],
    ]);
    expect(failing.checks[0]?.detail).toBe("Claude reported it failing: ECONNREFUSED");
    expect(nukoErrorExcerpt(`${"x".repeat(400)}\nsecond`)).toHaveLength(300);
    // Still started, so a recovery shows. The Bot's chat hides the provider's own notices, so
    // its turn line announces both.
    expect(failing.servers.map((server) => server.name)).toEqual(["github", "linear"]);
    expect(failing.announce.map((check) => [check.name, check.state])).toEqual([
      ["github", "failing"],
      ["linear", "needsSignIn"],
    ]);

    const leftOut = nukoResolveBotTools(
      tools,
      inventory({
        serverReports: new Map([
          [
            "github",
            {
              status: "failed",
              error: "ECONNREFUSED",
              failedStarts: NUKO_SERVER_FAILED_STARTS_MAX,
            },
          ],
        ]),
      }),
    );
    expect(leftOut.servers.map((server) => server.name)).toEqual(["linear"]);
    expect(leftOut.announce.map((check) => [check.name, check.state])).toEqual([
      ["github", "failing"],
    ]);
    expect(leftOut.unreported.every((check) => check.status === "ready")).toBe(true);
  });

  it("shows each problem's chat line once per cause", () => {
    const shown = new Map<string, string>();
    const problem = {
      kind: "mcpServer" as const,
      name: "sentry",
      status: "missing" as const,
      state: "needsSecret" as const,
      detail: "It needs SENTRY_TOKEN.",
    };
    expect(nukoNewToolNotices(shown, [problem])).toEqual([problem]);
    expect(nukoNewToolNotices(shown, [problem])).toEqual([]);
    const changed = { ...problem, state: "cantRun" as const, detail: "Can't run on Pi." };
    expect(nukoNewToolNotices(shown, [changed])).toEqual([changed]);
    // Fixed, then broken again: the line comes back.
    expect(nukoNewToolNotices(shown, [])).toEqual([]);
    expect(nukoNewToolNotices(shown, [changed])).toEqual([changed]);
  });
});

describe("reading a project's files", () => {
  it("names a skill from its frontmatter, else its folder", () => {
    expect(
      nukoSkillHeader("seed", "---\nname: seed-db\ndescription: Seeds it.\n---\nBody"),
    ).toEqual({
      name: "seed-db",
      description: "Seeds it.",
      userInvokedOnly: false,
      claudeOnlySettings: false,
    });
    expect(nukoSkillHeader("plain", "No frontmatter")).toEqual({
      name: "plain",
      description: undefined,
      userInvokedOnly: false,
      claudeOnlySettings: false,
    });
    expect(
      nukoSkillHeader("go", "---\ndisable-model-invocation: true\nallowed-tools: Bash\n---\n"),
    ).toMatchObject({ userInvokedOnly: true, claudeOnlySettings: true });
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
      leftOut: [],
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

  it("keeps a server left out after failed starts out, though Nuko's settings enable it", () => {
    const github = {
      enabled: true,
      transport: { type: "stdio" as const, command: "gh-mcp", args: [], env: [] },
    };
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "github", from: { kind: "nuko" } }] },
      inventory({
        nukoServers: { github },
        serverReports: new Map([
          [
            "github",
            { status: "failed", error: "boom", failedStarts: NUKO_SERVER_FAILED_STARTS_MAX },
          ],
        ]),
      }),
    );
    const merged = nukoMergeBotSessionTools(
      { servers: [{ name: "github", transport: github.transport }], disabledSkills: [] },
      resolved,
    );
    expect(merged.servers).toEqual([]);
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

describe("a name picked from this machine, after a switch of provider", () => {
  const claudeOnly = new Map([
    [
      "notes",
      {
        provider: "Claude",
        transport: {
          type: "stdio" as const,
          command: "notes-mcp",
          args: ["--stdio"],
          env: [{ name: "NOTES_TOKEN", value: "${NOTES_TOKEN}", sensitive: false }],
        },
      },
    ],
    [
      "sentry",
      {
        provider: "Claude",
        transport: { type: "http" as const, url: "https://mcp.sentry.dev/mcp", headers: [] },
      },
    ],
  ]);
  const picked: NukoBotTools = {
    mcpServers: [
      { name: "notes", from: { kind: "machine" } },
      { name: "sentry", from: { kind: "machine" } },
    ],
    secrets: ["NOTES_TOKEN"],
  };

  it("adds a server only Claude's config defines to a Codex session, secret filled in", () => {
    const resolved = nukoResolveBotTools(
      picked,
      inventory({
        driver: "codex",
        machineServers: [],
        otherMachineServers: claudeOnly,
        secrets: new Map([["NOTES_TOKEN", { value: "notes-secret-value" }]]),
      }),
    );
    expect(resolved.refusal).toBeNull();
    expect(resolved.servers).toEqual([
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          env: [{ name: "NOTES_TOKEN", value: "notes-secret-value", sensitive: false }],
        },
      },
      {
        name: "sentry",
        transport: { type: "http", url: "https://mcp.sentry.dev/mcp", headers: [] },
      },
    ]);
    const details = resolved.checks.map((check) => check.detail).join("\n");
    expect(details).toContain("Added from Claude's config on this machine.");
    // A server with no token in its config may sign in through a browser, which stays there.
    expect(details).toContain("that sign-in stays with Claude");
    expect(details).not.toContain("notes-secret-value");
  });

  it("adds a server only Codex's config defines to a Claude session", () => {
    const codexOnly = nukoCodexConfigServers(
      [
        "[mcp_servers.notes]",
        'command = "notes-mcp"',
        'env_vars = ["NOTES_TOKEN"]',
        "[mcp_servers.linear]",
        'url = "https://mcp.linear.app/mcp"',
        'bearer_token_env_var = "LINEAR_TOKEN"',
      ].join("\n"),
    );
    const resolved = nukoResolveBotTools(
      {
        mcpServers: [
          { name: "notes", from: { kind: "machine" } },
          { name: "linear", from: { kind: "machine" } },
        ],
        secrets: ["NOTES_TOKEN", "LINEAR_TOKEN"],
      },
      inventory({
        machineServers: [],
        otherMachineServers: new Map(
          [...(codexOnly ?? [])].map(([name, transport]) => [
            name,
            { provider: "Codex", transport },
          ]),
        ),
        secrets: new Map([
          ["NOTES_TOKEN", { value: "notes-secret-value" }],
          ["LINEAR_TOKEN", { value: "lin-secret-value" }],
        ]),
      }),
    );
    expect(resolved.refusal).toBeNull();
    expect(resolved.servers.map((server) => server.transport)).toEqual([
      {
        type: "stdio",
        command: "notes-mcp",
        args: [],
        env: [{ name: "NOTES_TOKEN", value: "notes-secret-value", sensitive: false }],
      },
      {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: [{ name: "Authorization", value: "Bearer lin-secret-value", sensitive: false }],
      },
    ]);
  });

  it("refuses a carried server that puts a variable in its command or arguments", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "keyed", from: { kind: "machine" } }] },
      inventory({
        machineServers: [],
        otherMachineServers: new Map([
          [
            "keyed",
            {
              provider: "Claude",
              transport: { type: "stdio", command: "srv", args: ["--key", "${API_KEY}"], env: [] },
            },
          ],
        ]),
        environment: () => "env-secret-value",
      }),
    );
    expect(resolved.servers).toEqual([]);
    expect(resolved.refusal).toContain("only in headers or env values");
    expect(resolved.refusal).not.toContain("env-secret-value");
  });

  it("fills a carried server's variable from the instance that defines it", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "notes", from: { kind: "machine" } }] },
      inventory({
        machineServers: [],
        otherMachineServers: new Map([
          [
            "notes",
            { ...claudeOnly.get("notes")!, environment: { NOTES_TOKEN: "instance-value" } },
          ],
        ]),
      }),
    );
    expect(resolved.refusal).toBeNull();
    expect(resolved.servers[0]?.transport).toMatchObject({
      env: [{ name: "NOTES_TOKEN", value: "instance-value" }],
    });
  });

  it("leaves a server the session's own provider has to that provider", () => {
    const resolved = nukoResolveBotTools(
      { mcpServers: [{ name: "notes", from: { kind: "machine" } }] },
      inventory({ machineServers: ["notes"], otherMachineServers: claudeOnly }),
    );
    expect(resolved.servers).toEqual([]);
    expect(resolved.checks[0]?.detail).toContain("this machine's provider config");
  });

  it("hands a skill from another provider's folder to Claude, and lists each name once", () => {
    const other = {
      name: "triage",
      folder: "triage",
      path: "/home/user/.agents/skills/triage",
      provider: "Codex",
    };
    const resolved = nukoResolveBotTools(
      { skills: [{ name: "triage", from: { kind: "machine" } }] },
      inventory({ otherMachineSkills: [other] }),
    );
    expect(resolved.skillLinks).toEqual([
      {
        folder: "triage",
        target: "/home/user/.agents/skills/triage",
        name: "triage",
        from: { kind: "machine" },
      },
    ]);
    expect(resolved.checks[0]?.detail).toBe("Loaded from Codex's skills on this machine.");
    const choices = nukoBotToolChoices(
      inventory({
        otherMachineSkills: [other, { ...other, name: "land" }],
        otherMachineServers: claudeOnly,
      }),
    );
    expect(choices.skills.filter((skill) => skill.name === "land")).toHaveLength(1);
    expect(choices.mcpServers.map((server) => server.name)).toEqual([
      "firecrawl",
      "github",
      "linear",
      "notes",
      "sentry",
    ]);
  });
});

it("reads Codex's MCP servers, less the disabled ones, as Nuko transports", () => {
  const toml = [
    'model = "x"',
    "[mcp_servers.linear]",
    'url = "https://mcp.linear.app/mcp"',
    "enabled = false",
    "[mcp_servers.linear.env]",
    'A = "1"',
    '[mcp_servers."github-mcp"]',
    'command = "gh"',
    'args = ["mcp"]',
    'env = { GH_HOST = "github.com" }',
    "[mcp_servers.figma]",
    'url = "https://mcp.figma.com/mcp"',
    'http_headers = { "X-Region" = "us" }',
    'env_http_headers = { "X-Key" = "FIGMA_KEY" }',
    "[mcp_servers.helper]",
    'url = "https://x/mcp"',
    'http_headers_helper = "print-headers"',
    "[profiles.fast]",
    "enabled = false",
  ].join("\n");
  const servers = nukoCodexConfigServers(toml)!;
  expect([...servers.keys()]).toEqual(["github-mcp", "figma", "helper"]);
  expect(servers.get("github-mcp")).toEqual({
    type: "stdio",
    command: "gh",
    args: ["mcp"],
    env: [{ name: "GH_HOST", value: "github.com", sensitive: false }],
  });
  expect(servers.get("figma")).toEqual({
    type: "http",
    url: "https://mcp.figma.com/mcp",
    headers: [
      { name: "X-Region", value: "us", sensitive: false },
      { name: "X-Key", value: "${FIGMA_KEY}", sensitive: false },
    ],
  });
  expect(servers.get("helper")).toHaveProperty("unsupported");
  expect(
    nukoCodexConfigServers('[mcp_servers.gh]\ncommand = "gh"\nenabled_tools = ["read"]')?.get("gh"),
  ).toHaveProperty("unsupported");
  // A file that does not parse may name any server.
  expect(nukoCodexConfigServers("not = [toml")).toBeNull();
  expect(nukoJsonConfigServers('{"mcpServers": {')).toBeNull();
  expect(
    nukoJsonConfigServers('{"mcpServers":{"x":{"type":"streamable-http","url":"https://x/mcp"}}}'),
  ).toEqual(new Map([["x", { type: "http", url: "https://x/mcp", headers: [] }]]));
  expect(
    nukoJsonConfigServers('{"mcpServers":{"z":{"command":"z","enabledTools":["read"]}}}')?.get("z"),
  ).toHaveProperty("unsupported");
  expect(
    nukoJsonConfigServers('{"mcpServers":{"w":{"command":"node","cwd":"/tools"}}}')?.get("w"),
  ).toHaveProperty("unsupported");
  expect(
    nukoJsonConfigServers(
      '{"mcpServers":{"g":{"type":"http","url":"https://g/mcp","oauth":{"clientId":"c"}}}}',
    )?.get("g"),
  ).toHaveProperty("unsupported");
  expect(
    nukoCodexConfigServers(
      '[mcp_servers.g]\nurl = "https://g/mcp"\n[mcp_servers.g.oauth]\nclient_id = "c"',
    )?.get("g"),
  ).toHaveProperty("unsupported");
  // Cursor's mcp.json may hold comments and trailing commas.
  expect([
    ...nukoJsonConfigServers(
      '{\n  // mine\n  "mcpServers": { "y": { "command": "y" }, },\n}',
    )!.keys(),
  ]).toEqual(["y"]);
});

it.effect("names a skill by its folder where the provider does (Cursor, OpenCode)", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectory({ prefix: "nuko-skills-" });
    yield* fs.makeDirectory(path.join(root, "review"));
    yield* fs.writeFileString(
      path.join(root, "review", "SKILL.md"),
      "---\nname: Review changes\n---\nBody",
    );
    expect((yield* nukoSkillFolders([root])).skills.map((skill) => skill.name)).toEqual([
      "Review changes",
    ]);
    expect((yield* nukoSkillFolders([root], true)).skills.map((skill) => skill.name)).toEqual([
      "review",
    ]);
    yield* fs.remove(root, { recursive: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "counts a symlink loop as unreadable, and a stray file in a skills folder as nothing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectory({ prefix: "nuko-loop-" });
      const skills = path.join(root, "skills");
      yield* fs.makeDirectory(path.join(skills, "ok"), { recursive: true });
      yield* fs.writeFileString(path.join(skills, "ok", "SKILL.md"), "---\nname: ok\n---\n");
      yield* fs.writeFileString(path.join(skills, "README.md"), "Notes");
      const loop = path.join(root, "loop");
      yield* fs.symlink(loop, loop);
      const found = yield* nukoSkillFolders([skills, loop]);
      expect(found.skills.map((skill) => skill.name)).toEqual(["ok"]);
      expect(found.unreadable).toEqual([loop]);
      // A .mcp.json that loops can't be read either, so the project's servers are unknown.
      const project = path.join(root, "project");
      yield* fs.makeDirectory(project);
      yield* fs.symlink(path.join(project, ".mcp.json"), path.join(project, ".mcp.json"));
      const read = yield* nukoProjectInventory(
        { projectId: "p", title: "acme/p", workspaceRoot: project } as never,
        undefined,
      );
      expect(read?.unreadable).toEqual([{ kind: "mcpServer", what: "project acme/p's .mcp.json" }]);
      yield* fs.remove(root, { recursive: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

// Root reads through any mode, so the folders below are only unreadable to another user.
it.effect.skipIf(process.getuid?.() === 0)(
  "reports each skill folder, SKILL.md and project file that is there but can't be read",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectory({ prefix: "nuko-unreadable-" });
      const locked = path.join(root, "locked");
      yield* fs.makeDirectory(locked);
      const open = path.join(root, "open");
      for (const name of ["ok", "hidden"]) {
        yield* fs.makeDirectory(path.join(open, name), { recursive: true });
        yield* fs.writeFileString(path.join(open, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
      }
      const project = path.join(root, "project");
      yield* fs.makeDirectory(path.join(project, ".claude"), { recursive: true });
      yield* fs.symlink(locked, path.join(project, ".claude", "skills"));
      yield* fs.writeFileString(path.join(project, ".mcp.json"), "{ not json");
      yield* fs.chmod(locked, 0o000);
      yield* fs.chmod(path.join(open, "hidden", "SKILL.md"), 0o000);
      const found = yield* nukoSkillFolders([locked, open, path.join(root, "missing")]).pipe(
        Effect.ensuring(fs.chmod(locked, 0o755).pipe(Effect.ignore)),
      );
      expect(found.skills.map((skill) => skill.name)).toEqual(["ok"]);
      expect(found.unreadable).toEqual([locked, path.join(open, "hidden", "SKILL.md")]);
      yield* fs.chmod(locked, 0o000);
      const read = yield* nukoProjectInventory(
        { projectId: "p", title: "acme/p", workspaceRoot: project } as never,
        undefined,
      ).pipe(Effect.ensuring(fs.chmod(locked, 0o755).pipe(Effect.ignore)));
      expect(read?.unreadable).toEqual([
        { kind: "skill", what: "project acme/p's .claude/skills" },
        { kind: "mcpServer", what: "project acme/p's .mcp.json" },
      ]);
      yield* fs.chmod(path.join(open, "hidden", "SKILL.md"), 0o644);
      yield* fs.remove(root, { recursive: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

describe("reading a carried skill", () => {
  it.effect("returns its text and files, and never reads through a link out of its folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix: "nuko-skill-" }));
      const skill = path.join(root, "release");
      yield* fs.makeDirectory(path.join(skill, "scripts"), { recursive: true });
      yield* fs.writeFileString(path.join(skill, "SKILL.md"), "---\nname: release\n---\nRun it.");
      yield* fs.writeFileString(path.join(skill, "scripts", "go.sh"), "echo go");
      yield* fs.writeFileString(path.join(root, "secret.txt"), "outside");
      yield* fs.symlink(root, path.join(skill, "parent"));
      const read = yield* nukoReadSkillFolder(skill);
      expect(read.text).toContain("Run it.");
      expect(read.files).toEqual([path.join(skill, "scripts", "go.sh")]);

      const linked = path.join(root, "linked");
      yield* fs.makeDirectory(linked);
      yield* fs.symlink(path.join(root, "secret.txt"), path.join(linked, "SKILL.md"));
      const refused = yield* nukoReadSkillFolder(linked).pipe(Effect.flip);
      expect(String(refused)).toContain("outside its folder");
      // Discovery keeps it for Claude, which follows the link, and marks it so Nuko won't carry it.
      const found = (yield* nukoSkillFolders([root])).skills;
      expect(found.map((skill) => [skill.folder, skill.linkedOutside === true])).toEqual([
        ["linked", true],
        ["release", false],
      ]);
      const onCodex = nukoResolveBotTools(
        { skills: [{ name: "linked", from: { kind: "machine" } }] },
        inventory({
          driver: "codex",
          otherMachineSkills: found.map((skill) => ({ ...skill, provider: "Claude" })),
        }),
      );
      expect(onCodex.carriedSkills).toEqual([]);
      expect(onCodex.refusal).toContain("links outside its folder");
      yield* fs.remove(root, { recursive: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
