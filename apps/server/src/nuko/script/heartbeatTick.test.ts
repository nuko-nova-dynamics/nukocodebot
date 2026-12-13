import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { HeartbeatSnapshot } from "../routines/heartbeat.ts";
import { runHeartbeatProgram } from "./heartbeatTick.ts";
import {
  deleteScriptProgram,
  findScriptProgram,
  saveScriptProgram,
  SCRIPT_PROMOTION_TICKS,
  scriptPromptHash,
  settleScriptTick,
} from "./store.ts";

const BOT = "bot-script";
const TASK = "scheduled-task:heartbeat";
const CHECKLIST = "1. Workers: report a failed worker.";
const ON = { NUKO_SCRIPT_BOTS: BOT };

const snapshot = (failed: boolean): HeartbeatSnapshot => ({
  at: "2026-12-13T05:00:00.000Z",
  openWork: [],
  openWorkHidden: 0,
  projects: [],
  routines: [],
  lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-13T04:00:00.000Z" },
  nuko: null,
  localWorkers: [
    {
      threadId: "worker-1",
      title: "Build",
      runStatus: failed ? "failed" : "completed",
      lastRunId: "run-1",
      hasPendingRequest: false,
    },
  ],
});

// Counts its ticks in state, and asks for the model only when a worker failed.
const PROGRAM = `
  const seen = (nuko.state.get() ?? { ticks: 0 }).ticks
  nuko.state.set({ ticks: seen + 1 })
  const failed = (nuko.snapshot().localWorkers ?? []).filter((w) => w.runStatus === "failed")
  return failed.length > 0 ? "a worker failed" : null
`;

let tick = 0;
const run = (
  overrides: Partial<Parameters<typeof runHeartbeatProgram>[0]> & { readonly failed?: boolean },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    tick += 1;
    return yield* runHeartbeatProgram({
      sql,
      env: ON,
      taskId: TASK,
      botThreadId: BOT,
      occurrenceId: `occ-${tick}`,
      checklistPrompt: CHECKLIST,
      snapshot: snapshot(overrides.failed === true),
      evidenceComplete: true,
      isManual: false,
      at: "2026-12-13T05:00:00.000Z",
      draw: 0.5,
      ...overrides,
    });
  });

