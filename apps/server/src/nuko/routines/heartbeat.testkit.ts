import * as SlowClock from "../../../testkit/slowClock.ts";
/** Shared fixtures for heartbeat.test.ts and its moved regression tests. */
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as RoutineService from "./RoutineService.ts";
import { makeRoutineWorld } from "./RoutineTestkit.ts";

export const run = <A, E>(
  world: ReturnType<typeof makeRoutineWorld>,
  body: Effect.Effect<
    A,
    E,
    RoutineService.RoutineService | ScheduledTaskService.ScheduledTaskService | SqlClient.SqlClient
  >,
) =>
  body.pipe(
    Effect.provide(world.layer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  );

export const services = Effect.all({
  routines: RoutineService.RoutineService,
  scheduled: ScheduledTaskService.ScheduledTaskService,
});

export const runOnce = (
  world: ReturnType<typeof makeRoutineWorld>,
  id: ScheduledTaskId,
  reply: string,
  outcome: "completed" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    const { routines, scheduled } = yield* services;
    yield* SlowClock.adjust("1 second");
    yield* scheduled.runNow({ id });
    const launch = world.launched.at(-1)!;
    const threadId = launch.threadId!;
    const settled = world.finishRun(threadId, outcome, reply);
    yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome });
    return launch;
  });
