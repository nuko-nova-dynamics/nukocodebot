import type { McpServerTransport, McpServerVariable } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import type * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ReadOutcome from "../readOutcome.ts";
import type { NukoFoundSkill, NukoProjectInventory } from "./resolve.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Frontmatter keys only Claude Code acts on (code.claude.com/docs/en/skills). */
const CLAUDE_ONLY_KEYS = [
  "allowed-tools",
  "disallowed-tools",
  "model",
  "effort",
  "context",
  "agent",
  "hooks",
  "paths",
  "shell",
];

/**
 * A `SKILL.md`'s name and description, the folder's name when its frontmatter has none, and
 * whether it is for the user to start only or carries settings only Claude applies.
 */
export function nukoSkillHeader(folder: string, contents: string) {
  const match = FRONTMATTER.exec(contents);
  let name = folder;
  let description: string | undefined;
  let userInvokedOnly = false;
  let claudeOnlySettings = false;
  if (match !== null) {
    try {
      const parsed: unknown = parseYaml(match[1] ?? "");
      if (parsed !== null && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        if (typeof record.name === "string" && record.name.trim() !== "") name = record.name.trim();
        if (typeof record.description === "string" && record.description.trim() !== "")
          description = record.description.trim();
        userInvokedOnly = record["disable-model-invocation"] === true;
        claudeOnlySettings = CLAUDE_ONLY_KEYS.some((key) => key in record);
      }
    } catch {
      // Claude repairs some invalid YAML; the folder name is still the skill's name then.
    }
  }
  return { name, description, userInvokedOnly, claudeOnlySettings };
}

/** Codex's `agents/openai.yaml` for a skill: present, and whether it forbids implicit use. */
function codexSkillSettings(contents: string) {
  try {
    const parsed = asRecord(parseYaml(contents));
    return { implicit: asRecord(parsed?.policy)?.allow_implicit_invocation !== false };
  } catch {
    return { implicit: true };
  }
}

/**
 * Skill folders under `root`, each holding a `SKILL.md`. Symlinked folders count. `unreadable`
 * lists the folder or `SKILL.md` files that are there but can't be read, which may hold any name.
 */
const scanSkillRoot = Effect.fn("Nuko.scanSkillRoot")(function* (
  root: string,
  namedByFolder: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unreadable: string[] = [];
  const skills: NukoFoundSkill[] = [];
  const entries = yield* ReadOutcome.fromNotFound(
    fileSystem.readDirectory(root),
    ReadOutcome.isFsAbsent,
  );
  if (entries._tag === "unreadable") return { skills, unreadable: [root] };
  if (entries._tag === "absent") return { skills, unreadable };
  for (const folder of entries.value.toSorted()) {
    if (folder.startsWith(".")) continue;
    const skillPath = path.join(root, folder);
    // Claude follows a SKILL.md linked from elsewhere; Nuko carries only one inside its folder.
    const inside = yield* Effect.all([
      fileSystem.realPath(skillPath),
      fileSystem.realPath(path.join(skillPath, "SKILL.md")),
    ]).pipe(
      Effect.map(([real, file]) => path.dirname(file) === real),
      Effect.orElseSucceed(() => false),
    );
    const skillFile = path.join(skillPath, "SKILL.md");
    const contents = yield* ReadOutcome.fromNotFound(
      fileSystem.readFileString(skillFile),
      ReadOutcome.isFsAbsent,
    );
    if (contents._tag === "unreadable") unreadable.push(skillFile);
    if (contents._tag !== "present") continue;
    const header = nukoSkillHeader(folder, contents.value);
    const codex = yield* fileSystem
      .readFileString(path.join(skillPath, "agents", "openai.yaml"))
      .pipe(Effect.option, Effect.map(Option.map(codexSkillSettings)));
    skills.push({
      ...header,
      ...(namedByFolder ? { name: folder } : {}),
      folder,
      path: skillPath,
      ...(Option.isSome(codex) ? { codexOnlySettings: true } : {}),
      ...(inside ? {} : { linkedOutside: true }),
      userInvokedOnly: header.userInvokedOnly || (Option.isSome(codex) && !codex.value.implicit),
    });
  }
  return { skills, unreadable };
});

const variables = (record: unknown): McpServerVariable[] =>
  record !== null && typeof record === "object"
    ? Object.entries(record as Record<string, unknown>).flatMap(([name, value]) =>
        typeof value === "string" ? [{ name, value, sensitive: false }] : [],
      )
    : [];

