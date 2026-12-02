import type {
  McpServerTransport,
  McpServerVariable,
  ProjectId,
  ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import type * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type { NukoFoundSkill, NukoProjectInventory } from "./resolve.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** A `SKILL.md`'s name and description; the folder's name when its frontmatter has none. */
export function nukoSkillHeader(folder: string, contents: string) {
  const match = FRONTMATTER.exec(contents);
  let name = folder;
  let description: string | undefined;
  if (match !== null) {
    try {
      const parsed: unknown = parseYaml(match[1] ?? "");
      if (parsed !== null && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        if (typeof record.name === "string" && record.name.trim() !== "") name = record.name.trim();
        if (typeof record.description === "string" && record.description.trim() !== "")
          description = record.description.trim();
      }
    } catch {
      // Claude repairs some invalid YAML; the folder name is still the skill's name then.
    }
  }
  return { name, description };
}

/** Skill folders under `root`, each holding a `SKILL.md`. Symlinked folders count. */
const scanSkillRoot = Effect.fn("Nuko.scanSkillRoot")(function* (
  root: string,
  namedByFolder: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
  const skills: NukoFoundSkill[] = [];
  for (const folder of entries.toSorted()) {
    if (folder.startsWith(".")) continue;
    const skillPath = path.join(root, folder);
    const contents = yield* fileSystem
      .readFileString(path.join(skillPath, "SKILL.md"))
      .pipe(Effect.option);
    if (Option.isNone(contents)) continue;
    const header = nukoSkillHeader(folder, contents.value);
    skills.push({ ...header, ...(namedByFolder ? { name: folder } : {}), folder, path: skillPath });
  }
  return skills;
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

/** What one project holds for Bots: its skill folders and the servers it defines. */
export const nukoProjectInventory = Effect.fn("Nuko.projectInventory")(function* (
  project: ProjectStore.ProjectRow,
  settings: ServerSettings | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = project.workspaceRoot;
  const present = yield* fileSystem.stat(root).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  if (!present) return null;
  const skills: NukoFoundSkill[] = [];
  for (const folder of [".claude/skills", ".agents/skills"]) {
    // Both copies stay: each provider reads only its own folder.
    skills.push(...(yield* scanSkillRoot(path.join(root, folder), false)));
  }
  const servers = new Map<string, McpServerTransport | { readonly unsupported: string }>();
  const mcpJson = yield* fileSystem
    .readFileString(path.join(root, ".mcp.json"))
    .pipe(Effect.option);
  if (Option.isSome(mcpJson)) {
    const parsed = Option.getOrUndefined(decodeJson(mcpJson.value));
    const entries =
      parsed !== null && typeof parsed === "object"
        ? (parsed as { mcpServers?: unknown }).mcpServers
        : undefined;
    if (entries !== null && typeof entries === "object") {
      for (const [name, entry] of Object.entries(entries as Record<string, unknown>))
        servers.set(name, nukoMcpJsonTransport(entry));
    }
  }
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
  } satisfies NukoProjectInventory;
});

type ConfigServers = Map<string, McpServerTransport | { readonly unsupported: string }>;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** `mcpServers` in a JSON config (Claude's `~/.claude.json`, Cursor's `mcp.json`, which may hold comments). */
export function nukoJsonConfigServers(json: string): ConfigServers {
  const servers: ConfigServers = new Map();
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(json, errors, { allowTrailingComma: true });
  const entries = asRecord(asRecord(errors.length === 0 ? parsed : undefined)?.mcpServers);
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
export function nukoCodexConfigServers(toml: string): ConfigServers {
  const servers: ConfigServers = new Map();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(parseToml(toml));
  } catch {
    return servers;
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
export const NUKO_CONFIG_PROVIDERS = ["claudeAgent", "codex", "cursor"] as const;

/** The MCP servers one provider's own config gives every session on this machine. */
export const nukoProviderConfigServers = Effect.fn("Nuko.providerConfigServers")(function* (
  driver: string | null,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = environment.HOME ?? "";
  const read = (file: string) => fileSystem.readFileString(file).pipe(Effect.option);
  if (driver === "claudeAgent") {
    const contents = yield* read(path.join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json"));
    return Option.isNone(contents) ? new Map() : nukoJsonConfigServers(contents.value);
  }
  if (driver === "codex") {
    const contents = yield* read(
      path.join(environment.CODEX_HOME ?? path.join(home, ".codex"), "config.toml"),
    );
    return Option.isNone(contents) ? new Map() : nukoCodexConfigServers(contents.value);
  }
  if (driver === "cursor") {
    const contents = yield* read(path.join(home, ".cursor", "mcp.json"));
    return Option.isNone(contents) ? new Map() : nukoJsonConfigServers(contents.value);
  }
  return new Map() as ConfigServers;
});

/** The home skill folders each provider reads by itself. */
export function nukoProviderSkillRoots(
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

/** Skills in the given folders, the first folder's copy winning a shared name. */
export const nukoSkillFolders = Effect.fn("Nuko.skillFolders")(function* (
  roots: ReadonlyArray<string>,
  /** Cursor and OpenCode name a skill by its folder; the frontmatter name is only a label. */
  namedByFolder = false,
) {
  const skills: NukoFoundSkill[] = [];
  for (const root of new Set(roots))
    for (const skill of yield* scanSkillRoot(root, namedByFolder))
      if (!skills.some((other) => other.name.toLowerCase() === skill.name.toLowerCase()))
        skills.push(skill);
  return skills;
});
