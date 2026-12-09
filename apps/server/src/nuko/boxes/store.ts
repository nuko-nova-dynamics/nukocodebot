import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * One row per box Nuko made or tried to make. The row id is the instabox idempotency key, so a
 * create retried after a restart finds the same box.
 */
export type BoxState = "creating" | "ready" | "failed" | "deleted";

export interface BoxRow {
  readonly id: string;
  readonly box_id: string | null;
  readonly box_name: string;
  readonly size: number;
  readonly owner_environment: string;
  readonly caller_thread_id: string;
  readonly parent_thread_id: string | null;
  readonly depth: number;
  readonly environment_id: string | null;
  readonly box_url: string | null;
  readonly thread_id: string | null;
  readonly state: BoxState;
  readonly step: string;
  readonly last_error: string | null;
  readonly expires_at: string;
  readonly created_at: string;
  readonly ready_at: string | null;
  readonly ended_at: string | null;
}

const initialized = new WeakSet<SqlClient.SqlClient>();

/** Nuko's own table, created here like `nuko_routines`, so upstream migration numbers never collide. */
export const boxStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (initialized.has(sql)) return sql;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_boxes (
      id TEXT PRIMARY KEY,
      box_id TEXT,
      box_name TEXT NOT NULL,
      size INTEGER NOT NULL,
      owner_environment TEXT NOT NULL,
      caller_thread_id TEXT NOT NULL,
      parent_thread_id TEXT,
      depth INTEGER NOT NULL DEFAULT 1,
      environment_id TEXT,
      box_url TEXT,
      thread_id TEXT,
      state TEXT NOT NULL,
      step TEXT NOT NULL,
      last_error TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ready_at TEXT,
      ended_at TEXT
    )
  `;
  initialized.add(sql);
  return sql;
});

export const insertBox = (
  sql: SqlClient.SqlClient,
  row: Pick<
    BoxRow,
    | "id"
    | "box_name"
    | "size"
    | "owner_environment"
    | "caller_thread_id"
    | "parent_thread_id"
    | "depth"
    | "expires_at"
    | "created_at"
  >,
) => sql`
  INSERT INTO nuko_boxes (id, box_name, size, owner_environment, caller_thread_id, parent_thread_id,
    depth, state, step, expires_at, created_at)
  VALUES (${row.id}, ${row.box_name}, ${row.size}, ${row.owner_environment}, ${row.caller_thread_id},
    ${row.parent_thread_id}, ${row.depth}, 'creating', 'create', ${row.expires_at}, ${row.created_at})
`;

export const readBox = (sql: SqlClient.SqlClient, id: string) =>
  sql<BoxRow>`SELECT * FROM nuko_boxes WHERE id = ${id}`.pipe(Effect.map((rows) => rows[0]));

export const boxesIn = (sql: SqlClient.SqlClient, state: BoxState) =>
  sql<BoxRow>`SELECT * FROM nuko_boxes WHERE state = ${state} ORDER BY created_at`;

/** Rows that ran at some point since `sinceIso`, for the day's spend. */
export const boxesRunningSince = (sql: SqlClient.SqlClient, sinceIso: string) =>
  sql<BoxRow>`
    SELECT * FROM nuko_boxes
    WHERE box_id IS NOT NULL AND (ended_at IS NULL OR ended_at > ${sinceIso})
  `;

export const updateBox = (
  sql: SqlClient.SqlClient,
  id: string,
  fields: Partial<
    Pick<
      BoxRow,
      | "box_id"
      | "environment_id"
      | "box_url"
      | "thread_id"
      | "state"
      | "step"
      | "last_error"
      | "ready_at"
      | "ended_at"
    >
  >,
) =>
  readBox(sql, id).pipe(
    Effect.flatMap((row) => {
      if (row === undefined) return Effect.void;
      const next = { ...row, ...fields };
      return sql`
        UPDATE nuko_boxes SET box_id = ${next.box_id}, environment_id = ${next.environment_id},
          box_url = ${next.box_url}, thread_id = ${next.thread_id}, state = ${next.state},
          step = ${next.step}, last_error = ${next.last_error}, ready_at = ${next.ready_at},
          ended_at = ${next.ended_at}
        WHERE id = ${id}
      `.pipe(Effect.asVoid);
    }),
  );