/** One `.mcp.json` entry as Nuko's transport, or why Nuko can't run it. */
export function nukoMcpJsonTransport(
  entry: unknown,
): McpServerTransport | { readonly unsupported: string } {
  if (entry === null || typeof entry !== "object")
    return { unsupported: "Its entry in .mcp.json is not an object." };
  const record = entry as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : undefined;
  if (typeof record.command === "string" && (type === undefined || type === "stdio")) {
    return {
      type: "stdio",
      command: record.command,
      args: Array.isArray(record.args)
        ? record.args.filter((arg): arg is string => typeof arg === "string")
        : [],
      env: variables(record.env),
    };
  }
  if (
    typeof record.url === "string" &&
    (type === undefined || type === "http" || type === "streamable-http")
  )
    return { type: "http", url: record.url, headers: variables(record.headers) };
  return {
    unsupported:
      type === "sse"
        ? "It uses the old SSE transport, which Nuko doesn't pass to sessions. Use its HTTP URL."
        : "Its entry in .mcp.json has neither a command nor an HTTP URL.",
  };
}

/**
 * A project's stdio server with each relative path that names a file in the project made absolute,
 * since a Bot may run it from another folder. Other words, flags and `${NAME}` stay as written.
 */
export function nukoRelocateStdio(
  transport: McpServerTransport,
  existsInRoot: (relative: string) => string | undefined,
): McpServerTransport {
  if (transport.type !== "stdio") return transport;
  const relocate = (value: string) =>
    value.startsWith("/") || value.startsWith("-") || value.includes("${") || /\s/u.test(value)
      ? value
      : (existsInRoot(value) ?? value);
  return { ...transport, command: relocate(transport.command), args: transport.args.map(relocate) };
}

/** A project's `.mcp.json` entries: none when the file is missing, null when it can't be read. */
const readMcpJsonEntries = Effect.fn("Nuko.readMcpJson")(function* (root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* ReadOutcome.fromNotFound(
    fileSystem.readFileString(path.join(root, ".mcp.json")),
    ReadOutcome.isFsAbsent,
  );
  if (text._tag === "absent") return {};
  if (text._tag === "unreadable") return null;
  const parsed = decodeJson(text.value);
  if (Option.isNone(parsed)) return null;
  const entries =
    parsed.value !== null && typeof parsed.value === "object"
      ? (parsed.value as { mcpServers?: unknown }).mcpServers
      : undefined;
  return entries !== null && typeof entries === "object"
    ? (entries as Record<string, unknown>)
    : {};
});

/** Every server name in a project's `.mcp.json`; null when the file is there but can't be read. */
export const nukoMcpJsonServerNames = (root: string) =>
  readMcpJsonEntries(root).pipe(
    Effect.map((entries) => (entries === null ? null : Object.keys(entries))),
  );

/**
 * What one project holds for Bots: its skill folders and the servers it defines, and the parts of
 * it that are there but can't be read. Null when its folder is gone; fails when it can't be read.
 */
export const nukoProjectInventory = Effect.fn("Nuko.projectInventory")(function* (
  project: ProjectStore.ProjectRow,
  settings: ServerSettings | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = project.workspaceRoot;
  const present = yield* fileSystem.stat(root).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.catchIf(ReadOutcome.isFsAbsent, () => Effect.succeed(false)),
  );
  if (!present) return null;
  const unreadable: Array<{ readonly kind: "skill" | "mcpServer"; readonly what: string }> = [];
  const named = (where: string) => `project ${project.title}'s ${path.relative(root, where)}`;
  const skills: NukoFoundSkill[] = [];
  for (const folder of [".claude/skills", ".agents/skills"]) {
    // Both copies stay: each provider reads only its own folder.
    const scanned = yield* scanSkillRoot(path.join(root, folder), false);
    skills.push(...scanned.skills);
    for (const where of scanned.unreadable) unreadable.push({ kind: "skill", what: named(where) });
  }
  const servers = new Map<string, McpServerTransport | { readonly unsupported: string }>();
  // A missing file names no servers; one Nuko can't read or parse may name any.
  const entries = yield* readMcpJsonEntries(root);
  if (entries === null)
    unreadable.push({ kind: "mcpServer", what: named(path.join(root, ".mcp.json")) });
  for (const [name, entry] of Object.entries(entries ?? {}))
    servers.set(name, nukoMcpJsonTransport(entry));
  const mcpJsonServers = entries === null ? null : Object.keys(entries);
  // Nuko's own project settings win over the file, as they do for the project's threads.
  const own = settings?.projectSettingsOverrides[project.projectId as ProjectId]?.mcpServers ?? {};
  for (const [name, entry] of Object.entries(own)) {
    if (entry.transport !== undefined) servers.set(name, entry.transport);
  }
  // Paths are checked once per project, so a lookup costs one stat per word that might be a path.
  const relative = new Map<string, string | undefined>();
  for (const transport of servers.values()) {
    if ("unsupported" in transport || transport.type !== "stdio") continue;
    for (const word of [transport.command, ...transport.args]) {
      if (relative.has(word) || word.startsWith("/") || word.startsWith("-") || word.includes("${"))
        continue;
      const candidate = path.join(root, word);
      relative.set(
        word,
        candidate.startsWith(root) &&
          (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
          ? candidate
          : undefined,
      );
    }
  }
  for (const [name, transport] of servers) {
    if (!("unsupported" in transport))
      servers.set(
        name,
        nukoRelocateStdio(transport, (word) => relative.get(word)),
      );
  }
  return {
    title: project.title,
    root,
    skills,
    servers,
    mcpJsonServers,
    unreadable,
  } satisfies NukoProjectInventory & { readonly unreadable: typeof unreadable };
});

