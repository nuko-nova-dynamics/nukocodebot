import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { FIRST_MANUAL_CONTINUATION_SQL } from "../../orchestration-v2/manualContinuationLookup.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("manual continuation lookup", (it) => {
  it.effect("adds an exact ordered index without rebuilding old rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      const first = '{"manualContinuationOfRunId":"root","id":"first"}';
      const sibling = '{"manualContinuationOfRunId":"root","id":"later"}';
      const other = '{"manualContinuationOfRunId":"root","id":"other"}';
      for (const [id, thread, ordinal, payload] of [
        ["bad", "thread", 1, "{legacy invalid json"],
        ["missing", "thread", 2, "{}"],
        ["null", "thread", 3, '{"manualContinuationOfRunId":null}'],
        ["later", "thread", 10, sibling],
        ["first", "thread", 5, first],
        ["other", "different", 1, other],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json
          ) VALUES (${id}, ${thread}, ${ordinal}, 'codex', 'completed', '2026-12-04', ${payload})
        `;
      }
      yield* runMigrations();
      yield* runMigrations();
      const query = (thread: string, source: string) =>
        sql.unsafe<{ readonly payload_json: string }>(FIRST_MANUAL_CONTINUATION_SQL, [
          thread,
          source,
        ]);
      assert.deepStrictEqual(yield* query("thread", "root"), [{ payload_json: first }]);
      assert.deepStrictEqual(yield* query("different", "root"), [{ payload_json: other }]);
      assert.deepStrictEqual(yield* query("thread", "no-such-run"), []);
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${FIRST_MANUAL_CONTINUATION_SQL}`,
        ["thread", "root"],
      );
      assert.isTrue(
        plan.some(({ detail }) =>
          /manual_continuation_idx.*thread_id=\? AND <expr>=\?/.test(detail),
        ),
        JSON.stringify(plan),
      );
      assert.isFalse(plan.some(({ detail }) => detail.includes("TEMP B-TREE")));
    }),
  );
});
