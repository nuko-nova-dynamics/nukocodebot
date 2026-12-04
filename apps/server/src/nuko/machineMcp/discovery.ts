import type { McpServerTransport, ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

import { expandEnvironmentReferences } from "../../mcp/mcpEnvironmentReferences.ts";
import { nukoCodexConfigServers, nukoMcpJsonTransport } from "../botTools/inventory.ts";

/** One MCP server configured on this machine, as a Bot can reach it. */
export interface NukoMachineMcpServer {
  readonly name: string;
  /** Where it is configured, for the Bot to read: "Claude Code", "plugin cdx", "Codex", ... */
  readonly source: string;
  /** Ready to start: `${NAME}` references filled in. Absent when `unsupported` says why. */
  readonly transport?: McpServerTransport;
  /** An HTTP server on the old SSE transport. */
  readonly sse?: true;
  /** The folder a stdio server starts in. */
  readonly cwd?: string;
  readonly unsupported?: string;
}

export interface NukoMachineMcpPlaces {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
  /** Nuko's own settings with their secrets filled in; their enabled servers come first. */
  readonly settings?: ServerSettings | undefined;
}

type Found = {
  readonly name: string;
  readonly source: string;
  readonly entry: McpServerTransport | { readonly unsupported: string };
  readonly sse?: true;
  readonly cwd?: string;
  /** Values only this source defines, such as a plugin's CLAUDE_PLUGIN_ROOT. */
  readonly variables?: Readonly<Record<string, string>>;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const parseJson = (text: string) => {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  return errors.length === 0 ? asRecord(parsed) : undefined;
};

/** Nuko's own T3 servers on other machines: a Bot reaches those through its links instead. */
const isNukoServer = (name: string) => /^t3(?:$|[-_])/iu.test(name);

/** One JSON config entry; unlike a provider session, this client also speaks SSE. */
const jsonEntry = (entry: unknown): Pick<Found, "entry" | "sse"> => {
  const record = asRecord(entry);
  if (record?.type === "sse" && typeof record.url === "string") {
    const headers = asRecord(record.headers) ?? {};
    return {
      entry: {
        type: "http",
        url: record.url,
        headers: Object.entries(headers).flatMap(([name, value]) =>
          typeof value === "string" ? [{ name, value, sensitive: false }] : [],
        ),
      },
      sse: true,
    };
  }
  return { entry: nukoMcpJsonTransport(entry) };
};

const jsonServers = (
  servers: unknown,
  source: string,
  extra: Pick<Found, "cwd" | "variables"> = {},
): Found[] =>
  Object.entries(asRecord(servers) ?? {}).map(([name, entry]) => {
    const record = asRecord(entry);
    const cwd = typeof record?.cwd === "string" ? record.cwd : extra.cwd;
    return {
      name,
      source,
      ...jsonEntry(entry),
      ...(cwd === undefined ? {} : { cwd }),
      ...(extra.variables === undefined ? {} : { variables: extra.variables }),
    };
  });

/** Dotted versions compare part by part; anything else falls back to text order. */
const compareVersions = (left: string, right: string) => {
  const a = left.split(/[.+-]/u);
  const b = right.split(/[.+-]/u);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const x = a[index] ?? "";
    const y = b[index] ?? "";
    const numeric = /^\d+$/u.test(x) && /^\d+$/u.test(y);
    const order = numeric ? Number(x) - Number(y) : x.localeCompare(y);
    if (order !== 0) return order;
  }
  return 0;
};

/**
 * The MCP servers of the Claude Code plugins installed and not turned off, each from its newest
 * installed copy, named as Claude Code names them (`plugin:<plugin>:<server>`).
 */
const pluginServers = Effect.fn("Nuko.machineMcpPluginServers")(function* (claudeDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.option, Effect.map(Option.getOrUndefined));
  const installed = parseJson(
    (yield* read(path.join(claudeDir, "plugins", "installed_plugins.json"))) ?? "",
  );
  const enabled = asRecord(
    parseJson((yield* read(path.join(claudeDir, "settings.json"))) ?? "")?.enabledPlugins,
  );
  const found: Found[] = [];
  for (const [id, value] of Object.entries(asRecord(installed?.plugins) ?? {})) {
    if (enabled?.[id] === false) continue;
    const copies = (Array.isArray(value) ? value : [])
      .map(asRecord)
      .filter((copy): copy is Record<string, unknown> => typeof copy?.installPath === "string")
      .toSorted((a, b) => compareVersions(String(b.version ?? ""), String(a.version ?? "")));
    let root: string | undefined;
    for (const copy of copies) {
      if (
        yield* fileSystem.exists(copy.installPath as string).pipe(Effect.orElseSucceed(() => false))
      ) {
        root = copy.installPath as string;
        break;
      }
    }
    if (root === undefined) continue;
    const plugin = id.split("@")[0]!;
    const manifest = parseJson(
      (yield* read(path.join(root, ".claude-plugin", "plugin.json"))) ?? "",
    );
    // As Claude Code does, the root .mcp.json and the manifest's own servers both count.
    const declared = manifest?.mcpServers;
    const listed = Array.isArray(declared) ? declared : declared === undefined ? [] : [declared];
    const files = [
      ".mcp.json",
      ...listed.filter((file): file is string => typeof file === "string"),
    ].filter(
      (file, index, all) =>
        all.findIndex((other) => path.resolve(root, other) === path.resolve(root, file)) === index,
    );
    const maps: unknown[] = [];
    for (const file of files) {
      const parsed = parseJson((yield* read(path.resolve(root, file))) ?? "");
      if (parsed !== undefined) maps.push(asRecord(parsed.mcpServers) ?? parsed);
    }
    maps.push(...listed.filter((entry) => asRecord(entry) !== undefined));
    const variables = {
      CLAUDE_PLUGIN_ROOT: root,
      CLAUDE_PLUGIN_DATA: path.join(claudeDir, "plugins", "data", id.replace(/[^\w-]/gu, "-")),
    };
    for (const map of maps)
      for (const server of jsonServers(map, `plugin ${plugin}`, { variables }))
        found.push({ ...server, name: `plugin:${plugin}:${server.name}` });
  }
  return found;
});

