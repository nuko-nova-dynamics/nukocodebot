import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { type BoxShape, boxCostUsd, overlapMs } from "./cost.ts";
import type { InstaboxBox } from "./instabox.ts";
import { daySpendUsd, dayStartMs } from "./limits.ts";
import type { BoxRow } from "./store.ts";

/** How often boxes are looked at (`instabox get` or `ls`; reads never wake a box). */
export const OBSERVE_EVERY_MS = 5 * 60_000;

/**
 * Between two looks a run's start or end is unknown. It is taken to be halfway, but never more
 * than one look away from what was seen, so a server that was down for hours adds no hours.
 */
const GUESS_CAP_MS = OBSERVE_EVERY_MS;

/** States in which instabox bills vCPUs and memory: the box holds a running VM. */
const RUNNING_STATES = new Set(["running", "starting", "resuming", "restarting", "suspending"]);

export const isRunningState = (state: string) => RUNNING_STATES.has(state);

/** One row per instabox box seen: what it is, and when it was last seen in which state. */
interface UsageRow {
  readonly box_id: string;
  readonly box_name: string;
  readonly vcpus: number;
  readonly mem_mib: number;
  readonly disk_gib: number;
  readonly managed_by: string | null;
  readonly created_ms: number;
  readonly last_state: string;
  readonly last_seen_ms: number;
  readonly gone_ms: number | null;
  /**
   * 1 when a look at instabox recorded the box; 0 for a row written from the ledger alone (a box
   * gone before any look), which says nothing about how long it ran.
   */
  readonly observed: number;
}

/** A running interval. An open one was running when last seen, `ended_ms` being that look. */
interface RunRow {
  readonly box_id: string;
  readonly started_ms: number;
  readonly ended_ms: number;
  readonly open: number;
}

const initialized = new WeakSet<SqlClient.SqlClient>();

/**
 * Nuko's own tables for what boxes cost, next to the ledger. The spend watcher fills them for
 * every worker box in the org; elsewhere they hold this server's own ledger boxes.
 */
