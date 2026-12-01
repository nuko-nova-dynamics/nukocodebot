import { assert, it } from "@effect/vitest";
import { ScheduledTaskId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ensureRoutineTables,
  insertOccurrence,
  lastStartedAt,
  recentOccurrences,
} from "./routineStore.ts";

const taskId = ScheduledTaskId.make("scheduled-task:half-hourly");
const at = (index: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 0, 1) + index * 1_800_000));

it.effect(
  "keeps a routine's newest finished runs, every run still going, and the last started",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureRoutineTables(sql);
      // The oldest occurrence never finished; a restart's reconcile still needs it.
      yield* insertOccurrence(sql, {
        occurrenceId: "run-stuck",
        taskId,
        threadId: null,
        messageId: null,
        state: "launching",
        startedAt: at(0),
      });
      // The last run that started, which the webhook hourly limit reads, then only skips.
      yield* insertOccurrence(sql, {
        occurrenceId: "run-last-started",
        taskId,
        threadId: null,
        messageId: null,
        state: "launching",
        startedAt: at(0.5),
      });
      yield* sql`UPDATE nuko_routine_runs SET state = 'settled' WHERE occurrence_id = 'run-last-started'`;
      for (let index = 1; index <= 130; index += 1) {
        yield* insertOccurrence(sql, {
          occurrenceId: `run-${index}`,
          taskId,
          threadId: null,
          messageId: null,
          state: "skipped",
          startedAt: at(index),
          skipReason: `Skip ${index}`,
        });
      }
      const rows = yield* sql<{ occurrence_id: string }>`
      SELECT occurrence_id FROM nuko_routine_runs ORDER BY started_at
    `;
      assert.strictEqual(rows.length, 102);
      assert.strictEqual(rows[0]?.occurrence_id, "run-stuck");
      assert.strictEqual(rows[1]?.occurrence_id, "run-last-started");
      assert.strictEqual(rows[2]?.occurrence_id, "run-31");
      assert.strictEqual(yield* lastStartedAt(sql, taskId), at(0.5));
      // The run still going stays listed behind the skips, so a question it waits on still shows.
      const recent = (yield* recentOccurrences(sql, 5)).get(taskId) ?? [];
      assert.deepStrictEqual(
        recent.map((run) => [run.state, run.text]),
        [
          ["skipped", "Skip 130"],
          ["skipped", "Skip 129"],
          ["skipped", "Skip 128"],
          ["skipped", "Skip 127"],
          ["skipped", "Skip 126"],
          ["launching", ""],
        ],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
