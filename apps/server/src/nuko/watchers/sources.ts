import type { McpServerConfig, ScheduledTaskWebhookFilter } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { findFailedWebhookFilter } from "../../scheduledTasks/webhookFilter.ts";

/** `owner/name`, checked before it reaches a command line. */
export const GithubRepoName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/u),
).annotate({ description: "A GitHub repository as owner/name." });

export const WatchSource = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("github"),
    repos: Schema.Array(GithubRepoName).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
  Schema.Struct({ type: Schema.Literal("behest") }),
]);
export type WatchSource = typeof WatchSource.Type;

/** One outside event, as the routine's run receives it. Every string in it came from outside. */
export interface WatchEvent {
  readonly id: string;
  readonly source: WatchSource["type"];
  readonly type: string;
  readonly at: string;
  readonly [field: string]: unknown;
}

/**
 * Where a source stopped reading. GitHub keeps, per repository, the newest `updated_at` read and
 * the ids read at that second, because GitHub's `since` includes that second.
 */
export type WatchCursor =
  | {
      readonly type: "github";
      readonly repos: Readonly<
        Record<string, { readonly since: string; readonly seen: ReadonlyArray<string> }>
      >;
    }
  | { readonly type: "behest"; readonly after: number };

/** What one poll read: events in order, each with the cursor that includes it. */
export interface WatchRead {
  readonly events: ReadonlyArray<{ readonly event: WatchEvent; readonly cursor: WatchCursor }>;
  /** Where to start next time when every event above is consumed. */
  readonly cursor: WatchCursor;
}

export interface WatchCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const TEXT_MAX = 300;
const clip = (value: unknown): unknown => {
  if (typeof value === "string") {
    return value.length <= TEXT_MAX ? value : `${value.slice(0, TEXT_MAX)}…`;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map(clip);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 30)
        .map(([key, inner]) => [key, clip(inner)]),
    );
  }
  return value;
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const GITHUB_PAGE = 50;

/** Issues and pull requests updated in one repository since `since`, oldest first. */
export const githubCommand = (repo: string, since: string): WatchCommand => ({
  command: "gh",
  args: [
    "api",
    "--method",
    "GET",
    `repos/${repo}/issues`,
    "-f",
    "state=all",
    "-f",
    "sort=updated",
    "-f",
    "direction=asc",
    "-f",
    `since=${since}`,
    "-f",
    `per_page=${GITHUB_PAGE}`,
  ],
});

/** GitHub's own timestamp form, to the second. */
const githubTime = (ms: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Math.floor(ms / 1000) * 1000)).replace(".000Z", "Z");

/** A first read starts from now, so a new watcher reports only what happens after it. */
export const githubStart = (repos: ReadonlyArray<string>, nowMs: number): WatchCursor => ({
  type: "github",
  repos: Object.fromEntries(repos.map((repo) => [repo, { since: githubTime(nowMs), seen: [] }])),
});

/** The events in one repository's answer, oldest first, skipping what the cursor already read. */
type GithubCursor = Extract<WatchCursor, { type: "github" }>;

export const readGithub = (cursor: GithubCursor, repo: string, stdout: string): WatchRead => {
  const items = JSON.parse(stdout) as unknown;
  if (!Array.isArray(items)) throw new Error("gh api did not return a list.");
  const start = cursor.repos[repo] ?? { since: githubTime(0), seen: [] };
  let position = start;
  let current: GithubCursor = cursor;
  const events: Array<WatchRead["events"][number]> = [];
  for (const raw of items) {
    const item = record(raw);
    const updatedAt = typeof item.updated_at === "string" ? item.updated_at : null;
    const number = typeof item.number === "number" ? item.number : null;
    if (updatedAt === null || number === null) continue;
    const order = Date.parse(updatedAt) - Date.parse(position.since);
    if (Number.isNaN(order) || order < 0) continue;
    const id = `github:${repo}#${number}@${updatedAt}`;
    if (order === 0 && position.seen.includes(id)) continue;
    position =
      order === 0
        ? { since: updatedAt, seen: [...position.seen, id] }
        : { since: updatedAt, seen: [id] };
    current = { type: "github", repos: { ...current.repos, [repo]: position } };
    const pull = record(item.pull_request);
    const event = clip({
      id,
      source: "github",
      type: item.pull_request === undefined ? "issue" : "pull_request",
      at: updatedAt,
      repo,
      number,
      title: item.title,
      state: item.state,
      ...(typeof pull.merged_at === "string" ? { mergedAt: pull.merged_at } : {}),
      ...(item.draft === true ? { draft: true } : {}),
      author: record(item.user).login,
      labels: Array.isArray(item.labels) ? item.labels.map((label) => record(label).name) : [],
      comments: item.comments,
      url: item.html_url,
    }) as WatchEvent;
    events.push({ event, cursor: current });
  }
  return { events, cursor: current };
};

