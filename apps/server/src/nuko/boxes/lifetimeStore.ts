import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * What the owner knows about a ready box's thread, kept apart from `nuko_boxes` so the box core
 * and its lifetime grow without touching each other's rows. One row per `nuko_boxes` row.
 */
export interface BoxLifetimeRow {
  readonly box_row_id: string;
  /** 1 while the owner believes a turn runs there and reads it every minute; 0 while idle. */
  readonly watching: number;
  /** One more read after a turn ended, for a settle that applies at turn end. */
  readonly tail_read: number;
  readonly last_read_at: string | null;
  /** The box thread's `updatedAt` at the last read: the delete compares against it. */
  readonly thread_updated_at: string | null;
  readonly turn_ended_at: string | null;
  readonly settled_at: string | null;
  readonly last_pr_check_at: string | null;
  /** Why the box is kept against the rules (work that would be lost), until the owner decides. */
  readonly held_reason: string | null;
  readonly held_question_id: string | null;
  /** The owner said keep it: no automatic delete, the sweep included. */
  readonly kept_by_julio: number;
  readonly delete_reason: string | null;
  readonly archive_path: string | null;
  readonly final_cost_usd: number | null;
  readonly last_error: string | null;
}

export interface BoxPullRequestRow {
  readonly box_row_id: string;
  readonly url: string;
  /** open, closed or merged; null until read. */
  readonly state: string | null;
  readonly checked_at: string | null;
}

const initialized = new WeakSet<SqlClient.SqlClient>();

/** Nuko's own tables (SPEC rule 2): `CREATE TABLE IF NOT EXISTS`, outside upstream migrations. */
export const ensureLifetimeTables = Effect.fn("Nuko.boxLifetimeTables")(function* (
  sql: SqlClient.SqlClient,
) {
  if (initialized.has(sql)) return;
  yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_box_lifetime (
        box_row_id TEXT PRIMARY KEY,
        watching INTEGER NOT NULL DEFAULT 1,
        tail_read INTEGER NOT NULL DEFAULT 0,
        last_read_at TEXT,
        thread_updated_at TEXT,
        turn_ended_at TEXT,
        settled_at TEXT,
        last_pr_check_at TEXT,
        held_reason TEXT,
        held_question_id TEXT,
        kept_by_julio INTEGER NOT NULL DEFAULT 0,
        delete_reason TEXT,
        archive_path TEXT,
        final_cost_usd REAL,
        last_error TEXT
      )
    `;
  yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_box_pull_requests (
        box_row_id TEXT NOT NULL,
        url TEXT NOT NULL,
        state TEXT,
        checked_at TEXT,
        PRIMARY KEY (box_row_id, url)
      )
    `;
  initialized.add(sql);
});

/** The row, made on first use: a box that just became ready runs its first turn. */
export const readLifetime = (sql: SqlClient.SqlClient, boxRowId: string) =>
  sql`INSERT OR IGNORE INTO nuko_box_lifetime (box_row_id) VALUES (${boxRowId})`.pipe(
    Effect.andThen(
      sql<BoxLifetimeRow>`SELECT * FROM nuko_box_lifetime WHERE box_row_id = ${boxRowId}`,
    ),
    Effect.map((rows) => rows[0]!),
  );

type LifetimeFields = Partial<Omit<BoxLifetimeRow, "box_row_id">>;

export const updateLifetime = (
  sql: SqlClient.SqlClient,
  boxRowId: string,
  fields: LifetimeFields,
) =>
  readLifetime(sql, boxRowId).pipe(
    Effect.flatMap((row) => {
      const next = { ...row, ...fields };
      return sql`
        UPDATE nuko_box_lifetime SET watching = ${next.watching}, tail_read = ${next.tail_read},
          last_read_at = ${next.last_read_at}, thread_updated_at = ${next.thread_updated_at},
          turn_ended_at = ${next.turn_ended_at}, settled_at = ${next.settled_at},
          last_pr_check_at = ${next.last_pr_check_at}, held_reason = ${next.held_reason},
          held_question_id = ${next.held_question_id}, kept_by_julio = ${next.kept_by_julio},
          delete_reason = ${next.delete_reason}, archive_path = ${next.archive_path},
          final_cost_usd = ${next.final_cost_usd}, last_error = ${next.last_error}
        WHERE box_row_id = ${boxRowId}
      `;
    }),
    Effect.asVoid,
  );

export const pullRequestsOf = (sql: SqlClient.SqlClient, boxRowId: string) =>
  sql<BoxPullRequestRow>`
    SELECT * FROM nuko_box_pull_requests WHERE box_row_id = ${boxRowId} ORDER BY url
  `;

/**
 * Records a pull request the box thread listed. The box's own state is a cache: it fills an
 * unknown state and may say merged, but never overrides what GitHub said for a known one.
 */
export const recordLinkedPullRequest = (
  sql: SqlClient.SqlClient,
  boxRowId: string,
  url: string,
  state: string | null,
  checkedAt: string | null,
) => sql`
  INSERT INTO nuko_box_pull_requests (box_row_id, url, state, checked_at)
  VALUES (${boxRowId}, ${url}, ${state}, ${checkedAt})
  ON CONFLICT (box_row_id, url) DO UPDATE SET
    state = CASE
      WHEN nuko_box_pull_requests.state IS NULL OR excluded.state = 'merged'
        THEN COALESCE(excluded.state, nuko_box_pull_requests.state)
      ELSE nuko_box_pull_requests.state END,
    checked_at = COALESCE(excluded.checked_at, nuko_box_pull_requests.checked_at)
`;

/** A pull request's state as GitHub answered it on this device. */
export const upsertPullRequest = (
  sql: SqlClient.SqlClient,
  boxRowId: string,
  url: string,
  state: string | null,
  checkedAt: string | null,
) => sql`
  INSERT INTO nuko_box_pull_requests (box_row_id, url, state, checked_at)
  VALUES (${boxRowId}, ${url}, ${state}, ${checkedAt})
  ON CONFLICT (box_row_id, url) DO UPDATE SET
    state = COALESCE(excluded.state, nuko_box_pull_requests.state),
    checked_at = COALESCE(excluded.checked_at, nuko_box_pull_requests.checked_at)
`;
