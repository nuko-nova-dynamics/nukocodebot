import * as SlowClock from "../../../testkit/slowClock.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { behestCommand } from "../watchers/sources.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import { behestEvent, pollAndLaunch } from "../watchers/WatcherService.testkit.ts";
import { nukoStageWorkerEnds } from "../workerHeldEnds.ts";
import { services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld, model } from "./RoutineTestkit.ts";
import { decorateBots } from "./routineWakes.ts";

type World = ReturnType<typeof makeRoutineWorld>;

const RESULT = "The backup failed: the disk is full.";

const server = (world: World) =>
  decorateBots(BotService.layer).pipe(
    Layer.provideMerge(world.layer),
    Layer.provideMerge(ProviderContinuationRequests.layer),
    Layer.fresh,
  );

const machine = ServerConfig.layerTest(process.cwd(), { prefix: "nuko-routine-work-" }).pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, SqlitePersistence.layerMemory)),
);

const startRun = (world: World) =>
  Effect.gen(function* () {
    const { routines, scheduled } = yield* services;
    const routine = yield* routines.save(
      { botThreadId: botId, title: "Backup check", prompt: "Check last night's backup." },
      { kind: "user" },
    );
    yield* scheduled.runNow({ id: routine.task.id });
    return world.launched.at(-1)!.threadId!;
  });

const leaveCommand = (world: World, worker: ThreadId) => {
  world.threads.get(worker)!.pendingBackgroundTasks = [{ taskId: "preview", kind: "command" }];
};

const endTurn = (world: World, worker: ThreadId, reply: string) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const run = world.finishRun(worker, "completed", reply);
    run.completedAt = now;
    yield* nukoStageWorkerEnds(yield* SqlClient.SqlClient, [
      {
        sequence: run.ordinal,
        commandId: null,
        event: {
          id: EventId.make(`end:${run.id}`),
          type: "run.updated",
          threadId: worker,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, threadId: worker, providerInstanceId: model.instanceId },
        } as never,
      },
    ]);
    return run.id;
  });

const publishEnd = (worker: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    yield* bots.handleMilestone({
      type: "thread.run_settled",
      threadId: worker,
      runId,
      outcome: "completed",
      occurredAt: DateTime.formatIso(yield* DateTime.now),
    } as MilestoneEvent);
  });

const publish = (event: Pick<OrchestrationV2DomainEvent, "type" | "threadId" | "payload">) =>
  Effect.gen(function* () {
    const bots = yield* BotService.BotService;
    const end = yield* bots.settledAfterBackgroundWork(event as OrchestrationV2DomainEvent);
    if (end !== undefined) yield* bots.handleMilestone(end, true);
  });

const listChanged = (threadId: ThreadId) =>
  publish({ type: "provider-thread.updated", threadId, payload: {} as never });

const commandEnded = (threadId: ThreadId, status: "completed" | "interrupted") =>
  publish({
    type: "turn-item.updated",
    threadId,
    payload: { type: "command_execution", status } as never,
  });

const timedLookAtKeptEnds = Effect.gen(function* () {
  yield* SlowClock.adjust("31 seconds");
  const bots = yield* BotService.BotService;
  yield* bots.recoverWorkerEnds((end) => bots.handleMilestone(end, true), "stale");
});

const lookAfterARestart = Effect.gen(function* () {
  const { routines } = yield* services;
  const bots = yield* BotService.BotService;
  yield* routines.reconcile();
  yield* bots.recoverWorkerEnds((end) => bots.handleMilestone(end, true));
});

const told = (world: World) => world.sent.map(({ text }) => text.split("\n").at(-1));

it.effect.each(["its session is released", "its process is killed", "nobody says so"] as const)(
  "tells a run's result once its background command is gone, once: %s",
  (how) => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const worker = yield* startRun(world);
      leaveCommand(world, worker);
      yield* publishEnd(worker, yield* endTurn(world, worker, RESULT));
      yield* listChanged(worker);
      yield* timedLookAtKeptEnds;
      assert.deepStrictEqual(told(world), [], "the command still runs");

      world.threads.get(worker)!.pendingBackgroundTasks = [];
      if (how === "its session is released") yield* listChanged(worker);
      else if (how === "its process is killed") yield* commandEnded(worker, "interrupted");
      else yield* timedLookAtKeptEnds;
      assert.deepStrictEqual(told(world), [RESULT]);

      yield* listChanged(worker);
      yield* timedLookAtKeptEnds;
      yield* lookAfterARestart;
      assert.deepStrictEqual(told(world), [RESULT]);
    }).pipe(Effect.provide(server(world).pipe(Layer.provideMerge(machine))));
  },
);

const duringTheNextRead = (world: World, change: () => void) => {
  const read = world.threads.get;
  world.threads.get = (id) => {
    world.threads.get = read;
    change();
    return read.call(world.threads, id);
  };
};

