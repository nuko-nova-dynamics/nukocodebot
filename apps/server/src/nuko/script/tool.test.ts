import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureRoutineTables, insertRoutineOwner } from "../routines/routineStore.ts";
import { routineProgramFor } from "./tool.ts";

const BOT = ThreadId.make("bot-program");
const OTHER = ThreadId.make("bot-other");
const HEARTBEAT = ScheduledTaskId.make("scheduled-task:heartbeat");
const ROUTINE = ScheduledTaskId.make("scheduled-task:custom");

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureRoutineTables(sql);
  for (const [taskId, kind] of [
    [HEARTBEAT, "heartbeat"],
    [ROUTINE, null],
  ] as const) {
    yield* sql`
      INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id,
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by,
        creation_source, created_at, updated_at, last_run_status, run_count)
      VALUES (${taskId}, 'Heartbeat', 'Check the workers.', 1, '{}', 'p', '{}', '{}', 'full-access',
        'default', 'bot', 'bot', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z', 'never', 0)
    `;
    yield* insertRoutineOwner(sql, taskId, BOT, kind);
  }
});

const call = (caller: ThreadId, input: Parameters<typeof routineProgramFor>[1]) =>
  routineProgramFor(caller, input).pipe(
    Effect.provideService(HostProcess.Environment, { NUKO_SCRIPT_BOTS: BOT }),
  );

const act = (input: Parameters<typeof routineProgramFor>[1], caller = BOT) =>
  routineProgramFor(caller, input).pipe(
    Effect.provideService(HostProcess.Environment, { NUKO_SCRIPT_BOTS: BOT }),
    Effect.flip,
    Effect.map((error) => error.message),
  );

describe("t3_bot_routine_program", () => {
  it.live("saves a heartbeat program in shadow and reports its evidence", () =>
    Effect.gen(function* () {
      yield* seed;
      const saved = yield* call(BOT, {
        action: "set",
        routineId: HEARTBEAT,
        source: "return nuko.snapshot().localWorkers?.length ? 'look' : null",
      });
      assert.strictEqual(saved.switchedOn, true);
      assert.strictEqual(saved.program?.version, 1);
      assert.strictEqual(saved.program?.matchesChecklist, true);
      assert.strictEqual(saved.skipsModel, false);

      assert.include(
        yield* act({ action: "set", routineId: HEARTBEAT, source: "return (" }),
        "does not compile",
      );
      assert.include(
        yield* act({ action: "set", routineId: ROUTINE, source: "return null" }),
        "Only a heartbeat",
      );
      const cleared = yield* call(BOT, { action: "clear", routineId: HEARTBEAT });
      assert.isNull(cleared.program);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("refuses another Bot's routine", () =>
    Effect.gen(function* () {
      yield* seed;
      assert.include(
        yield* act({ action: "set", routineId: HEARTBEAT, source: "return null" }, OTHER),
        "no routine with that id",
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("is listed only to a Bot whose switch is on", () =>
    Effect.gen(function* () {
      const listed = (threadId: ThreadId, bot: boolean) =>
        Effect.sync(() => McpInvocationContext.hiddenFromNonScriptBots()).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            thread: { threadId, bot, subagent: false },
          } as never),
        );
      vi.stubEnv("NUKO_SCRIPT_BOTS", "");
      assert.isFalse(yield* listed(BOT, true));
      vi.stubEnv("NUKO_SCRIPT_BOTS", BOT);
      assert.isTrue(yield* listed(BOT, true));
      assert.isFalse(yield* listed(OTHER, true));
      assert.isFalse(yield* listed(BOT, false));
      vi.unstubAllEnvs();
    }),
  );
});
