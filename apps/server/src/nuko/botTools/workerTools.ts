import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type NukoBotToolRef,
  NukoBotTools,
  nukoSameToolRef,
} from "@t3tools/contracts/nuko/botTools";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * The entries of its own list a Bot handed each worker when it started it, by kind and source. A
 * worker gets these and nothing else of the Bot's: workers read text from repos and pages that can
 * steer them, and a Bot's servers carry the owner's accounts. Names only; values stay in the vault.
 * Nuko's own table, created here rather than by a numbered migration, like `nuko_routines`.
 */
export const ensureWorkerToolsTable = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS nuko_worker_grants (
      thread_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      tools_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `.pipe(
    Effect.andThen(
      sql`CREATE INDEX IF NOT EXISTS nuko_worker_grants_bot ON nuko_worker_grants (bot_thread_id)`,
    ),
    Effect.asVoid,
  );

const decodeGrant = Schema.decodeUnknownOption(Schema.fromJsonString(NukoBotTools));

const KINDS = { skill: "skills", mcp: "mcpServers", secret: "secrets" } as const;
type Kind = (typeof KINDS)[keyof typeof KINDS];

/** `skill:x`, `mcp:x` or `secret:X` names one kind; a bare name may match any. */
const parseHandedName = (raw: string): { readonly kind?: Kind; readonly name: string } => {
  const name = raw.trim();
  const colon = name.indexOf(":");
  const prefix = name.slice(0, colon);
  return colon > 0 && Object.hasOwn(KINDS, prefix)
    ? { kind: KINDS[prefix as keyof typeof KINDS], name: name.slice(colon + 1).trim() }
    : { name };
};

/** Every name on the Bot's own list, each once, in the list's order. */
const nukoBotToolNames = (tools: NukoBotTools | undefined): ReadonlyArray<string> => [
  ...new Set([
    ...(tools?.skills ?? []).map((ref) => ref.name),
    ...(tools?.mcpServers ?? []).map((ref) => ref.name),
    ...(tools?.secrets ?? []),
  ]),
];

const kindsCarrying = (tools: NukoBotTools | undefined, name: string, kind?: Kind) =>
  (Object.entries(KINDS) as ReadonlyArray<[keyof typeof KINDS, Kind]>).filter(
    ([, listKind]) =>
      (kind === undefined || kind === listKind) &&
      (listKind === "secrets"
        ? (tools?.secrets ?? []).includes(name)
        : (tools?.[listKind] ?? []).some((ref) => ref.name === name)),
  );

/**
 * The entries of the Bot's list the names pick, the names that are not on it, the bare names that
 * are on it as more than one kind, and kind prefixes with no name after them.
 */
export function nukoHandedTools(
  tools: NukoBotTools | undefined,
  names: ReadonlyArray<string>,
): {
  readonly tools: NukoBotTools;
  readonly unknown: ReadonlyArray<string>;
  readonly ambiguous: ReadonlyArray<string>;
  readonly blank: ReadonlyArray<string>;
} {
  const picked: Record<Kind, Set<string>> = {
    skills: new Set(),
    mcpServers: new Set(),
    secrets: new Set(),
  };
  const unknown: Array<string> = [];
  const ambiguous: Array<string> = [];
  const blank: Array<string> = [];
  for (const raw of names) {
    const { kind, name } = parseHandedName(raw);
    if (name === "") {
      if (kind !== undefined) blank.push(raw.trim());
      continue;
    }
    const [only, ...others] = kindsCarrying(tools, name, kind);
    if (only === undefined) unknown.push(raw.trim());
    else if (others.length > 0) ambiguous.push(name);
    else picked[only[1]].add(name);
  }
  const skills = (tools?.skills ?? []).filter((ref) => picked.skills.has(ref.name));
  const mcpServers = (tools?.mcpServers ?? []).filter((ref) => picked.mcpServers.has(ref.name));
  const secrets = (tools?.secrets ?? []).filter((name) => picked.secrets.has(name));
  return {
    tools: {
      ...(skills.length === 0 ? {} : { skills }),
      ...(mcpServers.length === 0 ? {} : { mcpServers }),
      ...(secrets.length === 0 ? {} : { secrets }),
    },
    unknown: [...new Set(unknown)],
    ambiguous: [...new Set(ambiguous)],
    blank: [...new Set(blank)],
  };
}

/** Why the names can't be handed, or null when each picks entries of one kind on the Bot's list. */
export function nukoHandRefusal(
  tools: NukoBotTools | undefined,
  names: ReadonlyArray<string>,
): string | null {
  const { unknown, ambiguous, blank } = nukoHandedTools(tools, names);
  if (blank.length > 0)
    return `${blank.join(", ")} names no skill, MCP server or secret. Write the name after the colon, like mcp:linear. No thread was created.`;
  if (unknown.length > 0) {
    const own = nukoBotToolNames(tools);
    const list = unknown.join(", ");
    return own.length === 0
      ? `You have no skills, MCP servers or secrets of your own to hand a worker, so ${list} can't be handed. No thread was created. Omit botTools.`
      : `${list} ${unknown.length === 1 ? "is" : "are"} not on your own list of skills, MCP servers and secrets, so the worker can't be handed ${unknown.length === 1 ? "it" : "them"}. No thread was created. You can hand: ${own.join(", ")}.`;
  }
  const name = ambiguous[0];
  if (name === undefined) return null;
  const choices = kindsCarrying(tools, name).map(([prefix]) => `${prefix}:${name}`);
  return `${name} is more than one kind on your list. Name the kind: ${choices.join(" or ")}. No thread was created.`;
}