const BEHEST_PAGE = 100;

/**
 * Passing `--after` keeps the CLI's own stored cursor untouched, so the agent can still poll by
 * hand. `latest` on a first read returns no events and the current cursor.
 */
export const behestCommand = (after: number | "latest"): WatchCommand => ({
  command: "behest",
  args: ["events", "poll", "--after", String(after), "--limit", String(BEHEST_PAGE), "--json"],
});

/** Where the watcher reads Behest over HTTP, and the header it signs in with. */
export interface BehestAccess {
  readonly apiBase: string;
  readonly authorization: string;
}

export const BEHEST_HOST = "atmybehest.com";

/**
 * The Behest MCP server among `servers`, with the agent token it signs in with: the server named
 * `behest`, else one at atmybehest.com. `null` when no such server holds a usable token; a header
 * naming an environment variable does not count.
 */
export const findBehestServer = (
  servers: Iterable<{ readonly name: string; readonly transport: McpServerConfig["transport"] }>,
): { readonly name: string; readonly url: URL; readonly authorization: string } | null => {
  const usable = Array.from(servers).flatMap(({ name, transport }) => {
    if (transport.type !== "http") return [];
    const value = transport.headers
      .find((header) => header.name.toLowerCase() === "authorization")
      ?.value.trim();
    if (value === undefined || value === "" || value.includes("${")) return [];
    let url: URL;
    try {
      url = new URL(transport.url);
    } catch {
      return [];
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return [];
    return [{ name, url, authorization: /^bearer\s/iu.test(value) ? value : `Bearer ${value}` }];
  });
  return (
    usable.find(({ name }) => name.toLowerCase() === "behest") ??
    usable.find(({ url }) => url.hostname === BEHEST_HOST) ??
    null
  );
};

/** Behest's API, signed in with the agent token saved for its MCP server. */
export const behestAccess = (
  mcpServers: Readonly<Record<string, McpServerConfig>>,
): BehestAccess | null => {
  const found = findBehestServer(
    Object.entries(mcpServers).map(([name, server]) => ({ name, transport: server.transport })),
  );
  return found === null
    ? null
    : { apiBase: `${found.url.origin}/api`, authorization: found.authorization };
};

/** Events after `after`, answered at once (no long poll), as `{events, cursor}`. */
export const behestEventsUrl = (apiBase: string, after: number | "latest") =>
  `${apiBase}/v1/events?after=${after}&limit=${BEHEST_PAGE}`;

export const readBehest = (stdout: string): WatchRead => {
  const answer = record(JSON.parse(stdout) as unknown);
  if (!Array.isArray(answer.events) || typeof answer.cursor !== "number") {
    throw new Error("Behest did not return events and a cursor.");
  }
  const events: Array<WatchRead["events"][number]> = [];
  for (const raw of answer.events) {
    const item = record(raw);
    if (typeof item.id !== "string" || typeof item.seq !== "number") continue;
    const event = clip({
      id: `behest:${item.id}`,
      source: "behest",
      type: typeof item.type === "string" ? item.type : "unknown",
      at: typeof item.at === "number" ? DateTime.formatIso(DateTime.makeUnsafe(item.at)) : "",
      mailboxId: item.mailboxId,
      threadId: item.threadId,
      payload: item.payload,
    }) as WatchEvent;
    events.push({ event, cursor: { type: "behest", after: item.seq } });
  }
  return { events, cursor: { type: "behest", after: answer.cursor } };
};

/** Whether every filter matches this event; paths read it as `body.<field>`. */
export const eventMatches = (
  filters: ReadonlyArray<ScheduledTaskWebhookFilter>,
  event: WatchEvent,
): boolean =>
  findFailedWebhookFilter(filters, {
    method: "POST",
    path: "/",
    query: "",
    headers: { "content-type": "application/json" },
    bodyText: JSON.stringify(event),
  }) === null;

/** What a run's `{{body}}` holds: the matched events, and a note when more wait. */
export const batchBody = (
  source: WatchSource["type"],
  events: ReadonlyArray<WatchEvent>,
  more: boolean,
): string =>
  JSON.stringify({
    source,
    events,
    ...(more ? { more: "More events matched; they come in the next run." } : {}),
  });

/** The webhook request a batch is delivered as, in-process; the hook id and token are added. */
export const watchRequest = (source: WatchSource["type"], bodyText: string) => ({
  method: "POST",
  path: "/nuko/watch",
  query: "",
  headers: { "content-type": "application/json", "x-nuko-watch": source },
  bodyText,
  body: new TextEncoder().encode(bodyText),
});

export const sameSource = (a: WatchSource, b: WatchSource): boolean =>
  JSON.stringify(a) === JSON.stringify(b);
