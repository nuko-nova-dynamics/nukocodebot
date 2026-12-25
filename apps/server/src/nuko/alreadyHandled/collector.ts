import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { formatThreadLink as formatSharedThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { nukoAnswerTurnItemTypes, nukoRunAnswerText } from "../botChat/replyToSender.ts";
import {
  isAutomatedActivity,
  maskActivityField,
  maskActivityText,
  sanitizePullRequestUrl,
} from "./masking.ts";
import {
  UserActivityEntry,
  UserActivitySnapshot,
  type AggregatedUserActivity,
  type MachineActivityStatus,
} from "./types.ts";

export const DEFAULT_LOOKBACK_DAYS = 7;
export const MAX_LOOKBACK_DAYS = 30;
export const DEFAULT_MAX_ENTRIES_PER_MACHINE = 150;
export const MAX_ENTRIES_PER_MACHINE = 300;
const USER_ACTIVITY_CACHE_TTL_MS = 60_000;
const USER_ACTIVITY_STALE_MAX_MS = 24 * 60 * 60_000;
const PEER_USER_ACTIVITY_TIMEOUT_MS = 4_000;
const PEER_FETCH_CONCURRENCY = 6;

const TITLE_MAX_CHARS = 200;
const PROJECT_MAX_CHARS = 120;
const MESSAGE_MAX_CHARS = 600;
const IN_CHUNK = 400;
const MAX_SCAN_PAGES = 20;

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeTurnItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(UserActivitySnapshot));
const encodeSnapshot = Schema.encodeUnknownSync(Schema.fromJsonString(UserActivitySnapshot));

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);
const parseJson = (raw: string | null): Record<string, unknown> => {
  if (raw === null) return {};
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return {};
  }
};

const chunked = <A>(items: ReadonlyArray<A>): Array<ReadonlyArray<A>> => {
  const out: Array<ReadonlyArray<A>> = [];
  for (let i = 0; i < items.length; i += IN_CHUNK) {
    out.push(items.slice(i, i + IN_CHUNK));
  }
  return out;
};

const readIn = <Row, Id>(
  ids: ReadonlyArray<Id>,
  query: (chunk: ReadonlyArray<Id>) => Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError>,
) =>
  Effect.forEach(chunked(ids), (chunk) => query(chunk), {
    concurrency: 1,
  }).pipe(Effect.map((pages) => pages.flat()));

const pullRequestsOf = (payload: Record<string, unknown>): Array<string> => {
  const links = payload.pullRequests;
  if (!Array.isArray(links)) return [];
  const out: Array<string> = [];
  for (const raw of links) {
    const link = asRecord(raw);
    if (link.source === "stack-dismissed") continue;
    const url = sanitizePullRequestUrl(asString(link.url));
    if (url === null) continue;
    const state = asString(asRecord(link.snapshot).state) ?? "unknown";
    out.push(`${url} (${state})`);
  }
  return out;
};

const formatThreadLink = (
  environmentId: string | null,
  threadId: string,
  title: string,
): string | null => {
  if (environmentId === null || environmentId.trim() === "") return null;
  return formatSharedThreadLink(
    { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) },
    title,
  );
};

export interface ExtraActivityResult {
  readonly entries: ReadonlyArray<UserActivityEntry>;
  readonly truncated: boolean;
}

export type ExtraActivityCollector = (input: {
  readonly machine: string;
  readonly environmentId: string | null;
  readonly sinceIso: string;
  readonly limit: number;
}) => Effect.Effect<ExtraActivityResult>;

export interface LocalUserActivityInput {
  readonly machine: string;
  readonly environmentId: string | null;
  readonly lookbackDays?: number | undefined;
  readonly limit?: number | undefined;
  readonly nowMs?: number | undefined;
  /** Optional hook for read-only external session scanners (Codex, Claude, official T3). */
  readonly extraCollectors?: ReadonlyArray<ExtraActivityCollector>;
}

const SOURCE_PRIORITY: Readonly<Record<UserActivityEntry["source"], number>> = {
  nuko: 0,
  t3_official: 1,
  codex_session: 2,
  claude_session: 3,
};

const DEDUPE_WINDOW_MS = 15 * 60_000;
const DEDUPE_MIN_PREFIX_CHARS = 24;
const DEDUPE_PREFIX_CHARS = 120;