/** The skills in a project's folders, which a Bot with it as home gets by itself. */
export const nukoProjectSkills = Effect.fn("Nuko.projectSkills")(function* (root: string) {
  const path = yield* Path.Path;
  const skills: NukoFoundSkill[] = [];
  for (const folder of [".claude/skills", ".agents/skills"])
    skills.push(...(yield* scanSkillRoot(path.join(root, folder), false)).skills);
  return skills;
});

type ConfigServers = Map<string, McpServerTransport | { readonly unsupported: string }>;

/**
 * `mcpServers` in a JSON config (Claude's `~/.claude.json`, Cursor's `mcp.json`, which may hold
 * comments); null when it does not parse, since it may then name any server.
 */
export function nukoJsonConfigServers(json: string): ConfigServers | null {
  const servers: ConfigServers = new Map();
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(json, errors, { allowTrailingComma: true });
  if (errors.length > 0 || asRecord(parsed) === undefined) return null;
  const entries = asRecord(asRecord(parsed)?.mcpServers);
  for (const [name, entry] of Object.entries(entries ?? {})) {
    const record = asRecord(entry);
    servers.set(
      name,
      record !== undefined &&
        ["enabledTools", "disabledTools", "enabled_tools", "disabled_tools"].some(
          (key) => key in record,
        )
        ? {
            unsupported:
              "It limits its tools in its provider's config, which only that provider applies.",
          }
        : record !== undefined && ("cwd" in record || "envFile" in record || "oauth" in record)
          ? {
              unsupported:
                "It sets a working folder, an env file or its own OAuth client in its provider's config, which only that provider uses.",
            }
          : nukoMcpJsonTransport(entry),
    );
  }
  return servers;
}

/**
 * The `[mcp_servers.<name>]` tables in a Codex `config.toml`, less those set `enabled = false`.
 * Names Codex reads from its own environment become `${NAME}`, filled in where Nuko adds them.
 */
