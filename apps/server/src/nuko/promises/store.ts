import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * What the owner promised other people in a Bot's chat, until it is done. Promises in his sent mail
 * are read fresh by the morning brief and never stored; a note that one is done is.
 */
export const ensurePromisesTable = Effect.fn("Nuko.ensurePromisesTable")(function* (
  sql: SqlClient.SqlClient,
) {
  // Before the owner setting the table was named after the first owner; its rows move over once.
  // One transaction, so two first uses at once cannot both try the rename.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const legacy = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
          AND name IN ('nuko_julio_promises', 'nuko_owner_promises')
      `;
      if (legacy.length === 1 && legacy[0]!.name === "nuko_julio_promises")
        yield* sql`ALTER TABLE nuko_julio_promises RENAME TO nuko_owner_promises`;
    }),
  );
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_owner_promises (
      id TEXT PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      text TEXT NOT NULL,
      who TEXT NOT NULL,
      source TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      made_at TEXT NOT NULL,
      due TEXT,
      state TEXT NOT NULL DEFAULT 'open',
      done_at TEXT,
      done_note TEXT
    )
  `;
});

export interface PromiseRow {
  readonly id: string;
  readonly bot_thread_id: string;
  readonly text: string;
  readonly who: string;
  /** `chat`: the owner said it to a Bot; `mail`: a note that a promise in his sent mail is done. */
  readonly source: "chat" | "mail";
  readonly source_ref: string;
  readonly made_at: string;
  readonly due: string | null;
  readonly state: "open" | "done";
  readonly done_at: string | null;
  readonly done_note: string | null;
}

const OPEN_PROMISES_LIMIT = 30;
const DONE_KEPT_DAYS = 14;

export const listOpenPromises = (sql: SqlClient.SqlClient) =>
  sql<PromiseRow>`
    SELECT * FROM nuko_owner_promises WHERE state = 'open'
    ORDER BY COALESCE(due, made_at) LIMIT ${OPEN_PROMISES_LIMIT}
  `;

/**
 * Open promises whose text or person holds `query`, for one past the first page. Matched here, not
 * with SQLite's LIKE, which folds only ASCII case ("álvaro" would miss "Álvaro").
 */
export const searchOpenPromises = (sql: SqlClient.SqlClient, query: string) => {
  // Full case folding: "Weiß", "WEISS" and "WEIẞ" all fold to "weiss"; lowercasing alone misses.
  // Lowercasing first maps a capital sharp s ("ẞ") to "ß", which upper-casing then spells "SS".
  const fold = (value: string) => value.normalize("NFKC").toLowerCase().toUpperCase().toLowerCase();
  const needle = fold(query);
  return sql<PromiseRow>`
    SELECT * FROM nuko_owner_promises WHERE state = 'open' ORDER BY COALESCE(due, made_at)
  `.pipe(
    Effect.map((rows) =>
      rows
        .filter((row) => fold(row.text).includes(needle) || fold(row.who).includes(needle))
        .slice(0, OPEN_PROMISES_LIMIT),
    ),
  );
};

/** How many are open, for the brief to say how many it was not shown. */
export const countOpenPromises = (sql: SqlClient.SqlClient) =>
  sql<{ open: number }>`
    SELECT COUNT(*) AS open FROM nuko_owner_promises WHERE state = 'open'
  `.pipe(Effect.map((rows) => rows[0]?.open ?? 0));

/** Settled in the last two weeks: the brief leaves the mail they describe out. */
export const listRecentlyDone = (sql: SqlClient.SqlClient, now: DateTime.Utc) =>
  sql<PromiseRow>`
    SELECT * FROM nuko_owner_promises
    WHERE state = 'done' AND done_at >= ${DateTime.formatIso(DateTime.subtract(now, { days: DONE_KEPT_DAYS }))}
    ORDER BY done_at DESC LIMIT ${OPEN_PROMISES_LIMIT}
  `;

/** The same promise to the same person from the same message is kept once. */
export const findOpenPromise = (
  sql: SqlClient.SqlClient,
  sourceRef: string,
  text: string,
  who: string,
) =>
  sql<PromiseRow>`
    SELECT * FROM nuko_owner_promises
    WHERE source_ref = ${sourceRef} AND text = ${text} AND who = ${who} AND state = 'open'
  `.pipe(Effect.map((rows) => rows[0] ?? null));

export const insertPromise = (sql: SqlClient.SqlClient, row: PromiseRow) =>
  sql`
    INSERT INTO nuko_owner_promises
      (id, bot_thread_id, text, who, source, source_ref, made_at, due, state, done_at, done_note)
    VALUES (${row.id}, ${row.bot_thread_id}, ${row.text}, ${row.who}, ${row.source},
      ${row.source_ref}, ${row.made_at}, ${row.due}, ${row.state}, ${row.done_at}, ${row.done_note})
  `.pipe(Effect.asVoid);

/** Settles an open promise once; false when there is none by that id. */
export const settlePromise = (sql: SqlClient.SqlClient, id: string, at: string, note: string) =>
  sql<{ id: string }>`
    UPDATE nuko_owner_promises SET state = 'done', done_at = ${at}, done_note = ${note}
    WHERE id = ${id} AND state = 'open'
    RETURNING id
  `.pipe(Effect.map((rows) => rows.length > 0));