it.effect.each(["later", "while the run's end is read"] as const)(
  "tells only the report when a run's background command reports back %s",
  (when) => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const worker = yield* startRun(world);
      leaveCommand(world, worker);
      const interim = yield* endTurn(world, worker, "The check runs in the background.");
      let reportTurnStarted = () => {};
      const commandReports = () => {
        world.threads.get(worker)!.pendingBackgroundTasks = [];
        reportTurnStarted = requests.track!(worker);
      };
      if (when === "while the run's end is read") duringTheNextRead(world, commandReports);
      yield* publishEnd(worker, interim);
      if (when === "later") commandReports();
      yield* commandEnded(worker, "completed");
      yield* timedLookAtKeptEnds;
      assert.deepStrictEqual(told(world), []);

      world.startReportRun(worker);
      reportTurnStarted();
      yield* listChanged(worker);
      yield* timedLookAtKeptEnds;
      assert.deepStrictEqual(told(world), [], "the report's turn still runs");

      yield* publishEnd(worker, yield* endTurn(world, worker, RESULT));
      yield* timedLookAtKeptEnds;
      yield* lookAfterARestart;
      assert.deepStrictEqual(told(world), [RESULT]);
    }).pipe(Effect.provide(server(world).pipe(Layer.provideMerge(machine))));
  },
);

it.effect.each(["while the command runs", "before the kept end is forgotten"] as const)(
  "tells a run's result once when the server restarts %s",
  (when) => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const worker = yield* Effect.gen(function* () {
        const worker = yield* startRun(world);
        const command = when === "while the command runs";
        if (command) leaveCommand(world, worker);
        const runId = yield* endTurn(world, worker, RESULT);
        if (command) yield* publishEnd(worker, runId);
        else {
          const { routines } = yield* services;
          yield* routines.handleRunSettled({ threadId: worker, runId, outcome: "completed" });
        }
        assert.lengthOf(world.sent, command ? 0 : 1);
        return worker;
      }).pipe(Effect.provide(server(world)));

      world.threads.get(worker)!.pendingBackgroundTasks = [];
      yield* Effect.gen(function* () {
        yield* lookAfterARestart;
        yield* listChanged(worker);
        yield* timedLookAtKeptEnds;
        assert.deepStrictEqual(told(world), [RESULT]);
      }).pipe(Effect.provide(server(world)));
    }).pipe(Effect.provide(machine));
  },
);

it.effect("tells a run's result after its worker could not be read at first", () => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const worker = yield* startRun(world);
    const runId = yield* endTurn(world, worker, RESULT);
    world.failThreadShellReads(worker, 2);
    yield* publishEnd(worker, runId);
    assert.deepStrictEqual(told(world), []);
    yield* timedLookAtKeptEnds;
    assert.deepStrictEqual(told(world), [RESULT]);
  }).pipe(Effect.provide(server(world).pipe(Layer.provideMerge(machine))));
});

it.effect("a watcher reads on once the run it started has told its result", () => {
  const world = makeRoutineWorld();
  const reads: Array<string> = [];
  const read = (command: string) =>
    Effect.sync(() => {
      const events = reads.push(command) === 2 ? [behestEvent(11, "mail.arrived", "Hello")] : [];
      return JSON.stringify({ events, cursor: 11 });
    });
  const watching = WatcherService.layer.pipe(
    Layer.provide(
      Layer.succeed(WatcherService.WatchRunner)({
        run: (command) => read(command.args.join(" ")),
        behestEvents: (after) => read(behestCommand(after).args.join(" ")),
      }),
    ),
    Layer.provideMerge(server(world)),
  );
  return Effect.gen(function* () {
    const { routines } = yield* services;
    const watchers = yield* WatcherService.WatcherService;
    const routine = yield* routines.save(
      {
        botThreadId: botId,
        title: "Mail",
        prompt: "Sort the new mail:\n{{body}}",
        schedule: { type: "webhook" },
      },
      { kind: "user" },
    );
    yield* watchers.save({
      taskId: routine.task.id,
      botThreadId: botId,
      source: { type: "behest" },
    });
    yield* SlowClock.adjust("1 minute");
    yield* pollAndLaunch(world);
    const worker = world.launched.at(-1)!.threadId!;
    leaveCommand(world, worker);
    yield* publishEnd(worker, yield* endTurn(world, worker, RESULT));
    for (let minute = 0; minute < 3; minute += 1) {
      yield* SlowClock.adjust("1 minute");
      yield* watchers.pollDue();
    }
    assert.lengthOf(reads, 2, "the run is still open");

    world.threads.get(worker)!.pendingBackgroundTasks = [];
    yield* listChanged(worker);
    yield* SlowClock.adjust("1 minute");
    yield* watchers.pollDue();
    assert.lengthOf(reads, 3);
  }).pipe(Effect.provide(watching.pipe(Layer.provideMerge(machine))));
});