export function nukoCodexConfigServers(toml: string): ConfigServers | null {
  const servers: ConfigServers = new Map();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(parseToml(toml));
  } catch {
    return null;
  }
  const reference = (name: string) => `\${${name}}`;
  for (const [name, value] of Object.entries(asRecord(parsed?.mcp_servers) ?? {})) {
    const entry = asRecord(value);
    if (entry === undefined || entry.enabled === false) continue;
    if (entry.enabled_tools !== undefined || entry.disabled_tools !== undefined) {
      servers.set(name, {
        unsupported: "It limits its tools in Codex's config, which only Codex applies.",
      });
      continue;
    }
    if (asRecord(entry.oauth)?.client_id !== undefined) {
      servers.set(name, {
        unsupported:
          "It signs in with its own OAuth client in Codex's config, which only Codex uses.",
      });
      continue;
    }
    const literal = variables(entry.env);
    if (typeof entry.command === "string") {
      if (typeof entry.cwd === "string") {
        servers.set(name, {
          unsupported: "It sets a working folder (cwd) in Codex's config, which only Codex uses.",
        });
        continue;
      }
      const forwarded = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap((item) => {
        const record = asRecord(item);
        const variable = typeof item === "string" ? item : record?.name;
        // `source = "remote"` reads a remote executor's environment, which Nuko does not have.
        return typeof variable === "string" && record?.source !== "remote"
          ? [{ name: variable, value: reference(variable), sensitive: false }]
          : [];
      });
      servers.set(name, {
        type: "stdio",
        command: entry.command,
        args: Array.isArray(entry.args)
          ? entry.args.filter((arg): arg is string => typeof arg === "string")
          : [],
        env: [...literal, ...forwarded.filter((v) => !literal.some((l) => l.name === v.name))],
      });
      continue;
    }
    if (typeof entry.url === "string") {
      if (entry.http_headers_helper !== undefined) {
        servers.set(name, {
          unsupported: "It gets its headers from a helper command, which only Codex runs.",
        });
        continue;
      }
      const fromEnvironment = Object.entries(asRecord(entry.env_http_headers) ?? {}).flatMap(
        ([header, variable]) =>
          typeof variable === "string"
            ? [{ name: header, value: reference(variable), sensitive: false }]
            : [],
      );
      const bearer =
        typeof entry.bearer_token_env_var === "string"
          ? [
              {
                name: "Authorization",
                value: `Bearer ${reference(entry.bearer_token_env_var)}`,
                sensitive: false,
              },
            ]
          : [];
      servers.set(name, {
        type: "http",
        url: entry.url,
        headers: [...variables(entry.http_headers), ...fromEnvironment, ...bearer],
      });
      continue;
    }
    servers.set(name, {
      unsupported: "Its entry in Codex's config has neither a command nor a URL.",
    });
  }
  return servers;
}

/** Providers whose own MCP config Nuko reads. */
const NUKO_CONFIG_PROVIDERS = ["claudeAgent", "codex", "cursor"] as const;

const PROVIDER_LABELS: Record<string, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

type InstanceConfig =
  ServerSettings["providerInstances"][keyof ServerSettings["providerInstances"]];

/**
 * The environment the Bot's provider instance reads its own config with: an instance can have its
 * own Claude config folder or Codex home, set in its settings or its environment variables.
 */
function nukoInstanceEnvironment(
  environment: NodeJS.ProcessEnv,
  osHome: string,
  driver: string | null,
  instance: InstanceConfig | undefined,
): NodeJS.ProcessEnv {
  const out = { ...environment };
  for (const variable of instance?.environment ?? []) {
    if (
      ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"].includes(variable.name) &&
      typeof variable.value === "string" &&
      variable.value.trim() !== ""
    )
      out[variable.name] = expandHomePath(variable.value.trim(), osHome);
  }
  const config = instance?.config;
  const homePath =
    config !== null && typeof config === "object" && "homePath" in config
      ? (config as { homePath?: unknown }).homePath
      : undefined;
  if (typeof homePath === "string" && homePath.trim() !== "") {
    const resolved = expandHomePath(homePath.trim(), osHome);
    if (driver === "claudeAgent") out.CLAUDE_CONFIG_DIR = resolved;
    if (driver === "codex") out.CODEX_HOME = resolved;
  }
  return out;
}

/** Configured provider instances (plus each driver's default) with their resolved config env. */
function nukoOtherProviderInstances(
  baseEnvironment: NodeJS.ProcessEnv,
  osHome: string,
  settings: ServerSettings | undefined,
): ReadonlyArray<{
  readonly label: string;
  readonly env: NodeJS.ProcessEnv;
  readonly driver: string;
  readonly variables: Readonly<Record<string, string>>;
}> {
  const others: Array<{
    readonly label: string;
    readonly env: NodeJS.ProcessEnv;
    readonly driver: string;
    readonly variables: Readonly<Record<string, string>>;
  }> = [];
  for (const otherDriver of [...NUKO_CONFIG_PROVIDERS, "opencode"]) {
    const configured = Object.values(settings?.providerInstances ?? {}).filter(
      (instance) => instance?.driver === otherDriver,
    );
    // Configured instances first: one that reads the default file brings its own variables.
    for (const instance of [...configured, undefined])
      others.push({
        label: PROVIDER_LABELS[otherDriver] ?? otherDriver,
        driver: otherDriver,
        env: nukoInstanceEnvironment(baseEnvironment, osHome, otherDriver, instance),
        variables: Object.fromEntries(
          (instance?.environment ?? []).flatMap((variable) =>
            typeof variable.value === "string" ? [[variable.name, variable.value]] : [],
          ),
        ),
      });
  }
  return others;
}

