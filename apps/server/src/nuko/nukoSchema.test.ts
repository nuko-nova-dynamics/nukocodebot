import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import { nukoSchemaIsCurrent, withoutLegacyNukoMigrations } from "./nukoSchema.ts";

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const objects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name IN (
      'orchestration_v2_projection_runs_manual_continuation_idx',
      'orchestration_v2_projection_runs_scheduled_prompt_idx',
      'nuko_push_decision_audit'
    )
    ORDER BY name
  `;
  return rows.map((row) => row.name);
});

describe("Nuko schema", () => {
  it.effect("gives a database with the rest of the schema the index on the owner's messages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const names = sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master ORDER BY name
      `.pipe(Effect.map((rows) => rows.map(({ name }) => name)));
      yield* runMigrations();
      const complete = yield* names;
      yield* sql`DROP INDEX nuko_owner_messages_idx`;
      assert.isFalse(yield* nukoSchemaIsCurrent());
      yield* runMigrations();
      assert.isTrue(yield* nukoSchemaIsCurrent());
      assert.include(yield* names, "nuko_owner_messages_idx");
      assert.deepStrictEqual(yield* names, complete);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database that recorded Nuko's legacy migrations 127 and 128", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`CREATE TABLE nuko_push_decision_audit (id INTEGER PRIMARY KEY)`;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (127, 'ManualContinuationLookup'), (128, 'DropUnusedNukoAuditTables')
      `;
      const executed = yield* runMigrations();
      assert.deepStrictEqual(
        executed.map(([id]) => id),
        migrationManifest.filter(([id]) => id >= 127).map(([id]) => id),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* objects, [
        "orchestration_v2_projection_runs_manual_continuation_idx",
        "orchestration_v2_projection_runs_scheduled_prompt_idx",
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("writes nothing without ownership on Nuko's legacy history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A CLI next to a running server that owns the database must not release Nuko's rows.
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (127, 'ManualContinuationLookup'), (128, 'DropUnusedNukoAuditTables')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations({ readOnly: true }));

      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) assert.propertyVal(Cause.squash(exit.cause), "kind", "Locked");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the standing intents and proactive proposals tables, rows and all", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`CREATE TABLE nuko_standing_intents (intent_id TEXT PRIMARY KEY)`;
      yield* sql`CREATE INDEX nuko_standing_intents_idx ON nuko_standing_intents (intent_id)`;
      yield* sql`INSERT INTO nuko_standing_intents (intent_id) VALUES ('intent-1')`;
      yield* sql`CREATE TABLE nuko_bot_proposals (proposal_id TEXT PRIMARY KEY)`;
      yield* sql`INSERT INTO nuko_bot_proposals (proposal_id) VALUES ('prop-1')`;

      yield* runMigrations();

      const left = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE name LIKE 'nuko_standing_intents%'
          OR name LIKE 'nuko_bot_proposals%'
      `;
      assert.deepStrictEqual(left, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("checks a current database without writing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations({ readOnly: true }), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a wrong V2 name before releasing Nuko's legacy rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`UPDATE effect_sql_migrations SET name = 'UnfamiliarMigration' WHERE migration_id = 60`;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (127, 'ManualContinuationLookup'), (128, 'DropUnusedNukoAuditTables')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "(recorded: UnfamiliarMigration)");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses an upstream name inside the shared history before running 127 onward", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`UPDATE effect_sql_migrations SET name = 'ScheduledRunPromptIndex' WHERE migration_id = 42`;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "42_ScheduledRunPromptIndex");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("logs both migration lines when only Nuko's schema is missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      // As after a startup that died between migration 131 and Nuko's indexes.
      yield* sql`DROP INDEX nuko_projection_threads_parent_idx`;
      yield* sql`DROP INDEX nuko_projection_threads_group_idx`;
      yield* sql`DROP INDEX nuko_projection_threads_bots_idx`;
      const messages: Array<string> = [];
      const logger = Logger.make((options) => {
        messages.push(String(options.message));
      });

      yield* runMigrations().pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );

      assert.include(messages, DATABASE_MIGRATIONS_STARTED_MESSAGE);
      assert.include(messages, DATABASE_MIGRATIONS_FINISHED_MESSAGE);
      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE name LIKE 'nuko_projection_threads_%_idx' ORDER BY name
      `;
      assert.deepStrictEqual(
        indexes.map((row) => row.name),
        [
          "nuko_projection_threads_bots_idx",
          "nuko_projection_threads_group_idx",
          "nuko_projection_threads_parent_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses an upstream name above a bounded run's cutoff", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (56, 'ScheduledRunPromptIndex')`;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 55 }));

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "56_ScheduledRunPromptIndex");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("creates Nuko's schema on a new database", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* objects, [
        "orchestration_v2_projection_runs_manual_continuation_idx",
        "orchestration_v2_projection_runs_scheduled_prompt_idx",
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the condition waits table on a current database, rows included", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`CREATE TABLE nuko_bot_waits (wait_id TEXT PRIMARY KEY, state TEXT NOT NULL)`;
      yield* sql`INSERT INTO nuko_bot_waits (wait_id, state) VALUES ('wait_1', 'armed')`;
      yield* runMigrations();
      const left = yield* sql`SELECT name FROM sqlite_master WHERE name = 'nuko_bot_waits'`;
      assert.deepStrictEqual(left, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves an unknown history at those ids for startup to refuse", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (127, 'ManualContinuationLookup'), (128, 'SomeOtherFork')
      `;
      const before = yield* history;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes live bots without breaking malformed thread payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const baseRow = {
        project_id: "proj-1",
        default_provider: "codex",
        runtime_mode: "full-access",
        interaction_mode: "default",
      };
      const rows = [
        {
          ...baseRow,
          thread_id: "worker-1",
          title: "Worker",
          created_at: "2026-12-01T00:00:00.000Z",
          updated_at: "2026-12-01T00:00:00.000Z",
          deleted_at: null,
          archived_at: null,
          payload_json: "{}",
        },
        {
          ...baseRow,
          thread_id: "bot-second",
          title: "Second",
          created_at: "2026-12-03T00:00:00.000Z",
          updated_at: "2026-12-03T00:00:00.000Z",
          deleted_at: null,
          archived_at: null,
          payload_json: '{"botConfig":{"enabled":true}}',
        },
        {
          ...baseRow,
          thread_id: "bot-first",
          title: "First",
          created_at: "2026-12-02T00:00:00.000Z",
          updated_at: "2026-12-02T00:00:00.000Z",
          deleted_at: null,
          archived_at: null,
          payload_json: '{"botConfig":{"enabled":true}}',
        },
        {
          ...baseRow,
          thread_id: "bot-standby",
          title: "Standby",
          created_at: "2026-12-01T12:00:00.000Z",
          updated_at: "2026-12-01T12:00:00.000Z",
          deleted_at: null,
          archived_at: null,
          payload_json: '{"botConfig":{"enabled":true,"standbyOf":"bot-first"}}',
        },
        {
          ...baseRow,
          thread_id: "bot-archived",
          title: "Archived",
          created_at: "2026-12-01T13:00:00.000Z",
          updated_at: "2026-12-01T13:00:00.000Z",
          deleted_at: null,
          archived_at: "2026-12-05T00:00:00.000Z",
          payload_json: '{"botConfig":{"enabled":true}}',
        },
        {
          ...baseRow,
          thread_id: "corrupt-thread",
          title: "Corrupt",
          created_at: "2026-12-01T14:00:00.000Z",
          updated_at: "2026-12-01T14:00:00.000Z",
          deleted_at: null,
          archived_at: null,
          payload_json: "{not-json",
        },
      ];
      for (const row of rows) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert(row)}`;
      }
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT thread_id AS "threadId", title
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.botConfig') IS NOT NULL
          AND json_extract(payload_json, '$.botConfig.standbyOf') IS NULL
        ORDER BY created_at ASC
      `;
      assert.isTrue(plan.some((row) => row.detail.includes("nuko_projection_threads_bots_idx")));
      assert.isFalse(plan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY")));

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const bots = yield* projections.listBots();
      assert.deepStrictEqual(bots, [
        { threadId: ThreadId.make("bot-first"), title: "First" },
        { threadId: ThreadId.make("bot-second"), title: "Second" },
      ]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );

  it("releases only Nuko's legacy rows for the service preflight", () => {
    const earlier = [{ id: 126, name: "ScheduledTaskPendingOutcome" }];
    assert.deepStrictEqual(
      withoutLegacyNukoMigrations([...earlier, { id: 127, name: "ManualContinuationLookup" }]),
      earlier,
    );
    const foreign = [...earlier, { id: 127, name: "ScheduledRunPromptIndex" }];
    assert.deepStrictEqual(withoutLegacyNukoMigrations(foreign), foreign);
  });
});
