import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const MAX_SCHEDULED_CHECK_BACKS_PER_BOT = 20;
export const CHECK_BACK_MIN_DELAY_MS = 60_000; // 1 minute
export const CHECK_BACK_MAX_DELAY_MS = 90 * 24 * 60 * 60_000; // 90 days
export const CHECK_BACK_LATE_THRESHOLD_MS = 2 * 60_000; // 2 minutes

export type CheckBackState = "scheduled" | "starting" | "sent" | "cancelled" | "dropped";
export type CheckBackSetBy = "julio" | "bot";

export interface CheckBackRecord {
  readonly checkBackId: string;
  readonly botThreadId: ThreadId;
  /** Optional target thread for thread-scoped reminders; null means Bot-level check-back. */
  readonly targetThreadId: ThreadId | null;
  readonly runAt: string;
  readonly note: string;
  readonly noSync: boolean;
  readonly state: CheckBackState;
  readonly startingAt: string | null;
  readonly setBy: CheckBackSetBy;
  readonly createdAt: string;
  readonly wakeId: string;
  readonly sentAt: string | null;
}

interface CheckBackRow {
  readonly check_back_id: string;
  readonly bot_thread_id: string;
  readonly target_thread_id: string | null;
  readonly run_at: string;
  readonly note: string;
  readonly no_sync: number | null;
  readonly state: string;
  readonly starting_at: string | null;
  readonly set_by: string;
  readonly created_at: string;
  readonly wake_id: string;
  readonly sent_at: string | null;
}

