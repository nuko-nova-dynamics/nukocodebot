import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * One row per box Nuko made or tried to make. The row id is the instabox idempotency key, so a
 * create retried after a restart finds the same box.
 */
export type BoxState = "creating" | "ready" | "failed" | "deleted";

/**
 * What the box is for: a `t3_thread_launch` thread, a `delegate_task` child of a thread here, or a
 * child of a thread on one of this server's boxes (linked to that box, not to this server).
 */
export type BoxKind = "launch" | "delegate" | "nested";

export interface BoxRow {
  readonly id: string;
  readonly box_id: string | null;
  readonly box_name: string;
  readonly size: number;
  readonly owner_environment: string;
  readonly caller_thread_id: string;
  readonly kind: BoxKind;
  /** The thread whose child runs on the box: here for `delegate`, on the parent box for `nested`. */
  readonly parent_thread_id: string | null;
  /** The parent box's environment for `nested`; null otherwise. */
  readonly parent_environment_id: string | null;
  readonly depth: number;
  /** The launching thread's instabox switch size, which the box's threads inherit; null for off. */
  readonly switch_size: number | null;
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
      kind TEXT NOT NULL DEFAULT 'launch',
      parent_thread_id TEXT,
      parent_environment_id TEXT,
      depth INTEGER NOT NULL DEFAULT 1,
      switch_size INTEGER,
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
  // Ledgers made before delegation had neither column.
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(nuko_boxes)`).map((row) => row.name),
  );
  if (!columns.has("kind"))
    yield* sql`ALTER TABLE nuko_boxes ADD COLUMN kind TEXT NOT NULL DEFAULT 'launch'`;
  if (!columns.has("parent_environment_id"))
    yield* sql`ALTER TABLE nuko_boxes ADD COLUMN parent_environment_id TEXT`;
  if (!columns.has("switch_size"))
    yield* sql`ALTER TABLE nuko_boxes ADD COLUMN switch_size INTEGER`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_boxes_environment ON nuko_boxes (environment_id, created_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_boxes_thread ON nuko_boxes (thread_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_boxes_parent_thread ON nuko_boxes (parent_thread_id, state)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_boxes_state_created ON nuko_boxes (state, created_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_boxes_box_id ON nuko_boxes (box_id)`;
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
  > &
    Partial<Pick<BoxRow, "kind" | "parent_environment_id" | "switch_size">>,
) => sql`
  INSERT INTO nuko_boxes (id, box_name, size, owner_environment, caller_thread_id, kind,
    parent_thread_id, parent_environment_id, depth, switch_size, state, step, expires_at, created_at)
  VALUES (${row.id}, ${row.box_name}, ${row.size}, ${row.owner_environment}, ${row.caller_thread_id},
    ${row.kind ?? "launch"}, ${row.parent_thread_id}, ${row.parent_environment_id ?? null},
    ${row.depth}, ${row.switch_size ?? null}, 'creating', 'create', ${row.expires_at}, ${row.created_at})
`;

export const readBox = (sql: SqlClient.SqlClient, id: string) =>
  sql<BoxRow>`SELECT * FROM nuko_boxes WHERE id = ${id}`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]),
  );

export const isDeletedBox = (sql: SqlClient.SqlClient, environmentId: string) =>
  sql`
    SELECT 1 FROM nuko_boxes WHERE environment_id = ${environmentId} AND ended_at IS NOT NULL LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.length > 0),
    Effect.orElseSucceed(() => false),
  );

export const boxesIn = (sql: SqlClient.SqlClient, state: BoxState) =>
  sql<BoxRow>`SELECT * FROM nuko_boxes WHERE state = ${state} ORDER BY created_at`.pipe(
    NodeSqliteClient.readOnly,
  );

export const updateBox = (
  sql: SqlClient.SqlClient,
  id: string,
  fields: Partial<
    Pick<
      BoxRow,
      | "box_id"
      | "kind"
      | "parent_thread_id"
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
) => sql`UPDATE nuko_boxes SET ${sql.update(fields)} WHERE id = ${id}`.pipe(Effect.asVoid);
