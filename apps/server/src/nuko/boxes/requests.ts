import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * A child box a thread on this box asked for; a box has no instabox credential, so its owner makes
 * it. pending → attaching → delegated (task runs there), handed (linked; the thread starts the task
 * itself) or failed.
 */
export type BoxRequestState = "pending" | "attaching" | "delegated" | "handed" | "failed";

export interface BoxRequestRow {
  readonly id: string;
  /** The thread here whose child the box is for. */
  readonly thread_id: string;
  readonly box_name: string;
  readonly size: number;
  /** The `delegate_task` input without `box`, as JSON. */
  readonly input_json: string;
  /** The thread's caller scope parts that delegation needs, as JSON. */
  readonly scope_json: string;
  /** `{ remoteUrl, title, branch }` of the thread's checkout, as JSON. */
  readonly repository_json: string;
  /** The requesting thread's switch size when on: the child box's threads inherit it. */
  readonly switch_size: number | null;
  readonly state: BoxRequestState;
  readonly environment_id: string | null;
  readonly box_url: string | null;
  readonly task_id: string | null;
  readonly child_thread_id: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const initialized = new WeakSet<SqlClient.SqlClient>();

export const requestStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (initialized.has(sql)) return sql;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_box_requests (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      box_name TEXT NOT NULL,
      size INTEGER NOT NULL,
      input_json TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      repository_json TEXT NOT NULL,
      switch_size INTEGER,
      state TEXT NOT NULL,
      environment_id TEXT,
      box_url TEXT,
      task_id TEXT,
      child_thread_id TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_box_requests_environment ON nuko_box_requests (environment_id, created_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_box_requests_state_created ON nuko_box_requests (state, created_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_box_requests_updated ON nuko_box_requests (updated_at)`;
  initialized.add(sql);
  return sql;
});

export const insertRequest = (
  sql: SqlClient.SqlClient,
  row: Pick<
    BoxRequestRow,
    | "id"
    | "thread_id"
    | "box_name"
    | "size"
    | "input_json"
    | "scope_json"
    | "repository_json"
    | "switch_size"
    | "created_at"
  >,
) =>
  sql`
  INSERT INTO nuko_box_requests (id, thread_id, box_name, size, input_json, scope_json,
    repository_json, switch_size, state, created_at, updated_at)
  VALUES (${row.id}, ${row.thread_id}, ${row.box_name}, ${row.size}, ${row.input_json},
    ${row.scope_json}, ${row.repository_json}, ${row.switch_size}, 'pending', ${row.created_at},
    ${row.created_at})
`.pipe(Effect.asVoid);

export const readRequest = (sql: SqlClient.SqlClient, id: string) =>
  sql<BoxRequestRow>`SELECT * FROM nuko_box_requests WHERE id = ${id}`.pipe(
    Effect.map((rows) => rows[0]),
  );

/**
 * Requests the owner still has to act on or finish: everything not yet settled for a day, and a
 * delegated task's box while it is linked here, so the owner hears when a long task ends.
 */
export const openRequests = (sql: SqlClient.SqlClient, sinceIso: string) =>
  sql<BoxRequestRow>`
    SELECT * FROM nuko_box_requests
    WHERE rowid IN (
      SELECT rowid FROM nuko_box_requests WHERE state IN ('pending', 'attaching')
      UNION ALL
      SELECT rowid FROM nuko_box_requests WHERE updated_at > ${sinceIso}
      UNION ALL
      SELECT rowid FROM nuko_box_requests WHERE state = 'delegated' AND box_url IS NOT NULL
    )
    ORDER BY created_at, rowid
  `;

/** The request whose child box has this environment, any state. */
export const requestForChild = (sql: SqlClient.SqlClient, environmentId: string) =>
  sql<BoxRequestRow>`
    SELECT * FROM nuko_box_requests WHERE environment_id = ${environmentId}
    ORDER BY created_at DESC LIMIT 1
  `.pipe(Effect.map((rows) => rows[0]));

/** Attached boxes, so a restart marks them managed again. */
export const attachedRequests = (sql: SqlClient.SqlClient) =>
  sql<BoxRequestRow>`
    SELECT * FROM nuko_box_requests
    WHERE environment_id IS NOT NULL AND box_url IS NOT NULL AND state != 'failed'
  `;

export const updateRequest = (
  sql: SqlClient.SqlClient,
  id: string,
  fields: Partial<
    Pick<
      BoxRequestRow,
      | "state"
      | "environment_id"
      | "box_url"
      | "task_id"
      | "child_thread_id"
      | "last_error"
      | "updated_at"
    >
  >,
) =>
  readRequest(sql, id).pipe(
    Effect.flatMap((row) => {
      if (row === undefined) return Effect.void;
      const next = { ...row, ...fields };
      return sql`
        UPDATE nuko_box_requests SET state = ${next.state}, environment_id = ${next.environment_id},
          box_url = ${next.box_url}, task_id = ${next.task_id},
          child_thread_id = ${next.child_thread_id}, last_error = ${next.last_error},
          updated_at = ${next.updated_at}
        WHERE id = ${id}
      `.pipe(Effect.asVoid);
    }),
  );
