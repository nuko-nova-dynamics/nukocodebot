import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { NukoRestartPause } from "../restartPause.ts";
import * as RoutineService from "../routines/RoutineService.ts";
import { makeRoutineWorld } from "../routines/RoutineTestkit.ts";
import { behestCommand, type WatchCommand } from "./sources.ts";
import * as WatcherService from "./WatcherService.ts";

/** A world whose sources answer from `answer`, recording each read as its CLI command. */
export const setup = () => {
  const world = makeRoutineWorld();
  const commands: Array<WatchCommand> = [];
  const state: {
    answer: (command: WatchCommand) => Effect.Effect<string, WatcherService.WatchRunError>;
    restartPending: boolean;
  } = {
    answer: () => Effect.succeed("[]"),
    restartPending: false,
  };
  const answer = (command: WatchCommand) =>
    Effect.suspend(() => (commands.push(command), state.answer(command)));
  const runner = Layer.succeed(WatcherService.WatchRunner)({
    run: answer,
    behestEvents: (after) => answer(behestCommand(after)),
  });
  const run = <A, E>(
    body: Effect.Effect<
      A,
      E,
      WatcherService.WatcherService | RoutineService.RoutineService | SqlClient.SqlClient
    >,
  ) =>
    body.pipe(
      Effect.provide(
        WatcherService.layer.pipe(
          Layer.provide(runner),
          Layer.provide(Layer.succeed(NukoRestartPause)(Effect.sync(() => state.restartPending))),
          Layer.provideMerge(world.layer),
        ),
      ),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  return { world, commands, state, run };
};

export const services = Effect.all({
  routines: RoutineService.RoutineService,
  watchers: WatcherService.WatcherService,
});

/** Polls once and waits for the routine run that poll starts. */
export const pollAndLaunch = (world: ReturnType<typeof makeRoutineWorld>) =>
  Effect.gen(function* () {
    const launched = yield* Deferred.make<void>();
    world.onLaunch.push(() => Deferred.doneUnsafe(launched, Effect.void));
    yield* (yield* WatcherService.WatcherService).pollDue();
    yield* Deferred.await(launched);
  });

export const settleLastRun = (world: ReturnType<typeof makeRoutineWorld>) =>
  Effect.gen(function* () {
    const threadId = world.launched.at(-1)!.threadId!;
    const settled = world.finishRun(threadId, "completed", "NOTHING TO REPORT");
    yield* (yield* RoutineService.RoutineService).handleRunSettled({
      threadId,
      runId: settled.id,
      outcome: "completed",
    });
  });

export const watcherOf = (taskId: ScheduledTaskId) =>
  WatcherService.WatcherService.pipe(
    Effect.flatMap((watchers) => watchers.list()),
    Effect.map((all) => all.find((watcher) => watcher.taskId === taskId)!),
  );

export const behestEvent = (seq: number, type: string, subject: string) => ({
  id: `evt_${seq}`,
  seq,
  at: 0,
  type,
  mailboxId: "mbx_1",
  threadId: `thr_${seq}`,
  payload: { from: "someone@example.com", subject, trustedSender: false },
});
