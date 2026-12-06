import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";

import {
  hasPendingMigrations,
  migrationManifest,
  runMigrations,
} from "../persistence/Migrations.ts";
import { UPSTREAM_SUFFIX } from "./nukoSchema.ts";

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const record = (rows: ReadonlyArray<readonly [number, string]>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const [id, name] of rows)
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
  });

const schemaObjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name IN (
      'orchestration_v2_projection_runs_manual_continuation_idx',
      'nuko_push_decision_audit',
      'nuko_linked_cancel_audit'
    )
    ORDER BY name
  `;
  return rows.map((row) => row.name);
});

const shared = migrationManifest.filter(([id]) => id <= 126);

// Every schema object, so a refusal can be shown to have written nothing.
const schema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly type: string;
    readonly name: string;
    readonly sql: string | null;
  }>`
    SELECT type, name, sql FROM sqlite_master ORDER BY type, name
  `;
  return rows.map((row) => `${row.type}:${row.name}:${row.sql ?? ""}`);
});
const upstream = UPSTREAM_SUFFIX.map(({ id, name }) => [id, name] as const);
const memory = NodeSqliteClient.layer({ filename: ":memory:" });

describe("the bridge to the upstream catch-up's migrations", () => {
  it.effect.each([1, 2, 3, 4, 5])(
    "reopens a database after the catch-up recorded %i of upstream's migrations",
    (count) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // As the catch-up leaves it: Nuko's schema in place, Nuko's rows released, upstream's recorded.
        yield* runMigrations();
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id > 126`;
        yield* record(upstream.slice(0, count));
        const before = yield* history;

        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, before);
        assert.deepStrictEqual(yield* schemaObjects, [
          "orchestration_v2_projection_runs_manual_continuation_idx",
        ]);
        // Nothing to write, so CLI startup takes no write lock on the live database.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(memory)),
  );

  it.effect("applies Nuko's schema without writing Nuko's 127 or 128 to the ledger", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`CREATE TABLE nuko_push_decision_audit (id TEXT)`;
      yield* sql`CREATE TABLE nuko_linked_cancel_audit (id TEXT)`;
      yield* record(upstream.slice(0, 1));
      const messages: Array<string> = [];
      const logger = Logger.make((options) => {
        messages.push(String(options.message));
      });

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        ),
        [],
      );
      assert.deepStrictEqual(yield* history, [...shared, upstream[0]!]);
      assert.deepStrictEqual(yield* schemaObjects, [
        "orchestration_v2_projection_runs_manual_continuation_idx",
      ]);
      // The desktop treats a started line with no finished line after it as still migrating.
      assert.include(messages, DATABASE_MIGRATIONS_STARTED_MESSAGE);
      assert.include(messages, DATABASE_MIGRATIONS_FINISHED_MESSAGE);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(memory)),
  );

  it.effect("writes nothing without ownership after the catch-up released Nuko's rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A CLI saw Nuko's complete history and skipped the lock; then the catch-up server, which
      // owns the database, released Nuko's rows before upstream's 127 committed.
      yield* runMigrations();
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id > 126`;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations({ readOnly: true }));

      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) assert.propertyVal(Cause.squash(exit.cause), "kind", "Locked");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("checks an upstream history without writing, unless Nuko's schema is missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* record(upstream.slice(0, 2));
      yield* sql`PRAGMA query_only = ON`;

      const missing = yield* Effect.exit(runMigrations({ readOnly: true }));
      assert.isTrue(Exit.isFailure(missing));
      if (Exit.isFailure(missing))
        assert.propertyVal(Cause.squash(missing.cause), "kind", "Locked");

      yield* sql`PRAGMA query_only = OFF`;
      yield* runMigrations();
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations({ readOnly: true }), []);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("refuses a misplaced upstream name before reconciling a V2 preview ledger", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The preview reconcile rewrites rows 53 to 55; a refused history must keep them as they were.
      yield* runMigrations({ toMigrationInclusive: 52 });
      yield* sql`UPDATE effect_sql_migrations SET name = 'ScheduledRunPromptIndex' WHERE migration_id = 42`;
      yield* record([[53, "OrchestrationV2"]]);
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("refuses an unknown name at a V2 id before reconciling a V2 preview ledger", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 52 });
      yield* record([
        [54, "OrchestrationV2"],
        [55, "UnfamiliarMigration"],
      ]);
      const before = { history: yield* history, schema: yield* schema };

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: UnfamiliarMigration)");
      assert.deepStrictEqual({ history: yield* history, schema: yield* schema }, before);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("refuses an unknown name at a V2 id before committing any migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Migrations commit one by one, so a refusal after any of them would leave it applied.
      yield* runMigrations({ toMigrationInclusive: 70 });
      yield* sql`UPDATE effect_sql_migrations SET name = 'UnfamiliarMigration' WHERE migration_id = 60`;
      const before = { history: yield* history, schema: yield* schema };

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual({ history: yield* history, schema: yield* schema }, before);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("keeps Nuko's own history on the path it always took", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 127 });
      assert.deepStrictEqual((yield* history).at(-1), [127, "ManualContinuationLookup"]);

      assert.deepStrictEqual(yield* runMigrations(), [[128, "DropUnusedNukoAuditTables"]]);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(memory)),
  );

  it.effect.each<readonly [string, ReadonlyArray<readonly [number, string]>]>([
    ["upstream's 127 then Nuko's 128", [upstream[0]!, [128, "DropUnusedNukoAuditTables"]]],
    ["Nuko's 127 then upstream's 128", [[127, "ManualContinuationLookup"], upstream[1]!]],
    ["a gap after upstream's 127", [upstream[0]!, upstream[2]!]],
    ["an unknown migration after upstream's 131", [...upstream, [132, "FutureUpstream"]]],
    ["upstream's 129 after Nuko's own rows", [...migrationManifest.slice(-2), upstream[2]!]],
    [
      "an upstream name at another id after Nuko's own rows",
      [...migrationManifest.slice(-2), [132, "PendingSettleScripts"]],
    ],
    [
      "an upstream name inside the shared history, then Nuko's rows",
      [[42, "ScheduledRunPromptIndex"], ...migrationManifest.slice(-2)],
    ],
    [
      "an upstream name inside the shared history, then upstream's 127",
      [[42, "ScheduledRunPromptIndex"], upstream[0]!],
    ],
  ])("refuses %s", ([, rows]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      // A row inside the shared history is renamed in place; later rows are recorded.
      for (const [id, name] of rows.filter(([id]) => id <= 126))
        yield* sql`UPDATE effect_sql_migrations SET name = ${name} WHERE migration_id = ${id}`;
      yield* record(rows.filter(([id]) => id > 126));
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(memory)),
  );
});