/**
 * The machine's native and other-provider skills for one session provider instance, honoring
 * configured instances and their `HOME` / config overrides. Shared by session preparation and
 * orchestrator save validation so both see the exact same skill folders.
 */
export const nukoMachineSkillInventory = Effect.fn("Nuko.machineSkillInventory")(function* (input: {
  readonly driver: string | null;
  readonly instanceId: ProviderInstanceId;
  readonly baseEnvironment: NodeJS.ProcessEnv;
  readonly osHome: string;
  readonly settings: ServerSettings | undefined;
  readonly enabledProviderSkills?: ReadonlyArray<{
    readonly name: string;
    readonly description?: string | undefined;
  }>;
}) {
  const path = yield* Path.Path;
  const providerEnvironment = nukoInstanceEnvironment(
    input.baseEnvironment,
    input.osHome,
    input.driver,
    input.settings?.providerInstances?.[input.instanceId],
  );
  // Cursor's docs cover its app, not the SDK sessions Nuko starts: only what its own scan
  // reports counts as loaded there, and Nuko carries the rest.
  const nativeSkills =
    input.driver === "cursor"
      ? { skills: [] as ReadonlyArray<NukoFoundSkill>, unreadable: [] as ReadonlyArray<string> }
      : yield* nukoSkillFolders(
          nukoProviderSkillRoots(input.driver, providerEnvironment, path.join),
          input.driver === "opencode",
        );
  const unreadable: string[] = [...nativeSkills.unreadable];
  const providerSkills = input.enabledProviderSkills ?? [];
  const isNativeSkill = (name: string) =>
    [...providerSkills, ...nativeSkills.skills].some(
      (skill) => skill.name.toLowerCase() === name.toLowerCase(),
    );
  const others = nukoOtherProviderInstances(input.baseEnvironment, input.osHome, input.settings);
  const otherMachineSkills: Array<NukoFoundSkill & { readonly provider: string }> = [];
  for (const other of others) {
    const otherSkills = yield* nukoSkillFolders(
      nukoProviderSkillRoots(other.driver, other.env, path.join),
      other.driver === "cursor" || other.driver === "opencode",
    );
    unreadable.push(...otherSkills.unreadable);
    for (const skill of otherSkills.skills)
      if (
        !isNativeSkill(skill.name) &&
        !otherMachineSkills.some((listed) => listed.name.toLowerCase() === skill.name.toLowerCase())
      )
        otherMachineSkills.push({ ...skill, provider: other.label });
  }
  return {
    providerEnvironment,
    others,
    nativeSkills: nativeSkills.skills,
    otherMachineSkills,
    unreadable,
  };
});

/**
 * The MCP servers one provider's own config gives every session on this machine; null when the
 * file is there but can't be read or parsed.
 */
export const nukoProviderConfigServers = Effect.fn("Nuko.providerConfigServers")(function* (
  driver: string | null,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = nukoProviderConfigFile(driver, environment, path.join);
  if (file === undefined) return new Map() as ConfigServers;
  const parser = driver === "codex" ? nukoCodexConfigServers : nukoJsonConfigServers;
  const read = yield* ReadOutcome.fromNotFound(
    fileSystem.readFileString(file).pipe(Effect.map(parser)),
    ReadOutcome.isFsAbsent,
  );
  return read._tag === "present"
    ? read.value
    : read._tag === "absent"
      ? (new Map() as ConfigServers)
      : null;
});

const OTHER_MACHINE_NUKO_SERVER = /^(?:nuko|t3)-(?!code$)./iu;

export const nukoOtherMachineServerNames = Effect.fn("Nuko.otherMachineServerNames")(
  function* (input: {
    readonly driver: string | null;
    readonly instance: InstanceConfig | undefined;
    readonly baseEnvironment: NodeJS.ProcessEnv;
    readonly osHome: string;
  }) {
    const servers = yield* nukoProviderConfigServers(
      input.driver,
      nukoInstanceEnvironment(input.baseEnvironment, input.osHome, input.driver, input.instance),
    );
    return [...(servers ?? [])].flatMap(([name, transport]) =>
      OTHER_MACHINE_NUKO_SERVER.test(name) && "type" in transport && transport.type === "http"
        ? [name]
        : [],
    );
  },
);

