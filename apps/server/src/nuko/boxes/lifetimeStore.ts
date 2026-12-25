import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
  /**
   * When the box was first kept for its work. Its own Bot has until `held_at` plus an hour to save
   * or discard the work; only then does the owner get a card. Null on rows held before this.
   */
  readonly held_at: string | null;
  /** The one card the owner gets for the box; never a second, whatever happens to this one. */
  readonly held_question_id: string | null;
  /**
   * 1 while the look its Bot's settle asked for is owed with the owner's card open: a delete that
   * stopped halfway goes on, across restarts, until the box goes or is held again.
   * `reopen` is 1 from before a delete closes the box to clients until its checkpoint takes over,
   * or the box answered that it is open again: whatever stopped the delete, later passes open it.
   */
  readonly finishing: number;
  readonly reopen: number;
  /** The owner said keep it: no automatic delete, the sweep included. */
  readonly kept_by_owner: number;
  readonly delete_reason: string | null;
  readonly archive_path: string | null;
  readonly answer_read_item: string | null;
  readonly unread_answer: string | null;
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
        kept_by_owner INTEGER NOT NULL DEFAULT 0,
        delete_reason TEXT,
        archive_path TEXT,
        final_cost_usd REAL,
        last_error TEXT
      )
    `;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_box_lifetime)`).map(
      (row) => row.name,
    ),
  );
  // Tables from before the owner setting name the owner's column and value after the first owner.
  if (columns.has("kept_by_julio"))
    yield* sql`ALTER TABLE nuko_box_lifetime RENAME COLUMN kept_by_julio TO kept_by_owner`;
  yield* sql`UPDATE nuko_box_lifetime SET delete_reason = 'owner' WHERE delete_reason = 'julio'`;
  if (!columns.has("held_at")) yield* sql`ALTER TABLE nuko_box_lifetime ADD COLUMN held_at TEXT`;
  if (!columns.has("finishing"))
    yield* sql`ALTER TABLE nuko_box_lifetime ADD COLUMN finishing INTEGER NOT NULL DEFAULT 0`;
  if (!columns.has("reopen")) {
    yield* sql`ALTER TABLE nuko_box_lifetime ADD COLUMN reopen INTEGER NOT NULL DEFAULT 0`;
    yield* sql`UPDATE nuko_box_lifetime SET reopen = 1 WHERE held_reason IS NOT NULL`;
  }
  for (const column of ["answer_read_item", "unread_answer"])
    if (!columns.has(column))
      yield* sql`ALTER TABLE nuko_box_lifetime ADD COLUMN ${sql(column)} TEXT`;
  // A box with no ledger row gets one card for its life, across restarts.
  yield* sql`
      CREATE TABLE IF NOT EXISTS nuko_box_orphan_cards (
        box_id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL,
        caller_thread_id TEXT,
        raised_at TEXT NOT NULL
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
  sql<BoxLifetimeRow>`SELECT * FROM nuko_box_lifetime WHERE box_row_id = ${boxRowId}`.pipe(
    NodeSqliteClient.readOnly,
    Effect.flatMap((rows) =>
      rows[0] !== undefined
        ? Effect.succeed(rows[0])
        : sql`INSERT OR IGNORE INTO nuko_box_lifetime (box_row_id) VALUES (${boxRowId})`.pipe(
            Effect.andThen(
              sql<BoxLifetimeRow>`SELECT * FROM nuko_box_lifetime WHERE box_row_id = ${boxRowId}`,
            ),
            Effect.map((inserted) => inserted[0]!),
          ),
    ),
  );

type LifetimeFields = Partial<Omit<BoxLifetimeRow, "box_row_id">>;

export const updateLifetime = (
  sql: SqlClient.SqlClient,
  boxRowId: string,
  fields: LifetimeFields,
) =>
  readLifetime(sql, boxRowId).pipe(
    Effect.andThen(
      sql`UPDATE nuko_box_lifetime SET ${sql.update(fields)} WHERE box_row_id = ${boxRowId}`,
    ),
    Effect.asVoid,
  );

export const pullRequestsOf = (sql: SqlClient.SqlClient, boxRowId: string) =>
  sql<BoxPullRequestRow>`
    SELECT * FROM nuko_box_pull_requests WHERE box_row_id = ${boxRowId} ORDER BY url
  `.pipe(NodeSqliteClient.readOnly);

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

export interface BoxOrphanCardRow {
  readonly box_id: string;
  readonly question_id: string;
  readonly caller_thread_id: string | null;
  readonly raised_at: string;
}

export const readOrphanCard = (sql: SqlClient.SqlClient, boxId: string) =>
  sql<BoxOrphanCardRow>`SELECT * FROM nuko_box_orphan_cards WHERE box_id = ${boxId}`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0] ?? null),
  );

export const recordOrphanCard = (sql: SqlClient.SqlClient, row: BoxOrphanCardRow) => sql`
  INSERT OR IGNORE INTO nuko_box_orphan_cards (box_id, question_id, caller_thread_id, raised_at)
  VALUES (${row.box_id}, ${row.question_id}, ${row.caller_thread_id}, ${row.raised_at})
`;

export const orphanCards = (sql: SqlClient.SqlClient) =>
  sql<BoxOrphanCardRow>`SELECT * FROM nuko_box_orphan_cards ORDER BY raised_at`.pipe(
    NodeSqliteClient.readOnly,
  );

/** Once its box is gone: no box can raise a card under that id again. */
export const forgetOrphanCard = (sql: SqlClient.SqlClient, boxId: string) =>
  sql`DELETE FROM nuko_box_orphan_cards WHERE box_id = ${boxId}`;
