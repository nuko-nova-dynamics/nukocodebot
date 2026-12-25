// oxlint-disable effecttsgo/node-builtin-import -- Pure SHA-256 fingerprinting for HTTP and file change watchers.
import * as NodeCrypto from "node:crypto";

import type { McpServerConfig } from "@t3tools/contracts/agentTools";
import type { ScheduledTaskWebhookFilter } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { findFailedWebhookFilter } from "../../scheduledTasks/webhookFilter.ts";
import type { FileProbeResult } from "../fileProbe.ts";
import { type SafeHttpResponse, sanitizeEventUrl } from "../httpSafety.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import { recordOrEmpty } from "../records.ts";

/** `owner/name`, checked before it reaches a command line. */
const GithubRepoName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/u),
).annotate({ description: "A GitHub repository as owner/name." });

export const WatchSource = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("github"),
    repos: Schema.Array(GithubRepoName).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
  Schema.Struct({ type: Schema.Literal("behest") }),
  Schema.Struct({
    type: Schema.Literal("http"),
    url: Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(2_000)),
  }),
  Schema.Struct({
    type: Schema.Literal("files"),
    paths: Schema.Array(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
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

export interface FileWatchEntry {
  readonly exists: boolean;
  readonly sha256: string | null;
  readonly size: number | null;
  readonly mtimeMs: number | null;
}

/**
 * Where a source stopped reading. GitHub keeps, per repository, the newest `updated_at` read,
 * the ids read at that second (because GitHub's `since` includes that second), and optional
 * per-issue semantic digests to suppress non-semantic `updated_at`-only churn.
 */
export type WatchCursor =
  | {
      readonly type: "github";
      readonly repos: Readonly<
        Record<
          string,
          {
            readonly since: string;
            readonly seen: ReadonlyArray<string>;
            readonly digests?: Readonly<Record<string, string>>;
          }
        >
      >;
    }
  | { readonly type: "behest"; readonly after: number }
  | {
      readonly type: "http";
      readonly url: string;
      readonly sha256: string;
      readonly status: number;
      readonly etag: string | null;
      readonly lastModified: string | null;
    }
  | {
      readonly type: "files";
      readonly entries: Readonly<Record<string, FileWatchEntry>>;
    };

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

const record = recordOrEmpty;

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

const MAX_GITHUB_DIGESTS = 200;

const stringField = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const numberField = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const labelNames = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value)
    ? value
        .map((label) => (typeof label === "string" ? label : String(record(label).name ?? "")))
        .filter((name) => name !== "")
        .sort()
    : [];

const assigneeLogins = (item: Record<string, unknown>): ReadonlyArray<string> => {
  if (Array.isArray(item.assignees)) {
    return item.assignees
      .map((assignee) => stringField(record(assignee).login) ?? "")
      .filter((login) => login !== "")
      .sort();
  }
  const single = stringField(record(item.assignee).login);
  return single === null ? [] : [single];
};

const milestoneSummary = (
  value: unknown,
): {
  readonly id: number | null;
  readonly number: number | null;
  readonly title: string | null;
  readonly state: string | null;
} | null => {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const obj = record(value);
  return {
    id: typeof obj.id === "number" && Number.isFinite(obj.id) ? obj.id : null,
    number: typeof obj.number === "number" && Number.isFinite(obj.number) ? obj.number : null,
    title: stringField(obj.title),
    state: stringField(obj.state),
  };
};

/**
 * Computes a semantic SHA-256 digest for a GitHub issue returned by `GET repos/{repo}/issues`
 * across all actionable fields actually provided by that endpoint (`title`, `body`, `state`,
 * `state_reason`, `draft`, `locked`, `assignees`, `milestone`, `labels`, `comments`),
 * intentionally excluding volatile `updated_at` bumps.
 */
export const githubItemSemanticDigest = (item: Record<string, unknown>): string => {
  const canonical = {
    title: typeof item.title === "string" ? item.title : "",
    body: typeof item.body === "string" ? item.body : "",
    state: typeof item.state === "string" ? item.state : "",
    stateReason: stringField(item.state_reason),
    draft: item.draft === true,
    locked: item.locked === true,
    assignees: assigneeLogins(item),
    milestone: milestoneSummary(item.milestone),
    labels: labelNames(item.labels),
    comments: numberField(item.comments),
  };
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 32);
};

const putGithubDigest = (
  digests: Readonly<Record<string, string>> | undefined,
  key: string,
  value: string,
): Record<string, string> => {
  const entries = Object.entries(digests ?? {}).filter(([existingKey]) => existingKey !== key);
  entries.push([key, value]);
  const trimmed =
    entries.length > MAX_GITHUB_DIGESTS ? entries.slice(-MAX_GITHUB_DIGESTS) : entries;
  return Object.fromEntries(trimmed);
};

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
    const isPullRequest = item.pull_request !== undefined;
    let suppressed = false;
    let nextDigests = position.digests;
    // Only suppress issue items via semantic digest: GET repos/{repo}/issues omits PR-only fields
    // (headSha, reviews, checks), so PR items must always wake on updated_at changes.
    if (!isPullRequest) {
      // Prefix keys so JS numeric-key ordering never evicts recently active low-numbered issues.
      const digestKey = `issue:${number}`;
      const digest = githubItemSemanticDigest(item);
      const previousDigest = position.digests?.[digestKey];
      nextDigests = putGithubDigest(position.digests, digestKey, digest);
      if (previousDigest !== undefined && previousDigest === digest) {
        suppressed = true;
      }
    }
    position =
      order === 0
        ? {
            since: updatedAt,
            seen: [...position.seen, id],
            ...(nextDigests === undefined ? {} : { digests: nextDigests }),
          }
        : {
            since: updatedAt,
            seen: [id],
            ...(nextDigests === undefined ? {} : { digests: nextDigests }),
          };
    current = { type: "github", repos: { ...current.repos, [repo]: position } };
    if (suppressed) {
      continue;
    }
    const pull = record(item.pull_request);
    const event = clip({
      id,
      source: "github",
      type: isPullRequest ? "pull_request" : "issue",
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

/**
 * Whether `servers` has a Behest MCP server at all, usable or not: one named `behest` or
 * `behest-reader`, or one at atmybehest.com.
 */
export const hasBehestServer = (mcpServers: Readonly<Record<string, McpServerConfig>>): boolean =>
  Object.entries(mcpServers).some(([name, server]) => {
    if (/^behest(?:-reader)?$/iu.test(name)) return true;
    if (server.transport.type !== "http") return false;
    try {
      return new URL(server.transport.url).hostname === BEHEST_HOST;
    } catch {
      return false;
    }
  });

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

export const behestReader = (current: {
  readonly mcpServers: Readonly<Record<string, McpServerConfig>>;
}) => {
  const reader = current.mcpServers["behest-reader"];
  const servers = reader === undefined ? current.mcpServers : { behest: reader };
  return {
    access: behestAccess(servers),
    server: findBehestServer(
      Object.entries(servers).map(([name, config]) => ({ name, transport: config.transport })),
    ),
  };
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

/**
 * Fingerprints an HTTP response by status + full body; when the response exceeds the 256 KiB cap
 * (`truncated: true`), validators (`etag`, `lastModified`, `contentLength`) are also hashed so
 * changes beyond the cap still trigger. Unchanged full bodies never fire solely on header churn.
 */
const hashHttpResponse = (response: SafeHttpResponse): string => {
  const contentDigest =
    response.bodySha256 ?? NodeCrypto.createHash("sha256").update(response.body).digest("hex");
  return NodeCrypto.createHash("sha256")
    .update(
      [
        String(response.status),
        response.truncated ? "truncated" : "full",
        ...(response.truncated
          ? [response.etag ?? "", response.lastModified ?? "", response.contentLength ?? ""]
          : []),
        contentDigest,
      ].join("\0"),
    )
    .digest("hex");
};

export const httpStartCursor = (url: string, response: SafeHttpResponse): WatchCursor => ({
  type: "http",
  url,
  sha256: hashHttpResponse(response),
  status: response.status,
  etag: response.etag,
  lastModified: response.lastModified,
});

export const readHttpChange = (
  cursor: Extract<WatchCursor, { type: "http" }>,
  url: string,
  response: SafeHttpResponse,
  atIso: string,
): WatchRead => {
  if (response.status === 304) {
    const refreshed: WatchCursor = {
      ...cursor,
      etag: response.etag ?? cursor.etag,
      lastModified: response.lastModified ?? cursor.lastModified,
    };
    return { events: [], cursor: refreshed };
  }
  const sha256 = hashHttpResponse(response);
  const nextCursor: WatchCursor = {
    type: "http",
    url,
    sha256,
    status: response.status,
    etag: response.etag,
    lastModified: response.lastModified,
  };
  if (sha256 === cursor.sha256) {
    return { events: [], cursor: nextCursor };
  }
  const safeExcerpt = maskSecretsIn(response.body.replace(/\s+/gu, " ").trim()).text;
  const event = clip({
    id: `http:${sha256.slice(0, 12)}@${atIso}`,
    source: "http",
    type: "changed",
    at: atIso,
    // Strip query string and fragment so signed URLs / query tokens never leak to routine workers.
    url: sanitizeEventUrl(url),
    status: response.status,
    previousStatus: cursor.status,
    sha256: sha256.slice(0, 16),
    previousSha256: cursor.sha256.slice(0, 16),
    truncated: response.truncated,
    excerpt: safeExcerpt,
  }) as WatchEvent;
  return { events: [{ event, cursor: nextCursor }], cursor: nextCursor };
};

export const fileEntryFromProbe = (probe: FileProbeResult): FileWatchEntry => ({
  exists: probe.exists,
  sha256: probe.sha256,
  size: probe.size,
  mtimeMs: probe.mtimeMs,
});

export const readFilesChanges = (
  cursor: Extract<WatchCursor, { type: "files" }>,
  probes: ReadonlyArray<{ readonly rawPath: string; readonly probe: FileProbeResult }>,
  atIso: string,
): WatchRead => {
  const events: Array<WatchRead["events"][number]> = [];
  const nextEntries: Record<string, FileWatchEntry> = { ...cursor.entries };
  for (const { rawPath, probe } of probes) {
    const prev = cursor.entries[rawPath];
    const next = fileEntryFromProbe(probe);
    nextEntries[rawPath] = next;
    if (prev === undefined) continue;
    let changeType: "created" | "modified" | "deleted" | null = null;
    if (!prev.exists && next.exists) {
      changeType = "created";
    } else if (prev.exists && !next.exists) {
      changeType = "deleted";
    } else if (
      prev.exists &&
      next.exists &&
      (prev.sha256 !== next.sha256 ||
        (prev.sha256 === null && (prev.size !== next.size || prev.mtimeMs !== next.mtimeMs)))
    ) {
      changeType = "modified";
    }
    if (changeType === null) continue;
    const event = clip({
      id: `files:${changeType}:${probe.path}@${next.sha256?.slice(0, 12) ?? next.mtimeMs ?? atIso}`,
      source: "files",
      type: changeType,
      at: atIso,
      path: probe.path,
      size: next.size,
      sha256: next.sha256?.slice(0, 16) ?? null,
      previousSha256: prev.sha256?.slice(0, 16) ?? null,
    }) as WatchEvent;
    events.push({
      event,
      cursor: { type: "files", entries: { [rawPath]: next } },
    });
  }
  return { events, cursor: { type: "files", entries: nextEntries } };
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