/** The file holding one provider's own MCP config on this machine, for those Nuko reads. */
export function nukoProviderConfigFile(
  driver: string | null,
  environment: NodeJS.ProcessEnv,
  join: (...parts: ReadonlyArray<string>) => string,
): string | undefined {
  const home = environment.HOME ?? "";
  if (driver === "claudeAgent") return join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json");
  if (driver === "codex")
    return join(environment.CODEX_HOME ?? join(home, ".codex"), "config.toml");
  if (driver === "cursor") return join(home, ".cursor", "mcp.json");
  return undefined;
}

/** The home skill folders each provider reads by itself. */
function nukoProviderSkillRoots(
  driver: string | null,
  environment: NodeJS.ProcessEnv,
  join: (...parts: ReadonlyArray<string>) => string,
): ReadonlyArray<string> {
  const home = environment.HOME ?? "";
  const claude = join(environment.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "skills");
  const agents = join(home, ".agents", "skills");
  switch (driver) {
    case "claudeAgent":
      return [claude];
    case "codex":
      return [agents, "/etc/codex/skills"];
    case "opencode":
      return [join(home, ".config", "opencode", "skills"), join(home, ".claude", "skills"), agents];
    case "cursor":
      return [
        join(home, ".cursor", "skills"),
        join(home, ".claude", "skills"),
        join(home, ".codex", "skills"),
        agents,
      ];
    default:
      return [];
  }
}

/**
 * Skills in the given folders, the first folder's copy winning a shared name, and the paths there
 * that can't be read.
 */
export const nukoSkillFolders = Effect.fn("Nuko.skillFolders")(function* (
  roots: ReadonlyArray<string>,
  /** Cursor and OpenCode name a skill by its folder; the frontmatter name is only a label. */
  namedByFolder = false,
) {
  const skills: NukoFoundSkill[] = [];
  const unreadable: string[] = [];
  for (const root of new Set(roots)) {
    const scanned = yield* scanSkillRoot(root, namedByFolder);
    unreadable.push(...scanned.unreadable);
    for (const skill of scanned.skills)
      if (!skills.some((other) => other.name.toLowerCase() === skill.name.toLowerCase()))
        skills.push(skill);
  }
  return { skills, unreadable };
});

export class NukoSkillOutsideFolderError extends Schema.TaggedError<NukoSkillOutsideFolderError>()(
  "NukoSkillOutsideFolderError",
  { message: Schema.String },
) {}

/** How much of a carried skill `t3_bot_skill` returns: its SKILL.md, and paths of other files. */
const SKILL_TEXT_MAX_CHARS = 60_000;
const SKILL_FILES_LISTED = 10;

/**
 * A skill's `SKILL.md` and up to ten other file paths, read fresh. Reads stay inside the skill's
 * own folder: a `SKILL.md` linked from elsewhere fails, and linked folders are not listed.
 */
export const nukoReadSkillFolder = Effect.fn("Nuko.readSkillFolder")(function* (skillPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fileSystem.realPath(skillPath);
  const skillFile = yield* fileSystem.realPath(path.join(folder, "SKILL.md"));
  if (path.dirname(skillFile) !== folder)
    return yield* new NukoSkillOutsideFolderError({
      message: "SKILL.md points outside its folder.",
    });
  const text = yield* fileSystem.readFileString(skillFile);
  const files: string[] = [];
  const folders: Array<readonly [string, number]> = [[folder, 0]];
  while (folders.length > 0 && files.length < SKILL_FILES_LISTED) {
    const [current, depth] = folders.shift()!;
    const entries = yield* fileSystem
      .readDirectory(current)
      .pipe(Effect.orElseSucceed(() => [] as string[]));
    for (const entry of entries.toSorted()) {
      if (files.length >= SKILL_FILES_LISTED) break;
      if (entry.startsWith(".") || entry === "node_modules") continue;
      const full = path.join(current, entry);
      if (Option.isSome(yield* fileSystem.readLink(full).pipe(Effect.option))) continue;
      const info = yield* fileSystem.stat(full).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      if (info.value.type === "Directory") {
        if (depth < 3) folders.push([full, depth + 1]);
      } else if (!(depth === 0 && entry === "SKILL.md")) files.push(full);
    }
  }
  return {
    folder,
    text: text.length > SKILL_TEXT_MAX_CHARS ? text.slice(0, SKILL_TEXT_MAX_CHARS) : text,
    files,
    ...(text.length > SKILL_TEXT_MAX_CHARS ? { truncated: true as const } : {}),
  };
});
