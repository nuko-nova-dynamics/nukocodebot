import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { CheckBackUntil } from "./until.ts";

export const MAX_SCHEDULED_CHECK_BACKS_PER_BOT = 20;
export const CHECK_BACK_MIN_DELAY_MS = 60_000; // 1 minute
export const CHECK_BACK_MAX_DELAY_MS = 90 * 24 * 60 * 60_000; // 90 days
export const CHECK_BACK_LATE_THRESHOLD_MS = 2 * 60_000; // 2 minutes
export const CHECK_BACK_NOTE_MAX_CHARS = 2_000;

export type CheckBackState = "scheduled" | "starting" | "sent" | "cancelled" | "dropped";
export type CheckBackSetBy = "owner" | "bot";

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
  /** Wakes early when this is true; `runAt` is then the deadline. */
  readonly until: CheckBackUntil | null;
  /** What the server observed when `until` came true, set once it did. */
  readonly untilMet: string | null;
  /** The last failed check of `until`, cleared by a successful one. */
  readonly untilError: string | null;
  readonly untilEnded: string | null;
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
  readonly until_json: string | null;
  readonly until_met: string | null;
  readonly until_error: string | null;
  readonly until_ended: string | null;
}

const UNTIL_COLUMNS = ["until_json", "until_met", "until_error", "until_ended"] as const;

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
  // Tables made before check-backs could wait on a condition lack these columns.
  for (const table of ["nuko_check_backs", "nuko_thread_reminders"] as const) {
    const columns = new Set(
      (yield* sql<{ readonly name: string }>`PRAGMA table_info(${sql.literal(table)})`).map(
        (row) => row.name,
      ),
    );
    for (const column of UNTIL_COLUMNS) {
      if (!columns.has(column)) {
        yield* sql`ALTER TABLE ${sql.literal(table)} ADD COLUMN ${sql.literal(column)} TEXT`;
      }
    }
    // Rows from before the owner setting name the owner after the first owner.
    yield* sql`UPDATE ${sql.literal(table)} SET set_by = 'owner' WHERE set_by = 'julio'`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_check_backs_state_run_at
    ON nuko_check_backs (state, run_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_thread_reminders_state_run_at
    ON nuko_thread_reminders (state, run_at)
  `;
});

const decodeUntil = Schema.decodeUnknownOption(Schema.fromJsonString(CheckBackUntil));

const fromRow = (row: CheckBackRow): CheckBackRecord => ({
  checkBackId: row.check_back_id,
  botThreadId: ThreadId.make(row.bot_thread_id),
  targetThreadId: row.target_thread_id === null ? null : ThreadId.make(row.target_thread_id),
  runAt: row.run_at,
  note: row.note,
  noSync: row.no_sync !== 0,
  state: row.state as CheckBackState,
  startingAt: row.starting_at,
  setBy: row.set_by === "owner" ? "owner" : "bot",
  createdAt: row.created_at,
  wakeId: row.wake_id,
  sentAt: row.sent_at,
  until: row.until_json === null ? null : Option.getOrNull(decodeUntil(row.until_json)),
  untilMet: row.until_met,
  untilError: row.until_error,
  untilEnded: row.until_ended,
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
    readonly until: CheckBackUntil | null;
  },
) => {
  const untilJson = input.until === null ? null : JSON.stringify(input.until);
  return (
    input.targetThreadId !== null
      ? sql<{ readonly check_back_id: string }>`
        INSERT INTO nuko_thread_reminders (
          check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json
        )
        SELECT
          ${input.checkBackId}, ${input.botThreadId}, ${input.targetThreadId}, ${input.runAt},
          ${input.note}, ${input.noSync ? 1 : 0}, 'scheduled', NULL, ${input.setBy},
          ${input.createdAt}, ${input.wakeId}, NULL, ${untilJson}
        WHERE (
          (SELECT COUNT(*) FROM nuko_check_backs WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
          + (SELECT COUNT(*) FROM nuko_thread_reminders WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
        ) < ${MAX_SCHEDULED_CHECK_BACKS_PER_BOT}
        RETURNING check_back_id
      `
      : sql<{ readonly check_back_id: string }>`
        INSERT INTO nuko_check_backs (
          check_back_id, bot_thread_id, run_at, note, state, starting_at, set_by, created_at, wake_id, sent_at, until_json
        )
        SELECT
          ${input.checkBackId}, ${input.botThreadId}, ${input.runAt},
          ${input.note}, 'scheduled', NULL, ${input.setBy},
          ${input.createdAt}, ${input.wakeId}, NULL, ${untilJson}
        WHERE (
          (SELECT COUNT(*) FROM nuko_check_backs WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
          + (SELECT COUNT(*) FROM nuko_thread_reminders WHERE bot_thread_id = ${input.botThreadId} AND state = 'scheduled')
        ) < ${MAX_SCHEDULED_CHECK_BACKS_PER_BOT}
        RETURNING check_back_id
      `
  ).pipe(Effect.map((rows) => rows.length > 0));
};

export const listBotCheckBacks = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  includeSettled = false,
  targetThreadId?: ThreadId,
) =>
  (targetThreadId !== undefined
    ? includeSettled
      ? sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId} AND target_thread_id = ${targetThreadId}
          ORDER BY run_at DESC LIMIT 30
        `
      : sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId}
            AND target_thread_id = ${targetThreadId}
            AND state IN ('scheduled', 'starting')
          ORDER BY run_at ASC
        `
    : includeSettled
      ? sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
          FROM nuko_check_backs
          WHERE bot_thread_id = ${botThreadId}
          UNION ALL
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId}
          ORDER BY run_at DESC LIMIT 30
        `
      : sql<CheckBackRow>`
          SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
          FROM nuko_check_backs
          WHERE bot_thread_id = ${botThreadId} AND state IN ('scheduled', 'starting')
          UNION ALL
          SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
          FROM nuko_thread_reminders
          WHERE bot_thread_id = ${botThreadId} AND state IN ('scheduled', 'starting')
          ORDER BY run_at ASC
        `
  ).pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map(fromRow)),
  );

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
    SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
    FROM nuko_check_backs
    WHERE state = 'starting' OR (state = 'scheduled' AND run_at <= ${nowIso})
    UNION ALL
    SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
    FROM nuko_thread_reminders
    WHERE state = 'starting' OR (state = 'scheduled' AND run_at <= ${nowIso})
    ORDER BY run_at ASC
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map(fromRow)),
  );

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