const setChecklist = (prompt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id,
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
        creation_source, created_at, updated_at, last_run_status, run_count)
      VALUES (${TASK}, 'Heartbeat', ${prompt}, 1, '{}', 'p', '{}', '{}', 'full-access', 'default',
        'bot', 'bot', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z', 'never', 0)
      ON CONFLICT (task_id) DO UPDATE SET prompt = excluded.prompt
    `;
  });

const save = (source: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* setChecklist(CHECKLIST);
    return yield* saveScriptProgram(sql, {
      taskId: TASK,
      botThreadId: BOT,
      source,
      promptHash: scriptPromptHash(CHECKLIST),
      at: "2026-12-13T00:00:00.000Z",
    });
  });

/** Runs `count` shadow ticks and settles each with the model's `kind`. */
const shadowTicks = (count: number, kind: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (let i = 0; i < count; i++) {
      yield* run({});
      yield* settleScriptTick(sql, { occurrenceId: `occ-${tick}`, resultKind: kind });
    }
  });

describe("NukoScript heartbeat ticks", () => {
  it.live("does nothing while the Bot's switch is off", () =>
    Effect.gen(function* () {
      yield* save(PROGRAM);
      const decision = yield* run({ env: {} });
      assert.deepStrictEqual(decision, { skip: false, mode: null, verdict: null });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("runs in shadow, keeping its state, until it has agreed with the model", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* save(PROGRAM);
      const first = yield* run({});
      assert.deepStrictEqual(first, { skip: false, mode: "shadow", verdict: "nothing" });
      assert.deepStrictEqual((yield* findScriptProgram(sql, TASK))?.state, { ticks: 1 });

      yield* settleScriptTick(sql, { occurrenceId: `occ-${tick}`, resultKind: "nothing" });
      yield* shadowTicks(SCRIPT_PROMOTION_TICKS - 1, "nothing");
      const promoted = yield* run({});
      assert.deepStrictEqual(promoted, { skip: true, mode: "on", verdict: "nothing" });

      // 1 in 12 promoted ticks still runs the model.
      assert.strictEqual((yield* run({ draw: 0.01 })).mode, "audit");
      // A real finding always runs the model.
      assert.deepStrictEqual(yield* run({ failed: true }), {
        skip: false,
        mode: "shadow",
        verdict: "model",
      });
      // A checklist saved while the program ran: the old verdict does not skip the new checklist.
      yield* setChecklist(`${CHECKLIST} 3. Edited.`);
      assert.strictEqual((yield* run({})).mode, "shadow");
      yield* setChecklist(CHECKLIST);
      // Incomplete evidence never lets "nothing" stand.
      assert.strictEqual((yield* run({ evidenceComplete: false })).skip, false);
      // Nor does "Run now", nor a checklist the program was not written for.
      assert.strictEqual((yield* run({ isManual: true })).mode, null);
      assert.strictEqual((yield* run({ checklistPrompt: `${CHECKLIST} 2. More.` })).mode, null);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("one miss keeps the model running for that version", () =>
    Effect.gen(function* () {
      yield* save(PROGRAM);
      yield* shadowTicks(SCRIPT_PROMOTION_TICKS, "nothing");
      yield* shadowTicks(1, "attention");
      assert.deepStrictEqual(yield* run({}), {
        skip: false,
        mode: "shadow",
        verdict: "nothing",
      });
      // A new version starts its evidence over.
      yield* save(`${PROGRAM}\n`);
      assert.strictEqual((yield* run({})).mode, "shadow");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("only ticks where both found nothing count toward promotion", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* save(PROGRAM);
      // The program asked for the model and the model found nothing: no agreement.
      for (let i = 0; i < SCRIPT_PROMOTION_TICKS; i++) {
        yield* run({ failed: true });
        yield* settleScriptTick(sql, { occurrenceId: `occ-${tick}`, resultKind: "nothing" });
      }
      // The model's run failed: no agreement either.
      yield* shadowTicks(SCRIPT_PROMOTION_TICKS, "failed");
      assert.strictEqual((yield* run({})).mode, "shadow");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("a program that ends without returning runs the model", () =>
    Effect.gen(function* () {
      yield* save("if (false) return null");
      assert.strictEqual((yield* run({})).verdict, "model");
      // Source that closes the wrapper's function cannot return the verdict itself.
      yield* save("return 1\n})().then(() => true); (async () => {");
      assert.strictEqual((yield* run({})).verdict, "failed");
      // A value that crosses as JSON null is not a null verdict either.
      yield* save("return 0 / 0");
      assert.strictEqual((yield* run({})).verdict, "model");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("a replaced result that reports something still counts as a miss", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* save(PROGRAM);
      yield* shadowTicks(SCRIPT_PROMOTION_TICKS, "nothing");
      yield* settleScriptTick(sql, { occurrenceId: `occ-${tick}`, resultKind: "attention" });
      yield* settleScriptTick(sql, { occurrenceId: `occ-${tick}`, resultKind: "nothing" });
      assert.strictEqual((yield* run({})).mode, "shadow");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("a program cleared and saved again starts its evidence over", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* save(PROGRAM);
      yield* shadowTicks(SCRIPT_PROMOTION_TICKS, "nothing");
      yield* deleteScriptProgram(sql, TASK);
      assert.isNull(yield* findScriptProgram(sql, TASK));
      assert.strictEqual(yield* save(PROGRAM), 3);
      assert.strictEqual((yield* run({})).mode, "shadow");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("a program that keeps failing is turned off and the model runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* save("throw new Error('broken')");
      for (let i = 0; i < 3; i++) {
        assert.deepStrictEqual(yield* run({}), { skip: false, mode: "shadow", verdict: "failed" });
      }
      assert.include((yield* findScriptProgram(sql, TASK))?.disabledReason ?? "", "3 times");
      assert.strictEqual((yield* run({})).mode, null);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