const normalizePromptPrefix = (text: string): string => {
  const collapsed = text.toLowerCase().replace(/\s+/gu, " ").trim();
  if (collapsed.length < DEDUPE_MIN_PREFIX_CHARS || collapsed === "[withheld: secret]") return "";
  return collapsed.slice(0, DEDUPE_PREFIX_CHARS);
};

const timeDistanceMs = (a: UserActivityEntry, b: UserActivityEntry): number => {
  const createdA = Date.parse(a.createdAt);
  const createdB = Date.parse(b.createdAt);
  if (Number.isFinite(createdA) && Number.isFinite(createdB)) {
    return Math.abs(createdA - createdB);
  }
  const updatedA = Date.parse(a.updatedAt);
  const updatedB = Date.parse(b.updatedAt);
  if (Number.isFinite(updatedA) && Number.isFinite(updatedB)) {
    return Math.abs(updatedA - updatedB);
  }
  return Number.POSITIVE_INFINITY;
};

/**
 * Deduplicates entries across Nuko, official T3, Codex, and Claude transcripts so Nuko threads
 * (with clickable links) win over duplicate standalone transcripts of the same conversation.
 * Only deduplicates across different sources, matching each higher-priority entry to at most one
 * closest-in-time lower-source copy within the 15-minute window.
 */
