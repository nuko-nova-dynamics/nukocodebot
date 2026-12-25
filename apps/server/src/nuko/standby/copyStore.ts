import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const ensureCopyTables = Effect.fn("StandbyCopy.ensureTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_home (
      bot TEXT PRIMARY KEY,
      standby TEXT NOT NULL,
      enrollment_id TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      acknowledged_revision INTEGER,
      last_copied_at TEXT,
      reason TEXT,
      reverse_session_id TEXT NOT NULL
    )
  `;
  // The standby's last answer about approval and when home heard it; no row means it has not said.
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_home_approval (
      enrollment_id TEXT PRIMARY KEY,
      approval TEXT NOT NULL,
      checked_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_copy (
      enrollment_id TEXT PRIMARY KEY,
      home TEXT NOT NULL,
      bot TEXT NOT NULL,
      session_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_retire (
      enrollment_id TEXT PRIMARY KEY,
      home TEXT NOT NULL,
      standby TEXT NOT NULL,
      bot TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_retire_session (
      enrollment_id TEXT PRIMARY KEY,
      reverse_session_id TEXT NOT NULL
    )
  `;
});

export interface HomeCopyRow {
  readonly bot: string;
  readonly standby: string;
  readonly enrollment_id: string;
  readonly snapshot_json: string;
  readonly revision: number;
  readonly acknowledged_revision: number | null;
  readonly last_copied_at: string | null;
  readonly reason: string | null;
  readonly reverse_session_id: string;
  readonly approval?: string | null;
  readonly approval_checked_at?: string | null;
}

export interface StandbyCopyRow {
  readonly home: string;
  readonly bot: string;
  readonly session_id: string;
  readonly revision: number;
  readonly snapshot_json: string | null;
}