const desktopConfig = (places: NukoMachineMcpPlaces, join: (...parts: string[]) => string) =>
  places.platform === "darwin"
    ? join(places.home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
    : places.platform === "win32"
      ? join(
          places.environment.APPDATA ?? join(places.home, "AppData", "Roaming"),
          "Claude",
          "claude_desktop_config.json",
        )
      : join(places.home, ".config", "Claude", "claude_desktop_config.json");

/** Every source in order; the first server of a name wins and a different one gets a suffix. */
const findAll = Effect.fn("Nuko.machineMcpFindAll")(function* (places: NukoMachineMcpPlaces) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.option, Effect.map(Option.getOrUndefined));
  const found: Found[] = [];

  for (const [name, server] of Object.entries(places.settings?.mcpServers ?? {}))
    if (server.enabled) found.push({ name, source: "Nuko settings", entry: server.transport });

  const env = places.environment;
  const claudeDir = env.CLAUDE_CONFIG_DIR ?? path.join(places.home, ".claude");
  const claude = parseJson(
    (yield* read(path.join(env.CLAUDE_CONFIG_DIR ?? places.home, ".claude.json"))) ?? "",
  );
  found.push(...jsonServers(claude?.mcpServers, "Claude Code"));
  for (const [folder, project] of Object.entries(asRecord(claude?.projects) ?? {})) {
    const servers = asRecord(asRecord(project)?.mcpServers);
    if (servers === undefined || Object.keys(servers).length === 0) continue;
    if (!(yield* fileSystem.exists(folder).pipe(Effect.orElseSucceed(() => false)))) continue;
    found.push(...jsonServers(servers, `Claude Code project ${folder}`, { cwd: folder }));
  }
  found.push(...(yield* pluginServers(claudeDir)));

  const codex = yield* read(
    path.join(env.CODEX_HOME ?? path.join(places.home, ".codex"), "config.toml"),
  );
  if (codex !== undefined)
    for (const [name, entry] of nukoCodexConfigServers(codex) ?? [])
      found.push({ name, source: "Codex", entry });

  const desktop = parseJson((yield* read(desktopConfig(places, path.join))) ?? "");
  found.push(...jsonServers(desktop?.mcpServers, "Claude desktop"));
  return found;
});

const shapeOf = (found: Found) =>
  JSON.stringify([found.entry, found.cwd ?? null, found.variables ?? null]);

const suffixOf = (source: string, join: Path.Path) =>
  source.startsWith("Claude Code project ")
    ? join.basename(source.slice("Claude Code project ".length))
    : source.toLowerCase().replace(/\s+/gu, "-");

/** The MCP servers configured on this machine, less Nuko's own, each name once. */
export const nukoMachineMcpServers = Effect.fn("Nuko.machineMcpServers")(function* (
  places: NukoMachineMcpPlaces,
) {
  const path = yield* Path.Path;
  const servers = new Map<string, NukoMachineMcpServer>();
  // Each listed name's config, so the same server found twice is listed once.
  const shapes = new Map<string, string>();
  for (const found of yield* findAll(places)) {
    if (isNukoServer(found.name.replace(/^plugin:[^:]+:/u, ""))) continue;
    const shape = shapeOf(found);
    const sameServer = [...shapes].some(
      ([listed, other]) =>
        other === shape && (listed === found.name || listed.startsWith(`${found.name}@`)),
    );
    if (sameServer) continue;
    let name = found.name;
    if (shapes.has(name)) {
      const alias = `${found.name}@${suffixOf(found.source, path)}`;
      name = alias;
      for (let count = 2; shapes.has(name); count++) name = `${alias}-${count}`;
    }
    shapes.set(name, shape);
    const base = {
      name,
      source: found.source,
      ...(found.sse === true ? { sse: true as const } : {}),
      ...(found.cwd === undefined ? {} : { cwd: found.cwd }),
    };
    if ("unsupported" in found.entry) {
      servers.set(name, { ...base, unsupported: found.entry.unsupported });
      continue;
    }
    const lookup = (variable: string) =>
      found.variables?.[variable] ?? places.environment[variable];
    const expanded = expandEnvironmentReferences([{ name, transport: found.entry }], lookup);
    const transport = expanded.servers[0]?.transport;
    servers.set(
      name,
      transport === undefined
        ? {
            ...base,
            unsupported: `It needs ${expanded.missing.join(", ")} set in Nuko's environment on this machine.`,
          }
        : { ...base, transport },
    );
  }
  return [...servers.values()];
});
