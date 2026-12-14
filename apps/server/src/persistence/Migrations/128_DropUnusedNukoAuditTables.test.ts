import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const REMOVED_OBJECTS = [
  "nuko_push_decision_audit",
  "nuko_push_decision_audit_retention",
  "nuko_linked_cancel_audit",
  "nuko_linked_cancel_audit_age",
] as const;

const existingRemovedObjects = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name IN (
      'nuko_push_decision_audit',
      'nuko_push_decision_audit_retention',
      'nuko_linked_cancel_audit',
      'nuko_linked_cancel_audit_age'
    )
    ORDER BY name
  `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "drop unused nuko audit tables (fresh database)",
  (it) => {
    it.effect("runs cleanly and idempotently on a fresh database", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* runMigrations();
        assert.deepStrictEqual(yield* existingRemovedObjects(sql), []);
      }),
    );
  },
);

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "drop unused nuko audit tables (existing main schema)",
  (it) => {
    it.effect("drops populated write-only audit tables and their indexes cleanly", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 127 });

        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_push_decision_audit (
            environment_id TEXT NOT NULL, bot_thread_id TEXT NOT NULL,
            message_at_ms INTEGER NOT NULL, reason TEXT NOT NULL, observed_at_ms INTEGER NOT NULL,
            PRIMARY KEY (environment_id, bot_thread_id, message_at_ms, reason)
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS nuko_push_decision_audit_retention
          ON nuko_push_decision_audit (
            observed_at_ms DESC, environment_id, bot_thread_id, message_at_ms DESC, reason
          )
        `;
        yield* sql`
          INSERT INTO nuko_push_decision_audit (
            environment_id, bot_thread_id, message_at_ms, reason, observed_at_ms
          ) VALUES ('env:1', 'bot:1', 1733356800000, 'already_visited', 1733356801000)
        `;

        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_linked_cancel_audit (
            bot_thread_id TEXT NOT NULL, environment_id TEXT NOT NULL, thread_id TEXT NOT NULL,
            cancelled_run_id TEXT NOT NULL, replacement_run_id TEXT NOT NULL,
            cancelled_at_ms INTEGER NOT NULL, reason TEXT NOT NULL,
            PRIMARY KEY (bot_thread_id, environment_id, thread_id, cancelled_run_id)
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS nuko_linked_cancel_audit_age
          ON nuko_linked_cancel_audit (
            cancelled_at_ms, bot_thread_id, environment_id, thread_id, cancelled_run_id
          )
        `;
        yield* sql`
          INSERT INTO nuko_linked_cancel_audit (
            bot_thread_id, environment_id, thread_id, cancelled_run_id,
            replacement_run_id, cancelled_at_ms, reason
          ) VALUES (
            'bot:1', 'env:1', 'thread:1', 'run:1',
            'run:2', 1733356800000, 'superseded_by_newer_observed_run'
          )
        `;

        assert.deepStrictEqual(yield* existingRemovedObjects(sql), [...REMOVED_OBJECTS].toSorted());

        yield* runMigrations();
        yield* runMigrations();

        assert.deepStrictEqual(yield* existingRemovedObjects(sql), []);
      }),
    );
  },
);
