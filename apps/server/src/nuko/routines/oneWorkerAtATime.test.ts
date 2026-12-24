import { assert, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { run, services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

type World = ReturnType<typeof makeRoutineWorld>;

const HOURLY = { type: "interval", everyMs: 60 * 60_000 } as const;

const startWorker = (world: World) =>
  Effect.gen(function* () {
    const { routines } = yield* services;
    yield* routines.save(
      {
        botThreadId: botId,
        title: "Reply to reviews",
        prompt: "Answer every open review comment.",
        schedule: HOURLY,
      },
      { kind: "user" },
    );
    yield* TestClock.adjust("61 minutes");
    assert.lengthOf(world.launched, 1);
    return world.launched[0]!.threadId!;
  });

const endTurn = (world: World, worker: ThreadId, outcome: "completed" | "cancelled") =>
  Effect.gen(function* () {
    const { routines } = yield* services;
    const { id } = world.finishRun(worker, outcome, null);
    yield* routines.handleRunSettled({ threadId: worker, runId: id, outcome });
    return id;
  });

const leaveCommand = (world: World, worker: ThreadId, awaited: boolean) => {
  world.threads.get(worker)!.pendingBackgroundTasks = [
    { taskId: "ci", kind: "command", ...(awaited ? { awaited } : {}) },
  ];
};

it.effect.each([
  ["goes on after a restart", 1],
  ["is about to go on after a restart", 1],
  ["failed to go on after a restart and is about to try again", 1],
  ["waits for its background command", 1],
  ["left a server running that it does not wait for", 2],
  ["waits for its background command, but was archived", 2],
  ["was deleted while it worked", 2],
] as const)("the next slot of a routine whose worker %s leaves %d worker(s)", ([how, workers]) => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const worker = yield* startWorker(world);
      if (how === "goes on after a restart") {
        const cut = world.runs.get(worker)!.at(-1)!;
        world.finishRun(worker, "cancelled", null);
        world.startReportRun(worker, { kind: "system" }).restartContinuationOfRunId = cut.id;
      } else if (how === "failed to go on after a restart and is about to try again") {
        const cut = world.finishRun(worker, "cancelled", null);
        world.failContinuationStart(worker, cut, {
          class: "provider_error",
          message: "Provider timed out.",
        });
      } else if (how === "was deleted while it worked") {
        world.threads.delete(worker);
        world.runs.delete(worker);
      } else if (how === "is about to go on after a restart") {
        const cut = world.runs.get(worker)!.at(-1)!;
        world.holdRestart(cut.id);
        yield* endTurn(world, worker, "cancelled");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_effect_outbox
            (effect_id, command_id, thread_id, effect_type, payload_json, status,
             available_at, created_at, updated_at)
          VALUES (${`effect:restart-continuation:${cut.id}`}, 'command:continue', ${worker},
            'provider-runtime.continue',
            ${`{"type":"provider-runtime.continue","sourceRunId":"${cut.id}"}`}, 'pending', '2026-01-01', '2026-01-01', '2026-01-01')
        `;
      } else {
        leaveCommand(world, worker, how !== "left a server running that it does not wait for");
        yield* endTurn(world, worker, "completed");
        if (how === "waits for its background command, but was archived")
          world.threads.get(worker)!.archivedAt = "2026-01-01T00:00:00.000Z";
      }
      yield* TestClock.adjust("60 minutes");
      assert.lengthOf(world.launched, workers);
    }),
    Effect.void,
  );
});
