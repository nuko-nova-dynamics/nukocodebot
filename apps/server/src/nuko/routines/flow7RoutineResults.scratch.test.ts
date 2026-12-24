/** Flow 7: what the owner's Bot is told (or not) after a routine run. Each test fails on a real bug. */
import { assert, it } from "@effect/vitest";
import { MessageId, RunId, type ScheduledTaskId, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotService from "../../bots/BotService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as RoutineService from "./RoutineService.ts";
import { routineOf, run, services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";
import { decorateBots } from "./routineWakes.ts";

type World = ReturnType<typeof makeRoutineWorld>;

const settle = (threadId: ThreadId, runId: RunId, outcome: "completed" | "failed" = "completed") =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.handleRunSettled({ threadId, runId, outcome })),
  );

/** One run that starts now, ends with `reply` and is settled. */
const runOnce = (world: World, id: ScheduledTaskId, reply: string, outcome: "completed" | "failed" = "completed") =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 second");
    yield* (yield* ScheduledTaskService.ScheduledTaskService).runNow({ id });
    const threadId = world.launched.at(-1)!.threadId!;
    const ended = world.finishRun(threadId, outcome, reply);
    yield* settle(threadId, ended.id, outcome);
    return threadId;
  });

const told = (world: World, text: string) => world.sent.filter((s) => s.text.includes(text)).length;

/** A Bot's turn on its latest wake ends with `status`. */
const botTurn = (world: World, status: "completed" | "failed" | "interrupted") => {
  const wake = world.messages.get(botId)!.at(-1)!;
  const list = world.runs.get(botId) ?? [];
  const botRun = {
    id: RunId.make(`run:bot:${list.length + 1}`),
    ordinal: list.length + 1,
    userMessageId: MessageId.make(wake.id),
    startedAt: DateTime.makeUnsafe(1),
    status,
  };
  list.push(botRun);
  world.runs.set(botId, list);
  return botRun;
};

// B1. The control ends its background work with a report, which starts a turn.
it.effect.each(["reports back", "ends without a report"] as const)(
  "B1 a run that leaves a background command still tells its result once the command %s",
  (how) => {
    const world = makeRoutineWorld();
    const forwarded: Array<string> = [];
    // The staged end the real BotService keeps, so a run waiting on background work is told later.
    const staged = new Set<string>();
    const inner = Layer.mock(BotService.BotService)({
      handleMilestone: (event) => Effect.sync(() => void forwarded.push(event.type)),
      forgetWorkerEnd: (_threadId, runId) => Effect.sync(() => void staged.delete(runId)),
    });
    return Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const bots = yield* BotService.BotService;
      const routine = yield* routines.save(
        {
          botThreadId: botId,
          title: "Backup check",
          prompt: "Check last night's backup.",
          schedule: { type: "fixed_time", timeOfDay: "08:00" },
        },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: routine.task.id });
      const worker = world.launched[0]!.threadId!;
      world.threads.get(worker)!.pendingBackgroundTasks = [{ taskId: "preview", kind: "command" }];
      const ended = world.finishRun(worker, "completed", "The backup failed: the disk is full.");
      staged.add(ended.id);
      const settledEvent = (runId: RunId) =>
        ({ type: "thread.run_settled", threadId: worker, runId, outcome: "completed" }) as never;
      yield* bots.handleMilestone(settledEvent(ended.id));

      // The session is released: the task leaves the thread's list.
      yield* TestClock.adjust("4 hours");
      world.threads.get(worker)!.pendingBackgroundTasks = [];
      yield* world.deliverDomainEvent({
        type: "provider-thread.updated",
        threadId: worker,
        payload: {},
      } as never);
      if (staged.has(ended.id)) yield* bots.handleMilestone(settledEvent(ended.id));
      if (how === "reports back") {
        const report = world.startReportRun(worker);
        world.finishRun(worker, "completed", "The backup failed: the disk is full.");
        yield* bots.handleMilestone(settledEvent(report.id));
      }
      yield* TestClock.adjust("12 hours");

      const { state, handled } = (yield* routineOf(routine.task.id)).recentRuns!.find(
        (r) => r.threadId === worker,
      )!;
      assert.deepStrictEqual(
        { told: told(world, "the disk is full"), forwarded: forwarded.length, state, handled },
        { told: 1, forwarded: 0, state: "settled", handled: false },
      );
    }).pipe(
      Effect.provide(decorateBots(inner).pipe(Layer.provideMerge(world.layer))),
      Effect.provideService(ServerActivation, Effect.void),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  },
);

