// oxlint-disable-next-line effecttsgo/node-builtin-import -- A stable entry id from SHA-256.
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { EngineName } from "../engines.ts";

/**
 * The nightly cleanup's log: one run row per night and memory (`memory-cleanup:<night>:<bot | shared>`),
 * one entry per removal written `pending` with its Hindsight service and bank before the engine call,
 * reconciled by id only after its writer's lease expired. One lease row: one applying run at a time.
 */
export const ensureCleanupTables = Effect.fn("NightlyCleanup.ensureTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_cleanup_runs (
      night_key TEXT PRIMARY KEY,
      night TEXT NOT NULL,
      occurrence_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      memory TEXT NOT NULL,
      status TEXT NOT NULL,
      lines_read INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0,
      capped INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      not_checked_json TEXT NOT NULL DEFAULT '[]',
      started_at TEXT NOT NULL,
      finished_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_cleanup_entries (
      id TEXT PRIMARY KEY,
      night_key TEXT NOT NULL,
      cap_night TEXT NOT NULL,
      cap_owner TEXT NOT NULL,
      occurrence_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      engine TEXT NOT NULL,
      memory TEXT NOT NULL,
      engine_ref TEXT NOT NULL,
      text TEXT NOT NULL,
      source TEXT,
      saved_at_ms INTEGER,
      expires_at_ms INTEGER,
      until_day TEXT,
      reason TEXT NOT NULL,
      detail TEXT NOT NULL,
      kept_ref TEXT,
      kept_text TEXT,
      status TEXT NOT NULL,
      error TEXT,
      removed_at TEXT NOT NULL,
      restored_at TEXT,
      owner_id TEXT NOT NULL DEFAULT '',
      engine_destination TEXT,
      hindsight_bank TEXT,
      last_checked_at_ms INTEGER
    )
  `;
  // Added after the table first shipped on a branch build; an older table gains them here.
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_memory_cleanup_entries)`).map(
      (column) => column.name,
    ),
  );
  if (!columns.has("owner_id")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_memory_cleanup_entries ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''",
    );
  }
  if (!columns.has("engine_destination")) {
    yield* sql.unsafe("ALTER TABLE nuko_memory_cleanup_entries ADD COLUMN engine_destination TEXT");
  }
  if (!columns.has("hindsight_bank")) {
    yield* sql.unsafe("ALTER TABLE nuko_memory_cleanup_entries ADD COLUMN hindsight_bank TEXT");
  }
  if (!columns.has("last_checked_at_ms")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_memory_cleanup_entries ADD COLUMN last_checked_at_ms INTEGER",
    );
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_cleanup_leases (
      name TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_memory_cleanup_entries_night_idx
    ON nuko_memory_cleanup_entries (night_key)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_memory_cleanup_entries_cap_idx
    ON nuko_memory_cleanup_entries (cap_night, cap_owner, status)
  `;
});

export type CleanupEntryStatus = "pending" | "removed" | "failed" | "restored";
export type CleanupRunStatus = "running" | "completed" | "timed_out" | "failed";

export interface CleanupEntry {
  readonly id: string;
  readonly nightKey: string;
  /** The Miami date the caps count on, whatever the night key (a hand run has its own key). */
  readonly capNight: string;
  /** The Bot thread id, or `shared`: whose cap the removal counts on. */
  readonly capOwner: string;
  readonly occurrenceId: string;
  readonly botThreadId: string;
  readonly botName: string;
  readonly engine: EngineName;
  readonly memory: "own" | "shared";
  /** The engine's stored id for the line. */
  readonly engineRef: string;
  /** The full stored text. */
  readonly text: string;
  readonly source: string | null;
  readonly savedAtMs: number | null;
  readonly expiresAtMs: number | null;
  readonly untilDay: string | null;
  readonly reason: string;
  readonly detail: string;
  readonly keptRef: string | null;
  readonly keptText: string | null;
  readonly status: CleanupEntryStatus;
  readonly error: string | null;
  readonly removedAt: string;
  readonly restoredAt: string | null;
  /** The applying run that wrote it, by its lease owner id. */
  readonly ownerId: string;
  /** The Hindsight service and bank the line was read from and removed in. */
  readonly engineDestination: string | null;
  readonly hindsightBank: string | null;
}

export interface CleanupRun {
  readonly nightKey: string;
  readonly night: string;
  readonly occurrenceId: string;
  readonly botThreadId: string;
  readonly botName: string;
  readonly memory: "own" | "shared";
  readonly status: CleanupRunStatus;
  readonly linesRead: number;
  readonly removed: number;
  readonly capped: number;
  readonly failed: number;
  readonly notChecked: ReadonlyArray<string>;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export const cleanupNightKey = (night: string, owner: string) => `memory-cleanup:${night}:${owner}`;

/** A stable id per night and stored line, so a replayed night writes each entry once. */
export const cleanupEntryId = (nightKey: string, engine: EngineName, engineRef: string) =>
  `mc_${NodeCrypto.createHash("sha256").update(`${nightKey}\n${engine}\n${engineRef}`).digest("hex").slice(0, 16)}`;

interface EntryRow {
  readonly id: string;
  readonly night_key: string;
  readonly cap_night: string;
  readonly cap_owner: string;
  readonly occurrence_id: string;
  readonly bot_thread_id: string;
  readonly bot_name: string;
  readonly engine: string;
  readonly memory: string;
  readonly engine_ref: string;
  readonly text: string;
  readonly source: string | null;
  readonly saved_at_ms: number | null;
  readonly expires_at_ms: number | null;
  readonly until_day: string | null;
  readonly reason: string;
  readonly detail: string;
  readonly kept_ref: string | null;
  readonly kept_text: string | null;
  readonly status: string;
  readonly error: string | null;
  readonly removed_at: string;
  readonly restored_at: string | null;
  readonly owner_id: string | null;
  readonly engine_destination: string | null;
  readonly hindsight_bank: string | null;
}

const entryFromRow = (row: EntryRow): CleanupEntry => ({
  id: row.id,
  nightKey: row.night_key,
  capNight: row.cap_night,
  capOwner: row.cap_owner,
  occurrenceId: row.occurrence_id,
  botThreadId: row.bot_thread_id,
  botName: row.bot_name,
  engine: row.engine as EngineName,
  memory: row.memory === "shared" ? "shared" : "own",
  engineRef: row.engine_ref,
  text: row.text,
  source: row.source,
  savedAtMs: row.saved_at_ms,
  expiresAtMs: row.expires_at_ms,
  untilDay: row.until_day,
  reason: row.reason,
  detail: row.detail,
  keptRef: row.kept_ref,
  keptText: row.kept_text,
  status: row.status as CleanupEntryStatus,
  error: row.error,
  removedAt: row.removed_at,
  restoredAt: row.restored_at,
  ownerId: row.owner_id ?? "",
  engineDestination: row.engine_destination,
  hindsightBank: row.hindsight_bank,
});

interface RunRow {
  readonly night_key: string;
  readonly night: string;
  readonly occurrence_id: string;
  readonly bot_thread_id: string;
  readonly bot_name: string;
  readonly memory: string;
  readonly status: string;
  readonly lines_read: number;
  readonly removed: number;
  readonly capped: number;
  readonly failed: number;
  readonly not_checked_json: string;
  readonly started_at: string;
  readonly finished_at: string | null;
}

const parseStrings = (raw: string): ReadonlyArray<string> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
};

const runFromRow = (row: RunRow): CleanupRun => ({
  nightKey: row.night_key,
  night: row.night,
  occurrenceId: row.occurrence_id,
  botThreadId: row.bot_thread_id,
  botName: row.bot_name,
  memory: row.memory === "shared" ? "shared" : "own",
  status: row.status as CleanupRunStatus,
  linesRead: row.lines_read,
  removed: row.removed,
  capped: row.capped,
  failed: row.failed,
  notChecked: parseStrings(row.not_checked_json),
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

export const findCleanupRun = (sql: SqlClient.SqlClient, nightKey: string) =>
  sql<RunRow>`SELECT * FROM nuko_memory_cleanup_runs WHERE night_key = ${nightKey}`.pipe(
    Effect.map((rows) => (rows[0] === undefined ? null : runFromRow(rows[0]))),
  );

export const startCleanupRun = (
  sql: SqlClient.SqlClient,
  run: Pick<
    CleanupRun,
    "nightKey" | "night" | "occurrenceId" | "botThreadId" | "botName" | "memory" | "startedAt"
  >,
) =>
  sql`
    INSERT INTO nuko_memory_cleanup_runs (
      night_key, night, occurrence_id, bot_thread_id, bot_name, memory, status, started_at
    ) VALUES (
      ${run.nightKey}, ${run.night}, ${run.occurrenceId}, ${run.botThreadId}, ${run.botName},
      ${run.memory}, 'running', ${run.startedAt}
    )
    ON CONFLICT (night_key) DO UPDATE SET
      occurrence_id = excluded.occurrence_id, status = 'running', started_at = excluded.started_at
  `.pipe(Effect.asVoid);

export const finishCleanupRun = (
  sql: SqlClient.SqlClient,
  run: Pick<
    CleanupRun,
    "nightKey" | "status" | "linesRead" | "removed" | "capped" | "failed" | "notChecked"
  > & { readonly finishedAt: string },
) =>
  sql`
    UPDATE nuko_memory_cleanup_runs SET
      status = ${run.status}, lines_read = ${run.linesRead},
      -- A retried night keeps the removals its earlier attempts made: count the night's entries.
      removed = MAX(${run.removed}, (
        SELECT COUNT(*) FROM nuko_memory_cleanup_entries
        WHERE night_key = ${run.nightKey} AND status IN ('removed', 'restored')
      )),
      capped = ${run.capped}, failed = ${run.failed},
      not_checked_json = ${JSON.stringify(run.notChecked)}, finished_at = ${run.finishedAt}
    WHERE night_key = ${run.nightKey}
  `.pipe(Effect.asVoid);

/** How long a lease holds without a heartbeat. */
export const CLEANUP_LEASE_MS = 5 * 60_000;
const LEASE_NAME = "apply";

/** A fresh lease owner id for one applying run. */
export const makeLeaseOwnerId = (occurrenceId: string) =>
  `${occurrenceId}:${NodeCrypto.randomUUID()}`;

/**
 * Takes the one apply lease for `ownerId` until `nowMs + CLEANUP_LEASE_MS`, or renews it. Null
 * when another owner holds it unexpired: that owner's expiry instead.
 */
export const acquireCleanupLease = Effect.fn("NightlyCleanup.acquireLease")(function* (
  sql: SqlClient.SqlClient,
  ownerId: string,
  nowMs: number,
) {
  const rows = yield* sql<{ readonly owner_id: string }>`
    INSERT INTO nuko_memory_cleanup_leases (name, owner_id, expires_at_ms)
    VALUES (${LEASE_NAME}, ${ownerId}, ${nowMs + CLEANUP_LEASE_MS})
    ON CONFLICT (name) DO UPDATE SET
      owner_id = excluded.owner_id, expires_at_ms = excluded.expires_at_ms
    WHERE nuko_memory_cleanup_leases.owner_id = excluded.owner_id
      OR nuko_memory_cleanup_leases.expires_at_ms <= ${nowMs}
    RETURNING owner_id
  `;
  if (rows.length > 0) return { held: true as const };
  const holder = yield* sql<{ readonly expires_at_ms: number }>`
    SELECT expires_at_ms FROM nuko_memory_cleanup_leases WHERE name = ${LEASE_NAME}
  `;
  return { held: false as const, expiresAtMs: holder[0]?.expires_at_ms ?? nowMs };
});

/** Gives the lease up, only while `ownerId` holds it. */
export const releaseCleanupLease = (sql: SqlClient.SqlClient, ownerId: string) =>
  sql`
    UPDATE nuko_memory_cleanup_leases SET expires_at_ms = 0
    WHERE name = ${LEASE_NAME} AND owner_id = ${ownerId}
  `.pipe(Effect.asVoid);

/**
 * Statuses that count against the caps: a removal whose outcome is not known yet, done, or done
 * and undone. Only a removal confirmed not to have happened (`failed`) is released.
 */
const COUNTED = ["pending", "removed", "restored"] as const;

/** Who must hold the apply lease, unexpired at `nowMs`, for a log write to happen. */
export interface LeaseHolder {
  readonly ownerId: string;
  readonly nowMs: number;
}

const holdsLease = (sql: SqlClient.SqlClient, lease: LeaseHolder) => sql`
  EXISTS (
    SELECT 1 FROM nuko_memory_cleanup_leases
    WHERE name = ${LEASE_NAME} AND owner_id = ${lease.ownerId} AND expires_at_ms > ${lease.nowMs}
  )
`;

/**
 * Writes `entry` as `pending` before its engine is called, only while `lease` holds the apply
 * lease and its owner and the whole night stay under their caps; one statement, so concurrent runs
 * and retries cannot pass a cap. A `failed` entry with the same id is superseded. "exists" when the
 * line is already logged; "lease-lost" when another run holds the lease.
 */
export const reserveCleanupEntry = Effect.fn("NightlyCleanup.reserveEntry")(function* (
  sql: SqlClient.SqlClient,
  entry: Omit<CleanupEntry, "status" | "error" | "restoredAt">,
  caps: { readonly perOwner: number; readonly global: number },
  lease: LeaseHolder,
) {
  const existing = yield* findCleanupEntry(sql, entry.id);
  if (existing !== null && existing.status !== "failed") return "exists" as const;
  const rows = yield* sql<{ readonly id: string }>`
    INSERT INTO nuko_memory_cleanup_entries (
      id, night_key, cap_night, cap_owner, occurrence_id, bot_thread_id, bot_name, engine, memory,
      engine_ref, text, source, saved_at_ms, expires_at_ms, until_day, reason, detail, kept_ref,
      kept_text, status, error, removed_at, restored_at, owner_id, engine_destination,
      hindsight_bank
    )
    SELECT
      ${entry.id}, ${entry.nightKey}, ${entry.capNight}, ${entry.capOwner}, ${entry.occurrenceId},
      ${entry.botThreadId}, ${entry.botName}, ${entry.engine}, ${entry.memory}, ${entry.engineRef},
      ${entry.text}, ${entry.source}, ${entry.savedAtMs}, ${entry.expiresAtMs}, ${entry.untilDay},
      ${entry.reason}, ${entry.detail}, ${entry.keptRef}, ${entry.keptText}, 'pending', NULL,
      ${entry.removedAt}, NULL, ${entry.ownerId}, ${entry.engineDestination},
      ${entry.hindsightBank}
    WHERE ${holdsLease(sql, lease)}
    AND (
      SELECT COUNT(*) FROM nuko_memory_cleanup_entries
      WHERE cap_night = ${entry.capNight} AND cap_owner = ${entry.capOwner}
        AND status IN (${COUNTED[0]}, ${COUNTED[1]}, ${COUNTED[2]})
    ) < ${caps.perOwner}
    AND (
      SELECT COUNT(*) FROM nuko_memory_cleanup_entries
      WHERE cap_night = ${entry.capNight}
        AND status IN (${COUNTED[0]}, ${COUNTED[1]}, ${COUNTED[2]})
    ) < ${caps.global}
    ON CONFLICT (id) DO UPDATE SET
      occurrence_id = excluded.occurrence_id, text = excluded.text, reason = excluded.reason,
      detail = excluded.detail, kept_ref = excluded.kept_ref, kept_text = excluded.kept_text,
      status = 'pending', error = NULL, removed_at = excluded.removed_at,
      owner_id = excluded.owner_id, engine_destination = excluded.engine_destination,
      hindsight_bank = excluded.hindsight_bank
    WHERE nuko_memory_cleanup_entries.status = 'failed'
    RETURNING id
  `;
  if (rows.length > 0) return "reserved" as const;
  const held = yield* sql<{ readonly held: number }>`SELECT ${holdsLease(sql, lease)} AS held`;
  return held[0]?.held ? ("capped" as const) : ("lease-lost" as const);
});

/**
 * Settles a `pending` entry once its outcome is known: read back as invalidated (`removed`) or
 * still valid (`failed`, which releases its place under the caps). Only while `lease` holds the
 * apply lease; true when it changed the entry.
 */
export const settleCleanupEntry = (
  sql: SqlClient.SqlClient,
  id: string,
  status: "removed" | "failed",
  error: string | null,
  lease: LeaseHolder,
) =>
  sql<{ readonly id: string }>`
    UPDATE nuko_memory_cleanup_entries SET status = ${status}, error = ${error}
    WHERE id = ${id} AND status = 'pending' AND ${holdsLease(sql, lease)}
    RETURNING id
  `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Up to `limit` entries whose removal was started and never confirmed by a run other than
 * `ownerId`, least recently checked first (never checked before all), so runs rotate through
 * them. Called while `ownerId` holds the one lease, so every other owner's lease has expired.
 */
export const listPendingEntries = (sql: SqlClient.SqlClient, ownerId: string, limit: number) =>
  sql<EntryRow>`
    SELECT * FROM nuko_memory_cleanup_entries
    WHERE status = 'pending' AND owner_id <> ${ownerId}
    ORDER BY COALESCE(last_checked_at_ms, 0), removed_at, id
    LIMIT ${limit}
  `.pipe(Effect.map((rows) => rows.map(entryFromRow)));

/** Records that a reconciliation looked at a pending entry, only while `lease` holds the lease. */
export const markPendingEntryChecked = (sql: SqlClient.SqlClient, id: string, lease: LeaseHolder) =>
  sql`
    UPDATE nuko_memory_cleanup_entries SET last_checked_at_ms = ${lease.nowMs}
    WHERE id = ${id} AND status = 'pending' AND ${holdsLease(sql, lease)}
  `.pipe(Effect.asVoid);

export const findCleanupEntry = (sql: SqlClient.SqlClient, id: string) =>
  sql<EntryRow>`SELECT * FROM nuko_memory_cleanup_entries WHERE id = ${id}`.pipe(
    Effect.map((rows) => (rows[0] === undefined ? null : entryFromRow(rows[0]))),
  );

export const listCleanupEntries = (sql: SqlClient.SqlClient, nightKey: string) =>
  sql<EntryRow>`
    SELECT * FROM nuko_memory_cleanup_entries WHERE night_key = ${nightKey} ORDER BY removed_at, id
  `.pipe(Effect.map((rows) => rows.map(entryFromRow)));

const RECENT_DAYS = 14;
const RECENT_MAX = 100;

export const listRecentCleanupEntries = Effect.fn("NightlyCleanup.listRecent")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: string,
) {
  const since = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: RECENT_DAYS }));
  const rows = yield* sql<EntryRow>`
    SELECT * FROM nuko_memory_cleanup_entries
    WHERE status IN ('removed', 'restored') AND removed_at >= ${since}
      AND (memory = 'shared' OR bot_thread_id = ${botThreadId})
    ORDER BY removed_at DESC, id LIMIT ${RECENT_MAX}
  `;
  return rows.map(entryFromRow);
});

/**
 * Lines the owner restored with Undo, in one Bot's own memory or the shared one. None when the log
 * table was never created (a dry run creates nothing); any other read error fails.
 */
export const listRestoredEntries = Effect.fn("NightlyCleanup.listRestored")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: string,
  memory: "own" | "shared",
) {
  const table = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nuko_memory_cleanup_entries'
  `;
  if (table.length === 0) return [] as ReadonlyArray<CleanupEntry>;
  const rows = yield* sql<EntryRow>`
    SELECT * FROM nuko_memory_cleanup_entries
    WHERE status = 'restored' AND memory = ${memory}
      AND (${memory === "shared" ? 1 : 0} = 1 OR bot_thread_id = ${botThreadId})
  `;
  return rows.map(entryFromRow);
});

/**
 * Marks a removed entry restored, only while `lease` holds the apply lease; true only for the
 * call that changed it.
 */
export const markCleanupEntryRestored = (
  sql: SqlClient.SqlClient,
  id: string,
  restoredAt: string,
  lease: LeaseHolder,
) =>
  sql<{ readonly id: string }>`
    UPDATE nuko_memory_cleanup_entries SET status = 'restored', restored_at = ${restoredAt}
    WHERE id = ${id} AND status = 'removed' AND ${holdsLease(sql, lease)}
    RETURNING id
  `.pipe(Effect.map((rows) => rows.length > 0));

/** The latest nights' runs that finished at or after `since`, newest first. */
export const listCleanupRunsSince = (sql: SqlClient.SqlClient, since: string) =>
  sql<RunRow>`
    SELECT * FROM nuko_memory_cleanup_runs
    WHERE finished_at IS NOT NULL AND finished_at >= ${since}
    ORDER BY night DESC, night_key
  `.pipe(Effect.map((rows) => rows.map(runFromRow)));
