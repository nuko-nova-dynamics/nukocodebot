import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type {
  DayReviewCall,
  DayReviewFinding,
  DayReviewMachineCount,
  DayReviewRecord,
  DayReviewResolved,
  DayReviewStatus,
} from "./types.ts";

/** The day review's only table: one row per dream occurrence. */
export const ensureDayReviewTable = Effect.fn("DayReview.ensureTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_day_reviews (
      occurrence_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      bot_thread_id TEXT NOT NULL,
      window_start TEXT NOT NULL,
      window_end TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      findings_json TEXT NOT NULL,
      calls_json TEXT NOT NULL,
      machines_json TEXT NOT NULL,
      not_checked_json TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      rsi_sent_json TEXT NOT NULL DEFAULT '[]'
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_day_reviews_task_started_idx
    ON nuko_day_reviews (task_id, started_at)
  `;
  // nuko: what settled in the window, for the nightly memory cleanup; added after the table.
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_day_reviews)`;
  if (!columns.some((column) => column.name === "resolved_json")) {
    yield* sql.unsafe(
      "ALTER TABLE nuko_day_reviews ADD COLUMN resolved_json TEXT NOT NULL DEFAULT '[]'",
    );
  }
  if (!columns.some((column) => column.name === "shared_from")) {
    yield* sql.unsafe("ALTER TABLE nuko_day_reviews ADD COLUMN shared_from TEXT");
  }
});

interface DayReviewRow {
  readonly occurrence_id: string;
  readonly task_id: string;
  readonly bot_thread_id: string;
  readonly window_start: string;
  readonly window_end: string;
  readonly started_at: string;
  readonly finished_at: string;
  readonly status: string;
  readonly error: string | null;
  readonly findings_json: string;
  readonly calls_json: string;
  readonly machines_json: string;
  readonly not_checked_json: string;
  readonly rsi_sent_json: string;
  readonly resolved_json?: string | null;
  readonly shared_from?: string | null;
}

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const parseArray = <A>(raw: string): ReadonlyArray<A> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<A>) : [];
  } catch {
    return [];
  }
};

const fromRow = (row: DayReviewRow): DayReviewRecord => ({
  occurrenceId: row.occurrence_id,
  taskId: row.task_id,
  botThreadId: row.bot_thread_id,
  windowStart: row.window_start,
  windowEnd: row.window_end,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  status: row.status as DayReviewStatus,
  error: row.error,
  findings: parseArray<DayReviewFinding>(row.findings_json),
  calls: parseArray<DayReviewCall>(row.calls_json),
  machines: parseArray<DayReviewMachineCount>(row.machines_json),
  notChecked: parseArray<string>(row.not_checked_json),
  resolved: parseArray<DayReviewResolved>(row.resolved_json ?? "[]"),
  sharedFrom: row.shared_from ?? null,
});

export const findDayReview = (sql: SqlClient.SqlClient, occurrenceId: string) =>
  sql<DayReviewRow>`
    SELECT * FROM nuko_day_reviews WHERE occurrence_id = ${occurrenceId}
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : fromRow(rows[0]))));

/** The latest earlier review on this machine: its start opens the next window. */
export const previousDayReview = (sql: SqlClient.SqlClient, occurrenceId: string) =>
  sql<DayReviewRow>`
    SELECT * FROM nuko_day_reviews
    WHERE occurrence_id <> ${occurrenceId}
    ORDER BY started_at DESC
    LIMIT 1
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : fromRow(rows[0]))));

export const sharedDayReview = (sql: SqlClient.SqlClient, occurrenceId: string, since: string) =>
  sql<DayReviewRow>`
    SELECT * FROM nuko_day_reviews
    WHERE occurrence_id <> ${occurrenceId} AND started_at >= ${since}
      AND status IN ('completed', 'partial')
    ORDER BY started_at DESC
    LIMIT 1
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : fromRow(rows[0]))));

export const botHasDayReview = (
  sql: SqlClient.SqlClient,
  botThreadId: string,
  sourceOccurrenceId: string,
) =>
  sql<{ readonly one: number }>`
    SELECT 1 AS one FROM nuko_day_reviews
    WHERE bot_thread_id = ${botThreadId}
      AND (occurrence_id = ${sourceOccurrenceId} OR shared_from = ${sourceOccurrenceId})
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));

/** The latest `limit` earlier reviews of this routine, newest first. */
export const recentDayReviews = (
  sql: SqlClient.SqlClient,
  taskId: string,
  occurrenceId: string,
  limit: number,
) =>
  sql<DayReviewRow>`
    SELECT * FROM nuko_day_reviews
    WHERE task_id = ${taskId} AND occurrence_id <> ${occurrenceId}
    ORDER BY started_at DESC
    LIMIT ${limit}
  `.pipe(Effect.map((rows) => rows.map(fromRow)));

const sum = (values: ReadonlyArray<number | null>) =>
  values.reduce<number>((total, value) => total + (value ?? 0), 0);

/** Saves a review once; a replay of the same occurrence keeps the first record. */
export const saveDayReview = Effect.fn("DayReview.save")(function* (
  sql: SqlClient.SqlClient,
  record: DayReviewRecord,
) {
  yield* sql`
    INSERT INTO nuko_day_reviews (
      occurrence_id, task_id, bot_thread_id, window_start, window_end, started_at, finished_at,
      status, error, findings_json, calls_json, machines_json, not_checked_json,
      input_tokens, output_tokens, cost_usd, resolved_json, shared_from
    ) VALUES (
      ${record.occurrenceId}, ${record.taskId}, ${record.botThreadId}, ${record.windowStart},
      ${record.windowEnd}, ${record.startedAt}, ${record.finishedAt}, ${record.status},
      ${record.error}, ${encodeJson(record.findings)}, ${encodeJson(record.calls)},
      ${encodeJson(record.machines)}, ${encodeJson(record.notChecked)},
      ${sum(record.calls.map((call) => call.inputTokens))},
      ${sum(record.calls.map((call) => call.outputTokens))},
      ${sum(record.calls.map((call) => call.costUsd))},
      ${encodeJson(record.resolved ?? [])}, ${record.sharedFrom ?? null}
    )
    ON CONFLICT (occurrence_id) DO NOTHING
  `;
  return (yield* findDayReview(sql, record.occurrenceId)) ?? record;
});

/** Finding fingerprints this occurrence already sent to RSI. */
export const readRsiSent = (sql: SqlClient.SqlClient, occurrenceId: string) =>
  sql<{ readonly rsi_sent_json: string }>`
    SELECT rsi_sent_json FROM nuko_day_reviews WHERE occurrence_id = ${occurrenceId}
  `.pipe(
    Effect.map(
      (rows) => new Set(rows[0] === undefined ? [] : parseArray<string>(rows[0].rsi_sent_json)),
    ),
  );

export const writeRsiSent = (
  sql: SqlClient.SqlClient,
  occurrenceId: string,
  sent: ReadonlySet<string>,
) =>
  sql`
    UPDATE nuko_day_reviews SET rsi_sent_json = ${encodeJson([...sent].toSorted())}
    WHERE occurrence_id = ${occurrenceId}
  `.pipe(Effect.asVoid);