// B2. The control's first turn is still running at the next slot.
it.effect.each(["first turn running", "continued after a restart", "waits on awaited work"] as const)(
  "B2 the next slot starts no second worker while the last one works: %s",
  (how) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        yield* routines.save(
          {
            botThreadId: botId,
            title: "Reply to reviews",
            prompt: "Answer every open review comment.",
            schedule: { type: "interval", everyMs: 3_600_000 },
          },
          { kind: "user" },
        );
        yield* TestClock.adjust("61 minutes");
        assert.lengthOf(world.launched, 1);
        const worker = world.launched[0]!.threadId!;
        if (how === "continued after a restart") {
          const cut = world.finishRun(worker, "interrupted", null);
          const resumed = world.startReportRun(worker, { kind: "system" });
          resumed.restartContinuationOfRunId = cut.id;
          yield* routines.handleRunSettled({ threadId: worker, runId: cut.id, outcome: "interrupted" });
        } else if (how === "waits on awaited work") {
          world.threads.get(worker)!.pendingBackgroundTasks = [
            { taskId: "ci", kind: "command", awaited: true },
          ];
          const first = world.finishRun(worker, "completed", "Waiting for CI in the background.");
          yield* routines.handleRunSettled({ threadId: worker, runId: first.id, outcome: "completed" });
        }
        yield* TestClock.adjust("60 minutes");
        assert.lengthOf(world.launched, 1, "workers doing this routine's job at once");
      }),
      Effect.void,
    );
  },
);

// B3. The control is a one-time routine that starts.
it.effect.each(["starts", "cannot start"] as const)(
  "B3 a one-time routine that %s leaves someone knowing",
  (how) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const at = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 2 }));
        yield* routines.save(
          {
            botThreadId: botId,
            title: "Call the bank",
            prompt: "Remind Alex to call the bank.",
            schedule: { type: "once", runAt: at },
          },
          { kind: "user" },
        );
        if (how === "cannot start") world.failLaunches("The database is busy.");
        yield* TestClock.adjust("2 hours");
        yield* TestClock.adjust("1 minute");
        world.failLaunches(null);
        yield* TestClock.adjust("23 hours");
        assert.strictEqual(
          world.launched.length + told(world, "Call the bank"),
          1,
          "runs started plus failures told",
        );
      }),
      Effect.void,
    );
  },
);

// B4. One lost send; the control restarts the server, which sends it.
it.effect.each(["server restarts", "server stays up"] as const)(
  "B4 a result whose message to the Bot fails once is sent again: %s",
  (how) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Domains", prompt: "Check the domains." },
          { kind: "user" },
        );
        world.setDeliverWakes(false);
        yield* runOnce(world, routine.task.id, "example.com expires tomorrow.");
        world.setDeliverWakes(true);
        if (how === "server restarts") yield* routines.reconcile();
        yield* TestClock.adjust("20 hours");
        const inChat = (world.messages.get(botId) ?? []).filter((m) =>
          m.text.includes("expires tomorrow"),
        );
        assert.lengthOf(inChat, 1);
      }),
      Effect.void,
    );
  },
);

// B5. The control's Bot finishes its turn.
it.effect.each(["completed", "failed"] as const)(
  "B5 a heartbeat finding is raised again only while the Bot has not dealt with it: turn %s",
  (status) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "user" },
        );
        yield* runOnce(world, heartbeat.task.id, "Line 1: the release worker waits on a decision.");
        assert.strictEqual(told(world, "waits on a decision"), 1);
        const turn = botTurn(world, status);
        yield* settle(botId, turn.id, status);
        yield* TestClock.adjust("5 hours");
        const now = yield* routineOf(heartbeat.task.id);
        const seen = {
          handled: now.recentRuns!.find((r) => r.state === "settled")!.handled,
          lookedOrToldAgain: world.launched.length > 1 || told(world, "waits on a decision") > 1,
        };
        assert.deepStrictEqual(
          seen,
          status === "completed"
            ? { handled: true, lookedOrToldAgain: false }
            : { handled: false, lookedOrToldAgain: true },
          `last skip: ${now.lastSkip?.reason}`,
        );
      }),
      Effect.void,
    );
  },
);
