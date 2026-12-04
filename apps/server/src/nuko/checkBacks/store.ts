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
  readonly runAt: string;
  readonly note: string;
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
  readonly run_at: string;
  readonly note: string;
  readonly state: string;
  readonly starting_at: string | null;
  readonly set_by: string;
  readonly created_at: string;
  readonly wake_id: string;
  readonly sent_at: string | null;
}

export const ensureCheckBacksTable = (sql: SqlClient.SqlClient) => sql`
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

const fromRow = (row: CheckBackRow): CheckBackRecord => ({
  checkBackId: row.check_back_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  runAt: row.run_at,
  note: row.note,
  state: row.state as CheckBackState,
  startingAt: row.starting_at,
  setBy: row.set_by === "julio" ? "julio" : "bot",
  createdAt: row.created_at,
  wakeId: row.wake_id,
  sentAt: row.sent_at,
});

/** Atomic cap check + insert so concurrent tool calls can never exceed MAX_SCHEDULED_CHECK_BACKS_PER_BOT. */
export const insertCheckBackIfUnderCap = (
  sql: SqlClient.SqlClient,
  input: {
    readonly checkBackId: string;
    readonly botThreadId: ThreadId;
    readonly runAt: string;
    readonly note: string;
    readonly setBy: CheckBackSetBy;
    readonly createdAt: string;
    readonly wakeId: string;
  },
) =>
  sql<{ readonly check_back_id: string }>`
    INSERT INTO nuko_check_backs (
      check_back_id, bot_thread_id, run_at, note, state, starting_at, set_by, created_at, wake_id, sent_at
    )
    SELECT
      ${input.checkBackId}, ${input.botThreadId}, ${input.runAt}, ${input.note},
      'scheduled', NULL, ${input.setBy}, ${input.createdAt}, ${input.wakeId}, NULL
    WHERE (
      SELECT COUNT(*) FROM nuko_check_backs
      WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled'
    ) < ${MAX_SCHEDULED_CHECK_BACKS_PER_BOT}
    RETURNING check_back_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const listBotCheckBacks = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  includeSettled = false,
) =>
  (includeSettled
    ? sql<CheckBackRow>`
        SELECT * FROM nuko_check_backs
        WHERE bot_thread_id = ${botThreadId}
        ORDER BY run_at DESC LIMIT 30
      `
    : sql<CheckBackRow>`
        SELECT * FROM nuko_check_backs
        WHERE bot_thread_id = ${botThreadId} AND state IN ('scheduled', 'starting')
        ORDER BY run_at ASC
      `
  ).pipe(Effect.map((rows) => rows.map(fromRow)));

export const cancelCheckBack = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  checkBackId: string,
) =>
  sql<{ readonly check_back_id: string }>`
    UPDATE nuko_check_backs
    SET state = 'cancelled'
    WHERE check_back_id = ${checkBackId}
      AND bot_thread_id = ${botThreadId}
      AND state IN ('scheduled', 'starting')
    RETURNING check_back_id
  `.pipe(Effect.map((rows) => rows.length > 0));

/** Lists due scheduled check-backs and any interrupted `starting` rows that need recovery. */
export const listDueOrStartingCheckBacks = (sql: SqlClient.SqlClient, nowIso: string) =>
  sql<CheckBackRow>`
    SELECT * FROM nuko_check_backs
    WHERE state = 'starting' OR (state = 'scheduled' AND run_at <= ${nowIso})
    ORDER BY run_at ASC
  `.pipe(Effect.map((rows) => rows.map(fromRow)));

/** Atomic at-most-once claim before sending a wake. Returns true only for the single winner. */
export const claimCheckBack = (sql: SqlClient.SqlClient, checkBackId: string, nowIso: string) =>
  sql<{ readonly check_back_id: string }>`
    UPDATE nuko_check_backs
    SET state = 'starting', starting_at = ${nowIso}
    WHERE check_back_id = ${checkBackId}
      AND state = 'scheduled'
      AND run_at <= ${nowIso}
    RETURNING check_back_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const finishCheckBack = (
  sql: SqlClient.SqlClient,
  checkBackId: string,
  state: "sent" | "dropped",
  at: string,
) => sql`
  UPDATE nuko_check_backs
  SET state = ${state}, sent_at = ${state === "sent" ? at : null}
  WHERE check_back_id = ${checkBackId} AND state = 'starting'
`;