export const dedupeUserActivityEntries = (
  entries: ReadonlyArray<UserActivityEntry>,
): ReadonlyArray<UserActivityEntry> => {
  const ordered = [...entries].toSorted((a, b) => {
    const prioDiff = SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source];
    if (prioDiff !== 0) return prioDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  // First remove exact (source, id) duplicates.
  const seenKeys = new Set<string>();
  const unique: Array<UserActivityEntry> = [];
  for (const entry of ordered) {
    const key = `${entry.source}:${entry.id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    unique.push(entry);
  }

  // Group by normalized prompt prefix and match each higher-priority entry to at most one closest
  // lower-priority entry per distinct source within DEDUPE_WINDOW_MS.
  const byPrefix = new Map<string, Array<UserActivityEntry>>();
  for (const entry of unique) {
    const prefix = normalizePromptPrefix(entry.firstUser);
    if (prefix === "") continue;
    const list = byPrefix.get(prefix) ?? [];
    list.push(entry);
    byPrefix.set(prefix, list);
  }

  const suppressed = new Set<string>();
  for (const group of byPrefix.values()) {
    if (group.length < 2) continue;
    for (const higher of group) {
      const higherKey = `${higher.source}:${higher.id}`;
      if (suppressed.has(higherKey)) continue;
      const bestByLowerSource = new Map<
        UserActivityEntry["source"],
        { readonly key: string; readonly dist: number }
      >();
      for (const candidate of group) {
        if (SOURCE_PRIORITY[candidate.source] <= SOURCE_PRIORITY[higher.source]) continue;
        const candKey = `${candidate.source}:${candidate.id}`;
        if (suppressed.has(candKey)) continue;
        const dist = timeDistanceMs(higher, candidate);
        if (dist > DEDUPE_WINDOW_MS) continue;
        const prev = bestByLowerSource.get(candidate.source);
        if (prev === undefined || dist < prev.dist) {
          bestByLowerSource.set(candidate.source, { key: candKey, dist });
        }
      }
      for (const match of bestByLowerSource.values()) {
        suppressed.add(match.key);
      }
    }
  }

  return unique.filter((entry) => !suppressed.has(`${entry.source}:${entry.id}`));
};

interface ThreadRow {
  readonly thread_id: string;
  readonly title: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly payload_json: string;
  readonly project_title: string | null;
}

const isUserStartedThread = (
  threadId: string,
  payload: Record<string, unknown>,
  routineThreads: ReadonlySet<string>,
  openWorkThreads: ReadonlySet<string>,
): boolean => {
  if (asString(payload.createdBy) !== "user") return false;
  const botConfig = payload.botConfig;
  if (botConfig !== undefined && botConfig !== null) {
    const enabled = asRecord(botConfig).enabled;
    if (enabled === true || enabled === 1) return false;
  }
  // Exclude subagents, while keeping ordinary user-created forks (`relationshipToParent: "fork"`).
  const lineage = asRecord(payload.lineage);
  const relationship = asString(lineage.relationshipToParent);
  if (relationship === "subagent") return false;
  if (asString(payload.groupedUnderThreadId) !== null) return false;
  // A user-created fork of a linked Bot worker inherits `linkOrigin`, so only drop non-fork linked workers.
  if (relationship !== "fork" && asString(asRecord(payload.linkOrigin).nukoBotThreadId) !== null) {
    return false;
  }
  if (routineThreads.has(threadId) || openWorkThreads.has(threadId)) return false;
  return true;
};

/**
 * Collects recent owner-started Nuko threads from this machine's projection tables (read-only),
 * excluding Bots, routines, subagents, and agent-launched threads, and masking secrets/contacts.
 * Propagates SQL errors so callers never overwrite good cached snapshots with empty data.
 */
export const collectLocalUserActivity = Effect.fn("AlreadyHandled.collectLocalUserActivity")(
  function* (sql: SqlClient.SqlClient, input: LocalUserActivityInput) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const lookbackDays = Math.min(
      MAX_LOOKBACK_DAYS,
      Math.max(1, Math.round(input.lookbackDays ?? DEFAULT_LOOKBACK_DAYS)),
    );
    const limit = Math.min(
      MAX_ENTRIES_PER_MACHINE,
      Math.max(1, Math.round(input.limit ?? DEFAULT_MAX_ENTRIES_PER_MACHINE)),
    );
    const sinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs - lookbackDays * 24 * 60 * 60_000),
    );
    const collectedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));

    const existingTables = new Set(
      (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('nuko_routine_runs', 'nuko_open_work')
      `).map((row) => row.name),
    );
    const hasRoutineRuns = existingTables.has("nuko_routine_runs");
    const hasOpenWork = existingTables.has("nuko_open_work");

    // Keyset-paginate eligible threads until we collect `limit + 1` or exhaust the lookback window,
    // so bursts of routine or automated activity cannot crowd out older eligible owner threads.
    const pageSize = Math.min(MAX_ENTRIES_PER_MACHINE, Math.max(50, limit + 1));
    const keptRows: Array<ThreadRow> = [];
    const payloads = new Map<string, Record<string, unknown>>();
    const firstUserByThread = new Map<string, string>();
    let cursorUpdatedAt: string | null = null;
    let cursorThreadId: string | null = null;
    let hasMoreEligible = false;

    for (let page = 0; page < MAX_SCAN_PAGES && keptRows.length <= limit; page += 1) {
      const batch: ReadonlyArray<ThreadRow> = yield* sql<ThreadRow>`
        SELECT
          t.thread_id,
          t.title,
          t.created_at,
          t.updated_at,
          t.payload_json,
          p.title AS project_title
        FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p ON p.project_id = t.project_id
        WHERE t.deleted_at IS NULL
          AND t.updated_at >= ${sinceIso}
          AND json_extract(t.payload_json, '$.createdBy') = 'user'
          AND COALESCE(json_extract(t.payload_json, '$.botConfig.enabled'), 0) != 1
          AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
          AND json_extract(t.payload_json, '$.groupedUnderThreadId') IS NULL
          AND (
            json_extract(t.payload_json, '$.linkOrigin.nukoBotThreadId') IS NULL
            OR json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'fork'
          )
          AND lower(trim(t.title)) NOT IN ('heartbeat', 'morning brief', 'nuko nightly catch-up', 'inspect local thread')
          AND (${cursorUpdatedAt} IS NULL OR t.updated_at < ${cursorUpdatedAt} OR (t.updated_at = ${cursorUpdatedAt} AND t.thread_id < ${cursorThreadId}))
        ORDER BY t.updated_at DESC, t.thread_id DESC
        LIMIT ${pageSize}
      `;
      if (batch.length === 0) break;
      const last = batch.at(-1)!;
      cursorUpdatedAt = last.updated_at;
      cursorThreadId = last.thread_id;

      const batchIds = batch.map((row) => row.thread_id);
      const routineThreads = hasRoutineRuns
        ? new Set(
            (yield* readIn<{ readonly thread_id: string }, string>(
              batchIds,
              (chunk) => sql<{ readonly thread_id: string }>`
                SELECT thread_id FROM nuko_routine_runs WHERE ${sql.in("thread_id", chunk)}
              `,
            )).map((row) => row.thread_id),
          )
        : new Set<string>();
      const openWorkThreads = hasOpenWork
        ? new Set(
            (yield* readIn<{ readonly thread_id: string }, string>(
              batchIds,
              (chunk) => sql<{ readonly thread_id: string }>`
                SELECT thread_id FROM nuko_open_work WHERE ${sql.in("thread_id", chunk)}
              `,
            )).map((row) => row.thread_id),
          )
        : new Set<string>();

      const candidates: Array<{
        readonly row: ThreadRow;
        readonly payload: Record<string, unknown>;
      }> = [];
      for (const row of batch) {
        const payload = parseJson(row.payload_json);
        if (!isUserStartedThread(row.thread_id, payload, routineThreads, openWorkThreads)) {
          continue;
        }
        candidates.push({ row, payload });
      }

      if (candidates.length > 0) {
        const candIds = candidates.map((entry) => entry.row.thread_id);
        const firstUserRows = yield* readIn<
          { readonly thread_id: string; readonly payload_json: string },
          string
        >(
          candIds,
          (chunk) => sql`
            SELECT thread_id, payload_json FROM (
              SELECT thread_id, payload_json,
                ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at ASC, message_id ASC) AS rn
              FROM orchestration_v2_projection_messages
              WHERE ${sql.in("thread_id", chunk)} AND role = 'user'
            ) WHERE rn = 1
          `,
        );
        const scheduledThreads = new Set<string>();
        for (const row of firstUserRows) {
          const rawMessage = parseJson(row.payload_json);
          if (asString(rawMessage.scheduledTaskId) !== null) {
            scheduledThreads.add(row.thread_id);
            continue;
          }
          const decoded = decodeMessage(row.payload_json);
          const text = Option.isSome(decoded) ? decoded.value.text : asString(rawMessage.text);
          if (text !== null) firstUserByThread.set(row.thread_id, text);
        }

        for (const { row, payload } of candidates) {
          if (scheduledThreads.has(row.thread_id)) continue;
          const rawFirstUser = firstUserByThread.get(row.thread_id) ?? "";
          if (isAutomatedActivity(row.title, rawFirstUser)) continue;
          if (keptRows.length >= limit) {
            hasMoreEligible = true;
            break;
          }
          payloads.set(row.thread_id, payload);
          keptRows.push(row);
        }
      }

      if (hasMoreEligible || batch.length < pageSize) break;
      if (page === MAX_SCAN_PAGES - 1) {
        hasMoreEligible = true;
      }
    }

    const keptIds = keptRows.map((row) => row.thread_id);

    const latestRuns =
      keptIds.length === 0
        ? new Map<string, { readonly run_id: string; readonly status: string }>()
        : new Map(
            (yield* readIn<
              { readonly thread_id: string; readonly run_id: string; readonly status: string },
              string
            >(
              keptIds,
              (chunk) => sql`
                SELECT thread_id, run_id, status FROM (
                  SELECT thread_id, run_id, status,
                    ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ordinal DESC) AS rn
                  FROM orchestration_v2_projection_runs
                  WHERE ${sql.in("thread_id", chunk)}
                ) WHERE rn = 1
              `,
            )).map((run) => [run.thread_id, run]),
          );

    const runIds = [...latestRuns.values()].map((run) => run.run_id);
    const assistantRows =
      runIds.length === 0
        ? []
        : yield* readIn<{ readonly thread_id: string; readonly payload_json: string }, string>(
            keptIds,
            (chunk) => sql`
              SELECT thread_id, payload_json
              FROM orchestration_v2_projection_messages
              WHERE ${sql.in("thread_id", chunk)}
                AND role = 'assistant'
                AND json_extract(payload_json, '$.runId') IN ${sql.in(runIds)}
              ORDER BY created_at ASC, message_id ASC
            `,
          );

    const assistantsByThread = new Map<string, Array<OrchestrationV2ConversationMessage>>();
    for (const row of assistantRows) {
      const decoded = decodeMessage(row.payload_json);
      if (Option.isSome(decoded)) {
        const list = assistantsByThread.get(row.thread_id) ?? [];
        list.push(decoded.value);
        assistantsByThread.set(row.thread_id, list);
        continue;
      }
      const parsed = parseJson(row.payload_json);
      const fallbackText = asString(parsed.text);
      const runId = asString(parsed.runId);
      if (fallbackText === null || runId === null) continue;
      const list = assistantsByThread.get(row.thread_id) ?? [];
      list.push({
        id: asString(parsed.id) ?? "",
        role: "assistant",
        text: fallbackText,
        runId: RunId.make(runId),
        streaming: parsed.streaming === true,
      } as unknown as OrchestrationV2ConversationMessage);
      assistantsByThread.set(row.thread_id, list);
    }

    const answerTypes = [...nukoAnswerTurnItemTypes];
    const turnItemRows =
      runIds.length === 0
        ? []
        : yield* readIn<{ readonly thread_id: string; readonly payload_json: string }, string>(
            runIds,
            (chunk) => sql`
              SELECT thread_id, payload_json
              FROM orchestration_v2_projection_turn_items
              WHERE ${sql.in("run_id", chunk)}
                AND ${sql.in("type", answerTypes)}
            `,
          );
    const itemsByThread = new Map<string, Array<(typeof OrchestrationV2TurnItemJson)["Type"]>>();
    for (const row of turnItemRows) {
      const decoded = decodeTurnItem(row.payload_json);
      if (Option.isNone(decoded)) continue;
      const list = itemsByThread.get(row.thread_id) ?? [];
      list.push(decoded.value);
      itemsByThread.set(row.thread_id, list);
    }

    const machineLabel = maskActivityField(input.machine, 80) ?? "this machine";
    const nukoEntries: Array<UserActivityEntry> = [];
    for (const row of keptRows) {
      const payload = payloads.get(row.thread_id) ?? {};
      const rawFirstUser = firstUserByThread.get(row.thread_id) ?? "";
      const latestRun = latestRuns.get(row.thread_id);
      const assistants = assistantsByThread.get(row.thread_id) ?? [];
      const answerFromRun =
        latestRun === undefined
          ? null
          : nukoRunAnswerText(
              RunId.make(latestRun.run_id),
              assistants,
              (itemsByThread.get(row.thread_id) ?? []).filter(
                (item) => item.runId === latestRun.run_id,
              ),
            );
      // Keep `nukoRunAnswerText`'s filtering so progress commentary never masquerades as a final answer.
      const rawLastMsg = answerFromRun ?? "";

      const title = maskActivityText(row.title, TITLE_MAX_CHARS);
      const modelSelection = asRecord(payload.modelSelection);
      nukoEntries.push({
        id: row.thread_id,
        source: "nuko",
        machine: machineLabel,
        environmentId: input.environmentId,
        link: formatThreadLink(input.environmentId, row.thread_id, title),
        title,
        project: maskActivityText(row.project_title ?? "", PROJECT_MAX_CHARS),
        branch: maskActivityField(asString(payload.branch), 120),
        pullRequests: pullRequestsOf(payload),
        model: maskActivityField(asString(modelSelection.model), 120),
        status: latestRun?.status ?? "idle",
        settled: asString(payload.settledOverride) === "settled",
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        firstUser: maskActivityText(rawFirstUser, MESSAGE_MAX_CHARS),
        lastMsg: maskActivityText(rawLastMsg, MESSAGE_MAX_CHARS),
      });
    }

    const extraBatches =
      input.extraCollectors === undefined || input.extraCollectors.length === 0
        ? []
        : yield* Effect.forEach(
            input.extraCollectors,
            (collector) =>
              collector({
                machine: machineLabel,
                environmentId: input.environmentId,
                sinceIso,
                limit: limit + 1,
              }).pipe(
                Effect.orElseSucceed((): ExtraActivityResult => ({
                  entries: [],
                  truncated: false,
                })),
              ),
            { concurrency: 3 },
          );
    const extraResults = extraBatches.flatMap((batch) => batch.entries);
    const extraTruncated = extraBatches.some((batch) => batch.truncated);

    const combined = dedupeUserActivityEntries([...nukoEntries, ...extraResults]).toSorted((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const truncated = hasMoreEligible || extraTruncated || combined.length > limit;
    return {
      machine: machineLabel,
      environmentId: input.environmentId,
      collectedAt,
      entries: combined.length > limit ? combined.slice(0, limit) : combined,
      truncated,
    } satisfies UserActivitySnapshot;
  },
);

const ensureUserActivityCacheTable = Effect.fn("AlreadyHandled.ensureUserActivityCacheTable")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_user_activity_cache (
      cache_key TEXT PRIMARY KEY,
      machine TEXT NOT NULL,
      environment_id TEXT,
      snapshot_json TEXT NOT NULL,
      fetched_at_ms INTEGER NOT NULL
    )
  `;
  },
);

interface CacheRow {
  readonly cache_key: string;
  readonly snapshot_json: string;
  readonly fetched_at_ms: number;
}

export interface PeerLinkSummary {
  readonly environmentId: string;
  readonly label: string;
  readonly status: "reachable" | "unreachable" | "expired";
}

export interface FleetActivityDeps {
  readonly sql: SqlClient.SqlClient;
  readonly localMachine: string;
  readonly localEnvironmentId: string | null;
  readonly lookbackDays?: number | undefined;
  readonly limitPerMachine?: number | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly staleMaxMs?: number | undefined;
  readonly peerTimeoutMs?: number | undefined;
  readonly extraCollectors?: LocalUserActivityInput["extraCollectors"];
  readonly listPeers: Effect.Effect<ReadonlyArray<PeerLinkSummary>>;
  readonly fetchPeer: (input: {
    readonly environmentId: EnvironmentId;
    readonly lookbackDays: number;
    readonly limit: number;
  }) => Effect.Effect<
    UserActivitySnapshot,
    { readonly code?: string | undefined; readonly message: string }
  >;
}

interface CachedEntry {
  readonly snapshot: UserActivitySnapshot;
  readonly fetchedAtMs: number;
}

export interface UserActivityAggregator {
  readonly collect: (options?: {
    readonly forceRefresh?: boolean | undefined;
    readonly lookbackDays?: number | undefined;
    readonly limitPerMachine?: number | undefined;
  }) => Effect.Effect<AggregatedUserActivity>;
}

const safeMachineLabel = (label: string): string => maskActivityField(label, 80) ?? "machine";

const filterEntriesForRequest = (
  entries: ReadonlyArray<UserActivityEntry>,
  sinceIso: string,
  limit: number,
  machineLabel: string,
  environmentId: string | null,
): ReadonlyArray<UserActivityEntry> => {
  const maskedLabel = safeMachineLabel(machineLabel);
  return entries
    .filter((entry) => entry.updatedAt >= sinceIso)
    .slice(0, limit)
    .map((entry) => ({
      ...entry,
      machine: maskedLabel,
      environmentId: entry.environmentId ?? environmentId,
    }));
};

/**
 * Aggregates user-started activity across this machine and every linked peer, with a 60-second
 * in-memory + SQLite cache keyed by `(machine, lookbackDays, limit)` and stale-while-revalidate
 * fallback when a refresh fails or a peer (such as a sleeping Mac) is unreachable.
 */
export const makeUserActivityAggregator = (deps: FleetActivityDeps): UserActivityAggregator => {
  const memoryCache = new Map<string, CachedEntry>();
  let tableReady = false;

  const ensureTable = () =>
    tableReady
      ? Effect.void
      : ensureUserActivityCacheTable(deps.sql).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              tableReady = true;
            }),
          ),
          Effect.ignore,
        );

  const readCache = Effect.fn("AlreadyHandled.readCache")(function* (cacheKey: string) {
    const mem = memoryCache.get(cacheKey);
    if (mem !== undefined) return mem;
    yield* ensureTable();
    const rows = yield* deps.sql<CacheRow>`
      SELECT cache_key, snapshot_json, fetched_at_ms
      FROM nuko_user_activity_cache
      WHERE cache_key = ${cacheKey}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<CacheRow>));
    const row = rows[0];
    if (row === undefined) return null;
    const decoded = decodeSnapshot(row.snapshot_json);
    if (Option.isNone(decoded)) return null;
    const entry: CachedEntry = { snapshot: decoded.value, fetchedAtMs: row.fetched_at_ms };
    memoryCache.set(cacheKey, entry);
    return entry;
  });

  const writeCache = Effect.fn("AlreadyHandled.writeCache")(function* (
    cacheKey: string,
    snapshot: UserActivitySnapshot,
    fetchedAtMs: number,
  ) {
    memoryCache.set(cacheKey, { snapshot, fetchedAtMs });
    yield* ensureTable();
    const json = encodeSnapshot(snapshot);
    yield* deps.sql`
      INSERT INTO nuko_user_activity_cache (cache_key, machine, environment_id, snapshot_json, fetched_at_ms)
      VALUES (${cacheKey}, ${snapshot.machine}, ${snapshot.environmentId}, ${json}, ${fetchedAtMs})
      ON CONFLICT (cache_key) DO UPDATE SET
        machine = excluded.machine,
        environment_id = excluded.environment_id,
        snapshot_json = excluded.snapshot_json,
        fetched_at_ms = excluded.fetched_at_ms
    `.pipe(Effect.ignore);
  });

  const collect: UserActivityAggregator["collect"] = Effect.fn("AlreadyHandled.collectFleet")(
    function* (options) {
      const nowMs = yield* Clock.currentTimeMillis;
      const ttlMs = deps.cacheTtlMs ?? USER_ACTIVITY_CACHE_TTL_MS;
      const staleMaxMs = deps.staleMaxMs ?? USER_ACTIVITY_STALE_MAX_MS;
      const peerTimeoutMs = deps.peerTimeoutMs ?? PEER_USER_ACTIVITY_TIMEOUT_MS;
      const lookbackDays = Math.min(
        MAX_LOOKBACK_DAYS,
        Math.max(
          1,
          Math.round(options?.lookbackDays ?? deps.lookbackDays ?? DEFAULT_LOOKBACK_DAYS),
        ),
      );
      const limit = Math.min(
        MAX_ENTRIES_PER_MACHINE,
        Math.max(
          1,
          Math.round(
            options?.limitPerMachine ?? deps.limitPerMachine ?? DEFAULT_MAX_ENTRIES_PER_MACHINE,
          ),
        ),
      );
      const sinceIso = DateTime.formatIso(
        DateTime.makeUnsafe(nowMs - lookbackDays * 24 * 60 * 60_000),
      );
      const forceRefresh = options?.forceRefresh === true;

      const localKey = `local:${deps.localEnvironmentId ?? "self"}:${lookbackDays}:${limit}`;
      const localCached = yield* readCache(localKey);
      let localEntries: ReadonlyArray<UserActivityEntry>;
      let localStatus: MachineActivityStatus;

      const localMachineLabel = safeMachineLabel(deps.localMachine);
      if (!forceRefresh && localCached !== null && nowMs - localCached.fetchedAtMs < ttlMs) {
        localEntries = filterEntriesForRequest(
          localCached.snapshot.entries,
          sinceIso,
          limit,
          localMachineLabel,
          deps.localEnvironmentId,
        );
        localStatus = {
          machine: localMachineLabel,
          environmentId: localCached.snapshot.environmentId,
          reachable: true,
          cached: true,
          truncated: localCached.snapshot.truncated,
          collectedAt: localCached.snapshot.collectedAt,
          entryCount: localEntries.length,
          error: null,
        };
      } else {
        const localAttempt = yield* collectLocalUserActivity(deps.sql, {
          machine: localMachineLabel,
          environmentId: deps.localEnvironmentId,
          lookbackDays,
          limit,
          nowMs,
          ...(deps.extraCollectors === undefined ? {} : { extraCollectors: deps.extraCollectors }),
        }).pipe(
          Effect.match({
            onFailure: (error) => ({
              ok: false as const,
              error: maskActivityText(String(error), 160) || "local read failed",
            }),
            onSuccess: (snapshot) => ({ ok: true as const, snapshot }),
          }),
        );

        if (localAttempt.ok) {
          yield* writeCache(localKey, localAttempt.snapshot, nowMs);
          localEntries = localAttempt.snapshot.entries;
          localStatus = {
            machine: localAttempt.snapshot.machine,
            environmentId: localAttempt.snapshot.environmentId,
            reachable: true,
            cached: false,
            truncated: localAttempt.snapshot.truncated,
            collectedAt: localAttempt.snapshot.collectedAt,
            entryCount: localEntries.length,
            error: null,
          };
        } else {
          const usable = localCached !== null && nowMs - localCached.fetchedAtMs <= staleMaxMs;
          localEntries = usable
            ? filterEntriesForRequest(
                localCached.snapshot.entries,
                sinceIso,
                limit,
                localMachineLabel,
                deps.localEnvironmentId,
              )
            : [];
          localStatus = {
            machine: localMachineLabel,
            environmentId: deps.localEnvironmentId,
            reachable: false,
            cached: usable,
            truncated: usable ? localCached.snapshot.truncated : false,
            collectedAt: usable ? localCached.snapshot.collectedAt : null,
            entryCount: localEntries.length,
            error: localAttempt.error,
          };
        }
      }

      const peers = yield* deps.listPeers.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<PeerLinkSummary>),
      );

      const peerResults = yield* Effect.forEach(
        peers,
        (peer) =>
          Effect.gen(function* () {
            const peerLabel = safeMachineLabel(peer.label);
            const cacheKey = `peer:${peer.environmentId}:${lookbackDays}:${limit}`;
            const cached = yield* readCache(cacheKey);
            const fallbackStale = (error: string) => {
              const usable = cached !== null && nowMs - cached.fetchedAtMs <= staleMaxMs;
              const entries = usable
                ? filterEntriesForRequest(
                    cached.snapshot.entries,
                    sinceIso,
                    limit,
                    peerLabel,
                    peer.environmentId,
                  )
                : [];
              return {
                entries,
                status: {
                  machine: peerLabel,
                  environmentId: peer.environmentId,
                  reachable: false,
                  cached: usable,
                  truncated: usable ? cached.snapshot.truncated : false,
                  collectedAt: usable ? cached.snapshot.collectedAt : null,
                  entryCount: entries.length,
                  error,
                } satisfies MachineActivityStatus,
              };
            };

            const purgePeerCache = Effect.gen(function* () {
              const prefix = `peer:${peer.environmentId}:`;
              for (const key of memoryCache.keys()) {
                if (key.startsWith(prefix)) memoryCache.delete(key);
              }
              yield* ensureTable();
              yield* deps.sql`
                DELETE FROM nuko_user_activity_cache WHERE cache_key LIKE ${`${prefix}%`}
              `.pipe(Effect.orElseSucceed(() => undefined));
            });

            if (peer.status === "expired") {
              yield* purgePeerCache;
              return {
                entries: [],
                status: {
                  machine: peerLabel,
                  environmentId: peer.environmentId,
                  reachable: false,
                  cached: false,
                  truncated: false,
                  collectedAt: null,
                  entryCount: 0,
                  error: "link expired",
                } satisfies MachineActivityStatus,
              };
            }
            if (!forceRefresh && cached !== null && nowMs - cached.fetchedAtMs < ttlMs) {
              const entries = filterEntriesForRequest(
                cached.snapshot.entries,
                sinceIso,
                limit,
                peerLabel,
                peer.environmentId,
              );
              return {
                entries,
                status: {
                  machine: peerLabel,
                  environmentId: peer.environmentId,
                  reachable: true,
                  cached: true,
                  truncated: cached.snapshot.truncated,
                  collectedAt: cached.snapshot.collectedAt,
                  entryCount: entries.length,
                  error: null,
                } satisfies MachineActivityStatus,
              };
            }

            const fetched = yield* deps
              .fetchPeer({
                environmentId: EnvironmentId.make(peer.environmentId),
                lookbackDays,
                limit,
              })
              .pipe(
                Effect.timeoutOption(peerTimeoutMs),
                Effect.match({
                  onFailure: (error) => {
                    const accessDenied =
                      error.code === "capability_denied" ||
                      /\b(?:capability_denied|revoked|unauthorized|forbidden|access denied|linked environments turned off)\b/iu.test(
                        error.message,
                      );
                    return {
                      ok: false as const,
                      accessDenied,
                      error: maskActivityText(error.message, 160) || "peer error",
                    };
                  },
                  onSuccess: (opt) =>
                    Option.isSome(opt)
                      ? { ok: true as const, snapshot: opt.value }
                      : {
                          ok: false as const,
                          accessDenied: false,
                          error: `timed out after ${peerTimeoutMs} ms`,
                        },
                }),
              );

            if (!fetched.ok) {
              if (fetched.accessDenied) {
                yield* purgePeerCache;
                return {
                  entries: [],
                  status: {
                    machine: peerLabel,
                    environmentId: peer.environmentId,
                    reachable: false,
                    cached: false,
                    truncated: false,
                    collectedAt: null,
                    entryCount: 0,
                    error: fetched.error,
                  } satisfies MachineActivityStatus,
                };
              }
              return fallbackStale(fetched.error);
            }
            const labeledSnapshot: UserActivitySnapshot = {
              ...fetched.snapshot,
              machine: peerLabel,
              environmentId: peer.environmentId,
              entries: filterEntriesForRequest(
                fetched.snapshot.entries,
                sinceIso,
                limit,
                peerLabel,
                peer.environmentId,
              ),
            };
            yield* writeCache(cacheKey, labeledSnapshot, nowMs);
            return {
              entries: labeledSnapshot.entries,
              status: {
                machine: peerLabel,
                environmentId: peer.environmentId,
                reachable: true,
                cached: false,
                truncated: labeledSnapshot.truncated,
                collectedAt: labeledSnapshot.collectedAt,
                entryCount: labeledSnapshot.entries.length,
                error: null,
              } satisfies MachineActivityStatus,
            };
          }),
        { concurrency: PEER_FETCH_CONCURRENCY },
      );

      const machines: Array<MachineActivityStatus> = [
        localStatus,
        ...peerResults.map((result) => result.status),
      ];

      const entries = [
        ...localEntries,
        ...peerResults.flatMap((result) => result.entries),
      ].toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));

      const unreachableMachines = machines
        .filter((machine) => !machine.reachable)
        .map((machine) => machine.machine);
      const truncated = machines.some((machine) => machine.truncated);

      return { entries, machines, unreachableMachines, truncated } satisfies AggregatedUserActivity;
    },
  );

  return { collect };
};