/** Scheduled check-backs that wait on a condition and have not reached their deadline. */
export const listWaitingCheckBacks = (sql: SqlClient.SqlClient, nowIso: string) =>
  sql<CheckBackRow>`
    SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
    FROM nuko_check_backs
    WHERE state = 'scheduled' AND until_json IS NOT NULL AND run_at > ${nowIso}
    UNION ALL
    SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
    FROM nuko_thread_reminders
    WHERE state = 'scheduled' AND until_json IS NOT NULL AND run_at > ${nowIso}
    ORDER BY run_at ASC
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map(fromRow)),
  );

/** Records the last check of a waiting check-back's condition: its error, or null after a clean check. */
export const recordUntilCheck = (
  sql: SqlClient.SqlClient,
  row: Pick<CheckBackRecord, "checkBackId" | "targetThreadId">,
  error: string | null,
) =>
  row.targetThreadId !== null
    ? sql`
        UPDATE nuko_thread_reminders SET until_error = ${error}
        WHERE check_back_id = ${row.checkBackId} AND state = 'scheduled'
      `
    : sql`
        UPDATE nuko_check_backs SET until_error = ${error}
        WHERE check_back_id = ${row.checkBackId} AND state = 'scheduled'
      `;

/** Atomic at-most-once claim of a check-back whose condition came true before its deadline. */
export const claimMetCheckBack = (
  sql: SqlClient.SqlClient,
  row: Pick<CheckBackRecord, "checkBackId" | "targetThreadId">,
  nowIso: string,
  observed: string,
) =>
  (row.targetThreadId !== null
    ? sql<{ readonly check_back_id: string }>`
        UPDATE nuko_thread_reminders
        SET state = 'starting', starting_at = ${nowIso}, until_met = ${observed}, until_error = NULL
        WHERE check_back_id = ${row.checkBackId} AND state = 'scheduled' AND run_at > ${nowIso}
        RETURNING check_back_id
      `
    : sql<{ readonly check_back_id: string }>`
        UPDATE nuko_check_backs
        SET state = 'starting', starting_at = ${nowIso}, until_met = ${observed}, until_error = NULL
        WHERE check_back_id = ${row.checkBackId} AND state = 'scheduled' AND run_at > ${nowIso}
        RETURNING check_back_id
      `
  ).pipe(Effect.map((rows) => rows.length > 0));

const ROWS = (sql: SqlClient.SqlClient) => sql`
  SELECT check_back_id, bot_thread_id, NULL AS target_thread_id, run_at, note, 1 AS no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
  FROM nuko_check_backs
  UNION ALL
  SELECT check_back_id, bot_thread_id, target_thread_id, run_at, note, no_sync, state, starting_at, set_by, created_at, wake_id, sent_at, until_json, until_met, until_error, until_ended
  FROM nuko_thread_reminders
`;

export const checkBackOfWake = (sql: SqlClient.SqlClient, wakeId: string) =>
  sql<CheckBackRow>`SELECT * FROM (${ROWS(sql)}) WHERE wake_id = ${wakeId}`.pipe(
    Effect.map(([row]) => (row === undefined ? undefined : fromRow(row))),
  );

export const listCheckBacksWaitingInQueue = (sql: SqlClient.SqlClient) =>
  sql<CheckBackRow>`
    SELECT * FROM (${ROWS(sql)}) AS sent
    WHERE state = 'sent' AND until_json IS NOT NULL AND until_ended IS NULL AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.status = 'queued' AND run.thread_id = COALESCE(sent.target_thread_id, sent.bot_thread_id)
        AND json_extract(run.payload_json, '$.userMessageId') = sent.wake_id
    )
  `.pipe(Effect.map((rows) => rows.map(fromRow)));

export const recordUntilEnded = (
  sql: SqlClient.SqlClient,
  row: Pick<CheckBackRecord, "checkBackId" | "targetThreadId">,
  endedAt: string,
) =>
  sql`
    UPDATE ${sql.literal(row.targetThreadId === null ? "nuko_check_backs" : "nuko_thread_reminders")}
    SET until_ended = ${endedAt} WHERE check_back_id = ${row.checkBackId}
  `.pipe(Effect.asVoid);