export const ensureUsageTables = Effect.fn("Nuko.boxEnsureUsageTables")(function* (
  sql: SqlClient.SqlClient,
) {
  if (initialized.has(sql)) return;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_box_usage (
      box_id TEXT PRIMARY KEY,
      box_name TEXT NOT NULL,
      vcpus INTEGER NOT NULL,
      mem_mib INTEGER NOT NULL,
      disk_gib INTEGER NOT NULL,
      managed_by TEXT,
      created_ms INTEGER NOT NULL,
      last_state TEXT NOT NULL,
      last_seen_ms INTEGER NOT NULL,
      gone_ms INTEGER,
      observed INTEGER NOT NULL DEFAULT 1
    )
  `;
  const columns = (yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_box_usage)`).map(
    (column) => column.name,
  );
  if (!columns.includes("observed"))
    yield* sql`ALTER TABLE nuko_box_usage ADD COLUMN observed INTEGER NOT NULL DEFAULT 1`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_box_usage_live
    ON nuko_box_usage (observed, created_ms, box_id)
    WHERE gone_ms IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_box_usage_gone
    ON nuko_box_usage (gone_ms, created_ms, box_id)
    WHERE observed = 1 AND gone_ms IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_box_runs (
      box_id TEXT NOT NULL,
      started_ms INTEGER NOT NULL,
      ended_ms INTEGER NOT NULL,
      open INTEGER NOT NULL,
      PRIMARY KEY (box_id, started_ms)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_box_runs_started ON nuko_box_runs (started_ms)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_box_runs_ended ON nuko_box_runs (ended_ms, started_ms, open, box_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_box_runs_open ON nuko_box_runs (started_ms, ended_ms, box_id) WHERE open = 1`;
  initialized.add(sql);
});

const ms = (iso: string | null | undefined) => {
  if (iso === null || iso === undefined || iso === "") return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
};

/** Where a run that was not seen ending is taken to end. */
const guessedEnd = (open: RunRow, atMs: number) =>
  open.ended_ms + Math.min(Math.max(0, atMs - open.ended_ms) / 2, GUESS_CAP_MS);

const closeRun = (sql: SqlClient.SqlClient, open: RunRow, endMs: number) =>
  sql`
    UPDATE nuko_box_runs SET ended_ms = ${Math.max(open.ended_ms, endMs)}, open = 0
    WHERE box_id = ${open.box_id} AND started_ms = ${open.started_ms}
  `;

const readRow = (sql: SqlClient.SqlClient, boxId: string) =>
  Effect.all([
    sql<UsageRow>`SELECT * FROM nuko_box_usage WHERE box_id = ${boxId}`,
    sql<RunRow>`SELECT * FROM nuko_box_runs WHERE box_id = ${boxId} AND open = 1`,
  ]).pipe(Effect.map(([usage, open]) => ({ usage: usage[0], open: open[0] })));

/**
 * Records one look at a box at `atMs`: extends its run, closes one that ended (at the pause in
 * `updatedAt`, else halfway), starts one at `runStartedAt`. `synthetic`: written from the ledger.
 * The ledger's delete wins: a look answering after it never reopens the box or charges past it.
 */
export const recordObservation = (
  sql: SqlClient.SqlClient,
  box: InstaboxBox,
  atMs: number,
  options: { readonly synthetic?: boolean } = {},
) =>
  // One transaction: a delete cannot land between the ledger read and the usage writes.
  sql.withTransaction(recordObservationNow(sql, box, atMs, options));

const recordObservationNow = Effect.fn("Nuko.boxRecordObservation")(function* (
  sql: SqlClient.SqlClient,
  box: InstaboxBox,
  atMs: number,
  options: { readonly synthetic?: boolean },
) {
  const { usage, open } = yield* readRow(sql, box.id);
  if (usage !== undefined && atMs < usage.last_seen_ms) return;
  const ledger = yield* sql<{ readonly ended_at: string }>`
    SELECT ended_at FROM nuko_boxes WHERE box_id = ${box.id} AND ended_at IS NOT NULL
  `;
  const deletedMs = ms(ledger[0]?.ended_at);
  if (deletedMs !== null) {
    if (usage !== undefined && usage.gone_ms !== null) return;
    if (atMs >= deletedMs) {
      yield* recordGone(sql, box.id, atMs, deletedMs);
      return;
    }
  }
  const running = isRunningState(box.state);
  const runStart = ms(box.runStartedAt);
  const updated = ms(box.updatedAt);
  const sameRun =
    open !== undefined && running && (runStart === null || runStart === open.started_ms);
  if (open !== undefined) {
    if (sameRun) {
      yield* sql`
        UPDATE nuko_box_runs SET ended_ms = ${atMs}
        WHERE box_id = ${open.box_id} AND started_ms = ${open.started_ms}
      `;
    } else {
      let end = guessedEnd(open, atMs);
      // A box seen paused says when it paused.
      if (!running && updated !== null && updated > open.ended_ms && updated <= atMs) end = updated;
      // A box seen in a new run ended the old one before the new one started.
      if (running && runStart !== null) end = Math.min(end, runStart);
      yield* closeRun(sql, open, end);
    }
  }
  if (running && !sameRun) {
    const unseenStart =
      usage === undefined
        ? Math.max(dayStartMs(atMs), ms(box.createdAt) ?? atMs)
        : atMs - Math.min(Math.max(0, atMs - usage.last_seen_ms) / 2, GUESS_CAP_MS);
    const start = Math.min(atMs, runStart ?? unseenStart);
    yield* sql`
      INSERT INTO nuko_box_runs (box_id, started_ms, ended_ms, open)
      VALUES (${box.id}, ${start}, ${atMs}, 1)
      ON CONFLICT (box_id, started_ms) DO UPDATE SET ended_ms = excluded.ended_ms, open = 1
    `;
  }
  const vcpus = box.vcpus ?? usage?.vcpus ?? 4;
  const row: UsageRow = {
    box_id: box.id,
    box_name: box.name || usage?.box_name || box.id,
    vcpus,
    mem_mib: box.memMib ?? usage?.mem_mib ?? vcpus * 2048,
    disk_gib: box.diskGib ?? usage?.disk_gib ?? 40,
    managed_by: box.metadata["managed-by"] ?? usage?.managed_by ?? null,
    created_ms: Math.min(atMs, ms(box.createdAt) ?? usage?.created_ms ?? atMs),
    last_state: box.state,
    last_seen_ms: atMs,
    gone_ms: box.state === "deleted" ? atMs : null,
    observed: options.synthetic === true ? 0 : 1,
  };
  yield* sql`
    INSERT INTO nuko_box_usage (box_id, box_name, vcpus, mem_mib, disk_gib, managed_by, created_ms,
      last_state, last_seen_ms, gone_ms, observed)
    VALUES (${row.box_id}, ${row.box_name}, ${row.vcpus}, ${row.mem_mib}, ${row.disk_gib},
      ${row.managed_by}, ${row.created_ms}, ${row.last_state}, ${row.last_seen_ms}, ${row.gone_ms},
      ${row.observed})
    ON CONFLICT (box_id) DO UPDATE SET box_name = excluded.box_name, vcpus = excluded.vcpus,
      mem_mib = excluded.mem_mib, disk_gib = excluded.disk_gib, managed_by = excluded.managed_by,
      created_ms = excluded.created_ms, last_state = excluded.last_state,
      last_seen_ms = excluded.last_seen_ms, gone_ms = excluded.gone_ms,
      observed = MAX(nuko_box_usage.observed, excluded.observed)
  `;
  // A look from before the delete, recorded after it: saved closed at the delete.
  if (deletedMs !== null) yield* recordGone(sql, box.id, atMs, deletedMs);
});

/**
 * A box instabox no longer has: its run, if any, ends, and its disk stops costing. `deletedAtMs`
 * is when the ledger saw it deleted; without it, the box is taken to be gone halfway between the
 * last look and `atMs`, at most one look after it was last seen.
 */
export const recordGone = Effect.fn("Nuko.boxRecordGone")(function* (
  sql: SqlClient.SqlClient,
  boxId: string,
  atMs: number,
  deletedAtMs?: number,
) {
  const { usage, open } = yield* readRow(sql, boxId);
  if (usage === undefined || usage.gone_ms !== null) return;
  const goneMs = Math.max(
    usage.last_seen_ms,
    deletedAtMs ??
      usage.last_seen_ms + Math.min(Math.max(0, atMs - usage.last_seen_ms) / 2, GUESS_CAP_MS),
  );
  if (open !== undefined) yield* closeRun(sql, open, Math.min(goneMs, guessedEnd(open, atMs)));
  yield* sql`
    UPDATE nuko_box_usage SET gone_ms = ${goneMs}, last_state = 'deleted' WHERE box_id = ${boxId}
  `;
});

/** Boxes recorded as still existing. */
export const liveUsageBoxIds = (sql: SqlClient.SqlClient) =>
  sql<{ readonly box_id: string }>`SELECT box_id FROM nuko_box_usage WHERE gone_ms IS NULL`.pipe(
    Effect.map((rows) => rows.map((row) => row.box_id)),
  );

/** What one box cost and ran inside a window. */
export interface BoxWindowUsage {
  readonly boxId: string;
  readonly runningMs: number;
  readonly existingMs: number;
  readonly costUsd: number;
}

/** A box's running and existing time inside `[fromMs, toMs)`, an open run reaching `nowMs`. */
export const windowUsage = (
  usage: Pick<UsageRow, "box_id" | "vcpus" | "mem_mib" | "disk_gib" | "created_ms" | "gone_ms">,
  runs: ReadonlyArray<Pick<RunRow, "started_ms" | "ended_ms" | "open">>,
  window: { readonly fromMs: number; readonly toMs: number; readonly nowMs: number },
): BoxWindowUsage => {
  let runningMs = 0;
  for (const run of runs) {
    // Between looks, a box seen running is taken to run on, for at most one look.
    const end = run.open === 1 ? Math.min(window.nowMs, run.ended_ms + GUESS_CAP_MS) : run.ended_ms;
    runningMs += overlapMs(run.started_ms, end, window.fromMs, window.toMs);
  }
  const existingMs = overlapMs(
    usage.created_ms,
    usage.gone_ms ?? window.nowMs,
    window.fromMs,
    window.toMs,
  );
  const shape: BoxShape = { vcpus: usage.vcpus, memMib: usage.mem_mib, diskGib: usage.disk_gib };
  return {
    boxId: usage.box_id,
    runningMs,
    existingMs,
    costUsd: boxCostUsd(shape, { runningMs, existingMs }),
  };
};

/** Spend of a set of boxes inside a window. */
export interface SpendSummary {
  /** Boxes that existed at some point in the window. */
  readonly boxes: number;
  readonly runningHours: number;
  readonly usd: number;
  readonly perBox: ReadonlyArray<BoxWindowUsage>;
}

/**
 * Spend inside `[fromMs, toMs)` from the recorded looks: every worker box in the org when
 * `orgWide` (the spend watcher records them), else only this server's ledger boxes.
 */
export const readSpend = Effect.fn("Nuko.boxReadSpend")(function* (
  sql: SqlClient.SqlClient,
  window: { readonly fromMs: number; readonly toMs: number; readonly nowMs: number },
  orgWide: boolean,
) {
  const usages = orgWide
    ? yield* sql<UsageRow>`
        SELECT * FROM nuko_box_usage
        WHERE rowid IN (
          SELECT rowid FROM nuko_box_usage
          WHERE observed = 1 AND gone_ms IS NULL AND created_ms < ${window.toMs}
          UNION ALL
          SELECT rowid FROM nuko_box_usage
          WHERE observed = 1 AND gone_ms IS NOT NULL AND gone_ms > ${window.fromMs}
            AND created_ms < ${window.toMs}
        )
        ORDER BY rowid
      `
    : yield* sql<UsageRow>`
        SELECT * FROM nuko_box_usage
        WHERE rowid IN (
          SELECT rowid FROM nuko_box_usage
          WHERE observed = 1 AND gone_ms IS NULL AND created_ms < ${window.toMs}
            AND box_id IN (SELECT box_id FROM nuko_boxes WHERE box_id IS NOT NULL)
          UNION ALL
          SELECT rowid FROM nuko_box_usage
          WHERE observed = 1 AND gone_ms IS NOT NULL AND gone_ms > ${window.fromMs}
            AND created_ms < ${window.toMs}
            AND box_id IN (SELECT box_id FROM nuko_boxes WHERE box_id IS NOT NULL)
        )
        ORDER BY rowid
      `;
  const runs = yield* sql<RunRow>`
    SELECT box_id, started_ms, ended_ms, open FROM nuko_box_runs
    WHERE open = 1 AND started_ms < ${window.toMs}
    UNION ALL
    SELECT box_id, started_ms, ended_ms, open FROM nuko_box_runs
    WHERE open != 1 AND ended_ms > ${window.fromMs} AND started_ms < ${window.toMs}
  `;
  const byBox = new Map<string, Array<RunRow>>();
  for (const run of runs) {
    const list = byBox.get(run.box_id) ?? [];
    list.push(run);
    byBox.set(run.box_id, list);
  }
  const perBox = usages
    .map((usage) => windowUsage(usage, byBox.get(usage.box_id) ?? [], window))
    .filter((box) => box.existingMs > 0 || box.runningMs > 0);
  return {
    boxes: perBox.length,
    runningHours: perBox.reduce((total, box) => total + box.runningMs, 0) / 3_600_000,
    usd: perBox.reduce((total, box) => total + box.costUsd, 0),
    perBox,
  } satisfies SpendSummary;
});

/**
 * The recorded looks at one box, for its badge and its final cost; null when no look at instabox
 * recorded it (a row written from the ledger alone is none), so callers price it as running.
 */
export const readBoxUsage = Effect.fn("Nuko.boxReadUsage")(function* (
  sql: SqlClient.SqlClient,
  boxId: string,
) {
  const usage = (yield* sql<UsageRow>`SELECT * FROM nuko_box_usage WHERE box_id = ${boxId}`)[0];
  if (usage === undefined || usage.observed === 0) return null;
  const runs = yield* sql<RunRow>`SELECT * FROM nuko_box_runs WHERE box_id = ${boxId}`;
  return { usage, runs };
});

/**
 * The day's box spend for the daily stop: recorded looks since local midnight (org-wide where the
 * spend watcher runs), plus ledger boxes no look has recorded yet (or recorded only from the
 * ledger), priced as running all along.
 */
export const todaySpendUsd = Effect.fn("Nuko.boxTodaySpend")(function* (
  sql: SqlClient.SqlClient,
  nowMs: number,
  orgWide: boolean,
) {
  yield* ensureUsageTables(sql);
  const fromMs = dayStartMs(nowMs);
  const recorded = yield* readSpend(sql, { fromMs, toMs: nowMs, nowMs }, orgWide);
  const unseen = yield* sql<BoxRow>`
    SELECT * FROM nuko_boxes WHERE box_id IS NOT NULL
      AND box_id NOT IN (SELECT box_id FROM nuko_box_usage WHERE observed = 1)
  `;
  return recorded.usd + daySpendUsd(unseen, nowMs);
});
