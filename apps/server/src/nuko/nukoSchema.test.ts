import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import { withoutLegacyNukoMigrations } from "./nukoSchema.ts";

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

  it.effect("checks a current database without writing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations({ readOnly: true }), []);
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