export const ensureCheckBacksTable = Effect.fn("CheckBackStore.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  // Keep `nuko_check_backs` untouched for Bot-level check-backs so downgrading to an older server
  // never reads thread-scoped reminders into the Bot's main thread.
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_check_backs (
      check_back_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      run_at TEXT NOT NULL,
      note TEXT NOT NULL,
      state TEXT NOT NULL,
      starting_at TEXT,
      set_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      wake_id TEXT NOT NULL,
      sent_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_thread_reminders (
      check_back_id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      run_at TEXT NOT NULL,
      note TEXT NOT NULL,
      no_sync INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL,
      starting_at TEXT,
      set_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      wake_id TEXT NOT NULL,
      sent_at TEXT
    )
  `;
});

const fromRow = (row: CheckBackRow): CheckBackRecord => ({
  checkBackId: row.check_back_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  targetThreadId: row.target_thread_id === null ? null : ThreadId.make(row.target_thread_id),
  runAt: row.run_at,
  note: row.note,
  noSync: row.no_sync !== 0,
  state: row.state as CheckBackState,
  startingAt: row.starting_at,
  setBy: row.set_by === "julio" ? "julio" : "bot",
  createdAt: row.created_at,
  wakeId: row.wake_id,
  sentAt: row.sent_at,
});

/** Atomic cap check across both Bot check-backs and thread reminders + insert. */
export const insertCheckBackIfUnderCap = (
  sql: SqlClient.SqlClient,
  input: {
    readonly checkBackId: string;
    readonly botThreadId: ThreadId;
    readonly targetThreadId: ThreadId | null;
    readonly runAt: string;
    readonly note: string;
    readonly noSync: boolean;
    readonly setBy: CheckBackSetBy;
    readonly createdAt: string;
    readonly wakeId: string;
  },
) =>
  (input.targetThreadId !== null
    ? sql<{ readonly check_back_id: string }>`
        INSERT INTO nuko_thread_reminders (
          check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
        )
        SELECT
          ${input.checkBackId}, ${input.botThreadId}, ${input.targetThreadId}, ${input.runAt},
          ${input.note}, ${input.noSync ? 1 : 0}, 'scheduled', NULL, ${input.setBy},
          ${input.createdAt}, ${input.wakeId}, NULL
        WHERE (
          (SELECT COUNT(*) FROM nuko_check_backs WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
          + (SELECT COUNT(*) FROM nuko_thread_reminders WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
        ) < ${MAX_SCHEDULED_CHECK_BACKS_PER_BOT}
        RETURNING check_back_id
      `
    : sql<{ readonly check_back_id: string }>`
        INSERT INTO nuko_check_backs (
          check_back_id, bot_thread_id, run_at, note, state, starting_at, set_by, created_at, wake_id, sent_at
        )
        SELECT
          ${input.checkBackId}, ${input.botThreadId}, ${input.runAt},
          ${input.note}, 'scheduled', NULL, ${input.setBy},
          ${input.createdAt}, ${input.wakeId}, NULL
        WHERE (
          (SELECT COUNT(*) FROM nuko_check_backs WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
          + (SELECT COUNT(*) FROM nuko_thread_reminders WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
        ) < ${MAX_SCHEDULED_CHECK_BACKS_PER_BOT}
        RETURNING check_back_id
      `
  ).pipe(Effect.map((rows) => rows.length > 0));

export const listBotCheckBacks = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  includeSettled = false,
  targetThreadId?: ThreadId,
) =>
  (targetThreadId !== undefined
    ? includeSettled
      ? sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId} AND target_thread_id = ${targetThreadId}
          ORDER BY run_at DESC LIMIT 30
        `
      : sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId}
            AND target_thread_id = ${targetThreadId}
            AND state IN ('scheduled', 'starting')
          ORDER BY run_at ASC
        `
    : includeSettled
      ? sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
          FROM nuko_check_backs
          WHERE bot_thread_id = ${botThreadId}
          UNION ALL
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId}
          ORDER BY run_at DESC LIMIT 30
        `
      : sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
          FROM nuko_check_backs
          WHERE bot_thread_id = ${botThreadId} AND state IN ('scheduled', 'starting')
          UNION ALL
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId} AND state IN ('scheduled', 'starting')
          ORDER BY run_at ASC
        `
  ).pipe(Effect.map((rows) => rows.map(fromRow)));

export const cancelCheckBack = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  checkBackId: string,
  targetThreadId?: ThreadId,
) =>
  targetThreadId !== undefined
    ? sql<{ readonly check_back_id: string }>`
        UPDATE nuko_thread_reminders
        SET state = 'cancelled'
        WHERE check_back_id = ${checkBackId}
          AND bot_thread_id = ${botThreadId}
          AND target_thread_id = ${targetThreadId}
          AND state IN ('scheduled', 'starting')
        RETURNING check_back_id
      `.pipe(Effect.map((rows) => rows.length > 0))
    : sql.withTransaction(
        Effect.gen(function* () {
          const botRows = yield* sql<{ readonly check_back_id: string }>`
            UPDATE nuko_check_backs
            SET state = 'cancelled'
            WHERE check_back_id = ${checkBackId}
              AND bot_thread_id = ${botThreadId}
              AND state IN ('scheduled', 'starting')
            RETURNING check_back_id
          `;
          if (botRows.length > 0) return true;
          const threadRows = yield* sql<{ readonly check_back_id: string }>`
            UPDATE nuko_thread_reminders
            SET state = 'cancelled'
            WHERE check_back_id = ${checkBackId}
              AND bot_thread_id = ${botThreadId}
              AND state IN ('scheduled', 'starting')
            RETURNING check_back_id
          `;
          return threadRows.length > 0;
        }),
      );

/** Lists due scheduled check-backs & thread reminders and any interrupted `starting` rows that need recovery. */
export const listDueOrStartingCheckBacks = (sql: SqlClient.SqlClient, nowIso: string) =>
  sql<CheckBackRow>`
    SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
    FROM nuko_check_backs
    WHERE state = 'starting' OR (state = 'scheduled' AND run_at <= ${nowIso})
    UNION ALL
    SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at
    FROM nuko_thread_reminders
    WHERE state = 'starting' OR (state = 'scheduled' AND run_at <= ${nowIso})
    ORDER BY run_at ASC
  `.pipe(Effect.map((rows) => rows.map(fromRow)));

/** Atomic at-most-once claim before sending a wake. Returns true only for the single winner. */
export const claimCheckBack = (
  sql: SqlClient.SqlClient,
  row: Pick<CheckBackRecord, "checkBackId" | "targetThreadId">,
  nowIso: string,
) =>
  (row.targetThreadId !== null
    ? sql<{ readonly check_back_id: string }>`
        UPDATE nuko_thread_reminders
        SET state = 'starting', starting_at = ${nowIso}
        WHERE check_back_id = ${row.checkBackId}
          AND state = 'scheduled'
          AND run_at <= ${nowIso}
        RETURNING check_back_id
      `
    : sql<{ readonly check_back_id: string }>`
        UPDATE nuko_check_backs
        SET state = 'starting', starting_at = ${nowIso}
        WHERE check_back_id = ${row.checkBackId}
          AND state = 'scheduled'
          AND run_at <= ${nowIso}
        RETURNING check_back_id
      `
  ).pipe(Effect.map((rows) => rows.length > 0));

export const finishCheckBack = (
  sql: SqlClient.SqlClient,
  row: Pick<CheckBackRecord, "checkBackId" | "targetThreadId">,
  state: "sent" | "dropped",
  at: string,
) =>
  row.targetThreadId !== null
    ? sql`
        UPDATE nuko_thread_reminders
        SET state = ${state}, sent_at = ${state === "sent" ? at : null}
        WHERE check_back_id = ${row.checkBackId} AND state = 'starting'
      `
    : sql`
        UPDATE nuko_check_backs
        SET state = ${state}, sent_at = ${state === "sent" ? at : null}
        WHERE check_back_id = ${row.checkBackId} AND state = 'starting'
      `;