const grantedRefs = (
  own: ReadonlyArray<NukoBotToolRef> | undefined,
  granted: ReadonlyArray<NukoBotToolRef> | undefined,
) => (own ?? []).filter((ref) => (granted ?? []).some((entry) => nukoSameToolRef(ref, entry)));

/**
 * The granted entries still on the Bot's list, matched by kind, name and source, so a dropped entry
 * is gone and a same-named entry added later is not picked up.
 */
export function nukoGrantedTools(
  tools: NukoBotTools | undefined,
  grant: NukoBotTools,
): NukoBotTools {
  const skills = grantedRefs(tools?.skills, grant.skills);
  const mcpServers = grantedRefs(tools?.mcpServers, grant.mcpServers);
  const secrets = (tools?.secrets ?? []).filter((name) => (grant.secrets ?? []).includes(name));
  return {
    ...(skills.length === 0 ? {} : { skills }),
    ...(mcpServers.length === 0 ? {} : { mcpServers }),
    ...(secrets.length === 0 ? {} : { secrets }),
  };
}

/** Replaces what an earlier, failed attempt of the same launch may have left. */
export const saveWorkerTools = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly botThreadId: string;
    readonly tools: NukoBotTools;
    readonly at: string;
  },
) =>
  ensureWorkerToolsTable(sql).pipe(
    Effect.andThen(
      sql`
        INSERT INTO nuko_worker_grants (thread_id, bot_thread_id, tools_json, created_at)
        VALUES (${input.threadId}, ${input.botThreadId}, ${JSON.stringify(input.tools)}, ${input.at})
        ON CONFLICT (thread_id) DO UPDATE SET
          bot_thread_id = excluded.bot_thread_id,
          tools_json = excluded.tools_json,
          created_at = excluded.created_at
      `,
    ),
    Effect.asVoid,
  );

export const forgetWorkerTools = (sql: SqlClient.SqlClient, threadId: string) =>
  ensureWorkerToolsTable(sql).pipe(
    Effect.andThen(sql`DELETE FROM nuko_worker_grants WHERE thread_id = ${threadId}`),
    Effect.asVoid,
  );

export const readWorkerTools = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<{ bot_thread_id: string; tools_json: string }>`
    SELECT bot_thread_id, tools_json FROM nuko_worker_grants WHERE thread_id = ${threadId} LIMIT 1
  `.pipe(
    Effect.map((rows) => {
      const row = rows[0];
      if (row === undefined) return null;
      const tools = decodeGrant(row.tools_json);
      return tools._tag === "None"
        ? null
        : { botThreadId: ThreadId.make(row.bot_thread_id), tools: tools.value };
    }),
  );

/** What each of these workers of the Bot was handed, by name; workers handed nothing are left out. */
export const listWorkerTools = (
  sql: SqlClient.SqlClient,
  botThreadId: string,
  workerThreadIds: ReadonlyArray<string>,
) =>
  workerThreadIds.length === 0
    ? Effect.succeed([])
    : sql<{ thread_id: string; tools_json: string }>`
        SELECT thread_id, tools_json FROM nuko_worker_grants
        WHERE bot_thread_id = ${botThreadId} AND ${sql.in("thread_id", workerThreadIds)}
      `.pipe(
        Effect.map((rows) =>
          rows.flatMap((row) => {
            const tools = decodeGrant(row.tools_json);
            const names = tools._tag === "None" ? [] : nukoBotToolNames(tools.value);
            return names.length === 0 ? [] : [{ threadId: ThreadId.make(row.thread_id), names }];
          }),
        ),
      );
