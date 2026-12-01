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
const scanSkillRoot = Effect.fn("Nuko.scanSkillRoot")(function* (root: string) {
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
    skills.push({ ...header, folder, path: skillPath });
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
  if (typeof record.url === "string" && (type === undefined || type === "http"))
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
    skills.push(...(yield* scanSkillRoot(path.join(root, folder))));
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

/** The `[mcp_servers.<name>]` tables in a Codex `config.toml`, less those set `enabled = false`. */
export function nukoCodexEnabledServers(toml: string): ReadonlyArray<string> {
  const enabled = new Map<string, boolean>();
  let current: string | undefined;
  for (const line of toml.split(/\r?\n/u)) {
    const table = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/u.exec(line);
    if (table !== null) {
      const server = /^mcp_servers\.(?:"([^"]+)"|([\w-]+))$/u.exec(table[1]!.trim());
      current = server === null ? undefined : (server[1] ?? server[2]!);
      if (current !== undefined && !enabled.has(current)) enabled.set(current, true);
      continue;
    }
    if (current !== undefined && /^\s*enabled\s*=\s*false\b/u.test(line))
      enabled.set(current, false);
  }
  return [...enabled].flatMap(([name, on]) => (on ? [name] : [])).toSorted();
}

/** MCP server names in the provider's own config on this machine, which every session gets. */
export const nukoMachineServers = Effect.fn("Nuko.machineServers")(function* (
  driver: string | null,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = environment.HOME ?? "";
  if (driver === "claudeAgent") {
    const file = path.join(environment.CLAUDE_CONFIG_DIR ?? home, ".claude.json");
    const contents = yield* fileSystem.readFileString(file).pipe(Effect.option);
    if (Option.isNone(contents)) return [];
    const parsed = Option.getOrUndefined(decodeJson(contents.value));
    const servers =
      parsed !== null && typeof parsed === "object"
        ? (parsed as { mcpServers?: unknown }).mcpServers
        : undefined;
    return servers !== null && typeof servers === "object" ? Object.keys(servers).toSorted() : [];
  }
  if (driver === "codex") {
    const file = path.join(environment.CODEX_HOME ?? path.join(home, ".codex"), "config.toml");
    const contents = yield* fileSystem.readFileString(file).pipe(Effect.option);
    if (Option.isNone(contents)) return [];
    return nukoCodexEnabledServers(contents.value);
  }
  return [];
});

/**
 * Skills the provider loads from its own folders on this machine. The provider's startup scan
 * also lists plugin skills, but it is empty while that scan fails, so the folders are read too.
 */
export const nukoMachineSkillFolders = Effect.fn("Nuko.machineSkillFolders")(function* (
  driver: string | null,
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const home = environment.HOME ?? "";
  const roots =
    driver === "claudeAgent"
      ? [path.join(environment.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"), "skills")]
      : driver === "codex"
        ? [path.join(home, ".agents", "skills"), "/etc/codex/skills"]
        : [];
  const skills: NukoFoundSkill[] = [];
  for (const root of roots) skills.push(...(yield* scanSkillRoot(root)));
  return skills;
});
