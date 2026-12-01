import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  NUKO_HEARTBEAT_CHECKLIST,
  ProviderInstanceId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { NUKO_LIST_ONLY_MESSAGE_PREFIX } from "../notifications/messagedKind.ts";
import { heartbeatModel } from "./heartbeat.ts";
import * as RoutineService from "./RoutineService.ts";
import { botId, commandFor, makeRoutineWorld, model } from "./RoutineTestkit.ts";
import { insertOccurrence } from "./routineStore.ts";

const run = <A, E>(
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

const services = Effect.all({
  routines: RoutineService.RoutineService,
  scheduled: ScheduledTaskService.ScheduledTaskService,
});

/** Starts the routine now and ends its run with `reply`, as its worker would. */
const runOnce = (
  world: ReturnType<typeof makeRoutineWorld>,
  id: ScheduledTaskId,
  reply: string,
  outcome: "completed" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    const { routines, scheduled } = yield* services;
    yield* TestClock.adjust("1 second");
    yield* scheduled.runNow({ id });
    const launch = world.launched.at(-1)!;
    const threadId = launch.threadId!;
    const settled = world.finishRun(threadId, outcome, reply);
    yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome });
    return launch;
  });

it.effect("a heartbeat runs from its checklist and a snapshot of the Bot's area", () => {
  const world = makeRoutineWorld();
  world.bot.botConfig = {
    enabled: true,
    muteChildren: false,
    openWork: [
      {
        id: "item-1",
        title: "Fix the invoice export",
        threadId: ThreadId.make("thread:invoice"),
        state: "ended",
        outcome: "failed",
        startedAt: "2026-11-30T10:00:00.000Z",
        changedAt: "2026-11-30T11:00:00.000Z",
      },
    ],
  };
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const other = yield* routines.save(
        { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
        { kind: "bot" },
      );
      yield* runOnce(world, other.task.id, "PR #12 has failing checks.");

      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      assert.strictEqual(heartbeat.kind, "heartbeat");
      assert.strictEqual(heartbeat.task.title, "Heartbeat");
      assert.strictEqual(heartbeat.task.prompt, NUKO_HEARTBEAT_CHECKLIST);
      assert.deepStrictEqual(heartbeat.task.schedule, { type: "interval", everyMs: 3_600_000 });
      const second = yield* Effect.flip(
        routines.save({ botThreadId: botId, kind: "heartbeat" }, { kind: "bot" }),
      );
      assert.include(second.message, "already has a heartbeat");

      const launch = yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT");
      const text = launch.initialMessage!.text;
      assert.include(text, NUKO_HEARTBEAT_CHECKLIST);
      assert.include(text, "[Heartbeat, from Nuko]");
      assert.include(text, '"Fix the invoice export" (ended, failed');
      assert.include(text, '"PR queue": attention at');
      assert.include(text, "PR #12 has failing checks.");
      assert.include(text, "Last heartbeat: none");
      // The routine's own reporting rules still close the run text.
      assert.isTrue(text.trimEnd().endsWith("the Bot reads your reply."));
      const next = yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT");
      assert.include(next.initialMessage!.text, "Last heartbeat: nothing at");
    }),
  );
});

it.effect("a heartbeat's finding waits on Julio's list unless it says he is needed now", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      yield* runOnce(world, heartbeat.task.id, "Line 5: PR #3 waits for a review.");
      const quiet = world.sent.at(-1)!;
      assert.isTrue(quiet.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
      assert.include(quiet.text, "goes on his list without a notification");

      yield* runOnce(
        world,
        heartbeat.task.id,
        "NEEDS JULIO NOW\nLine 1: the deploy Julio asked for failed.",
      );
      const urgent = world.sent.at(-1)!;
      assert.isTrue(urgent.commandId.startsWith("routine-wake:"));
      assert.include(urgent.text, "Julio needs to hear this now");

      // An ordinary routine's wake is untouched.
      const other = yield* routines.save(
        { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
        { kind: "bot" },
      );
      yield* runOnce(world, other.task.id, "PR #12 has failing checks.");
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith("routine-wake:"));
      assert.notInclude(world.sent.at(-1)!.text, "heartbeat");
    }),
  );
});

it.effect("the chief gets a heartbeat once, and one Julio deleted stays deleted", () => {
  const world = makeRoutineWorld();
  world.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      yield* routines.reconcile();
      // The chief's morning brief is made at the same time; only heartbeats count here.
      const heartbeatsNow = Effect.map(routines.list(), ({ routines: all }) =>
        all.filter((routine) => routine.kind === "heartbeat"),
      );
      const heartbeats = yield* heartbeatsNow;
      assert.lengthOf(heartbeats, 1);
      assert.strictEqual(heartbeats[0]!.botThreadId, botId);
      assert.isTrue(heartbeats[0]!.task.enabled);

      yield* routines.reconcile();
      assert.lengthOf(yield* heartbeatsNow, 1);

      yield* scheduled.delete({ id: heartbeats[0]!.task.id });
      yield* routines.reconcile();
      assert.lengthOf(yield* heartbeatsNow, 0);
    }),
  );
});

it.effect("a new heartbeat runs on the text generation model when it is an enabled agent", () => {
  const small = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-haiku-5-5",
  };
  const choose = (enabled: boolean, textGenerators: object = {}) =>
    heartbeatModel(model).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({
              textGenerationModelSelection: small,
              textGenerators,
            } as never),
          }),
          Layer.mock(ProviderInstanceRegistry)({
            getInstance: () => Effect.succeed({ enabled } as never),
          }),
        ),
      ),
    );
  return Effect.gen(function* () {
    assert.deepStrictEqual(yield* choose(true), small);
    assert.deepStrictEqual(yield* choose(false), model);
    // A separate text generator answers without tools, so the Bot's own model runs instead.
    assert.deepStrictEqual(yield* choose(true, { claude: { enabled: true } }), model);
    // Without the settings service the Bot's model is the fallback.
    assert.deepStrictEqual(yield* heartbeatModel(model), model);
  });
});

it.effect(
  "a heartbeat runs on the model Settings name when it starts, not when it was saved",
  () => {
    const world = makeRoutineWorld();
    const small = { instanceId: ProviderInstanceId.make("claude"), model: "claude-haiku-5-5" };
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "bot" },
        );
        assert.deepStrictEqual(heartbeat.task.modelSelection, model);
        const launch = yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT").pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.succeed({
                  textGenerationModelSelection: small,
                  textGenerators: {},
                } as never),
              }),
              Layer.mock(ProviderInstanceRegistry)({
                getInstance: () => Effect.succeed({ enabled: true } as never),
              }),
            ),
          ),
        );
        assert.deepStrictEqual(launch.modelSelection, small);
      }),
    );
  },
);

it.effect("a one-time heartbeat a restart interrupted still runs as a heartbeat", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const heartbeat = yield* routines.save(
        {
          botThreadId: botId,
          kind: "heartbeat",
          schedule: { type: "once", runAt: "2030-01-01T00:00:00.000Z" },
        },
        { kind: "user" },
      );
      yield* insertOccurrence(sql, {
        occurrenceId: commandFor(heartbeat.task.id, "lost"),
        taskId: heartbeat.task.id,
        threadId: ThreadId.make("thread:lost"),
        messageId: "message:lost",
        state: "launching",
        startedAt: "2026-11-28T00:00:00.000Z",
      });
      yield* routines.reconcile();
      const relaunched = world.launched.find((launch) => launch.threadId === "thread:lost");
      assert.include(relaunched!.initialMessage!.text, "[Heartbeat, from Nuko]");
    }),
  );
});

it.effect("a failing heartbeat interrupts Julio once, then waits on his list", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      yield* runOnce(world, heartbeat.task.id, "The model is not available.", "failed");
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith("routine-wake:"));
      yield* runOnce(world, heartbeat.task.id, "The model is not available.", "failed");
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
      // A run that says Julio is needed now still interrupts him, even after failures.
      yield* runOnce(
        world,
        heartbeat.task.id,
        "NEEDS JULIO NOW\nLine 4: last night's update failed.",
        "failed",
      );
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith("routine-wake:"));
    }),
  );
});

it.effect(
  "a heartbeat failure after a run whose result is not recorded yet still interrupts",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "bot" },
        );
        yield* runOnce(world, heartbeat.task.id, "The model is not available.", "failed");
        // The next run finishes, but its result has not been recorded when the one after fails.
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: heartbeat.task.id });
        world.finishRun(world.launched.at(-1)!.threadId!, "completed", "NOTHING TO REPORT");
        yield* runOnce(world, heartbeat.task.id, "The model is not available.", "failed");
        assert.isTrue(world.sent.at(-1)!.commandId.startsWith("routine-wake:"));
      }),
    );
  },
);

it.effect("a heartbeat leaves out open work that was closed without a report", () => {
  const world = makeRoutineWorld();
  const item = {
    threadId: ThreadId.make("thread:watched"),
    startedAt: "2026-11-30T10:00:00.000Z",
    changedAt: "2026-11-30T11:00:00.000Z",
  };
  world.bot.botConfig = {
    enabled: true,
    muteChildren: false,
    openWork: [
      { ...item, id: "item-running", title: "Fix the invoice export", state: "running" },
      {
        ...item,
        id: "item-closed",
        title: "Watch the desktop builds",
        state: "closed",
        outcome: "completed",
        reason: "Julio already has the outcome.",
        closedBy: "bot",
      },
    ],
  };
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      const text = (yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT")).initialMessage!
        .text;
      assert.include(text, '"Fix the invoice export" (running');
      assert.notInclude(text, "Watch the desktop builds");
    }),
  );
});

it.effect("a heartbeat with no projects leaves the projects line out", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      const text = (yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT")).initialMessage!
        .text;
      assert.include(text, "Other routines: none.");
      assert.notInclude(text, "Projects the Bot looks after");
    }),
  );
});

it.effect(
  "the chief's heartbeat shows a maintenance failure only until it was sent or a heartbeat saw it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-heartbeat-" });
      const queue = path.join(home, "maintenance-failures");
      yield* fs.makeDirectory(queue);
      // `at` is when the job started; the file's write time is when its result was recorded.
      const writeLast = (kind: string, writtenAt: string, result: object) =>
        Effect.gen(function* () {
          const file = path.join(home, kind, "last.json");
          yield* fs.makeDirectory(path.join(home, kind), { recursive: true });
          yield* fs.writeFileString(
            file,
            JSON.stringify({
              id: "67c019ba-59cb-4d62-9f61-d077cabcbac5",
              night: "2026-11-30",
              at: "2026-11-30T09:10:00.000Z",
              status: "failed",
              step: "Merge upstream main",
              reason: "Conflict.",
              logPath: path.join(home, kind, "nightly.log"),
              commit: null,
              upstream: { main: null },
              ...result,
            }),
          );
          // A number here is in seconds, as Node's utimes reads it.
          const seconds = Date.parse(writtenAt) / 1000;
          yield* fs.utimes(file, seconds, seconds);
        });

      const world = makeRoutineWorld();
      world.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
      yield* run(
        world,
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-30T09:00:00.000Z"));
          const { routines, scheduled } = yield* services;
          const catchUp = yield* routines.save(
            { botThreadId: botId, title: "Nightly catch-up", prompt: "Catch up with upstream." },
            { kind: "bot" },
          );
          const catchUpRun = yield* runOnce(world, catchUp.task.id, "Merge failed.", "failed");
          yield* writeLast("catch-up", "2026-11-30T09:16:00.000Z", {
            threadId: catchUpRun.threadId,
          });
          yield* writeLast("update", "2026-11-30T09:16:00.000Z", {
            status: "ok",
            step: null,
            reason: null,
          });
          const heartbeat = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "bot" },
          );
          const textOf = Effect.map(
            runOnce(world, heartbeat.task.id, "NOTHING TO REPORT"),
            (launch) => launch.initialMessage!.text,
          );
          // A first heartbeat shows it, and so does one whose previous run started before it.
          assert.include(yield* textOf, "- Nuko: catch-up failed for 2026-11-30");
          yield* TestClock.setTime(Date.parse("2026-11-30T10:00:00.000Z"));
          const first = yield* textOf;
          assert.include(first, 'catch-up failed for 2026-11-30 at "Merge upstream main"');
          assert.include(first, '"Nightly catch-up": failed at');
          // The previous heartbeat already saw it, as the catch-up routine's result too.
          const second = yield* textOf;
          assert.notInclude(second, "catch-up failed");
          assert.notInclude(second, "Nightly catch-up");
          assert.include(second, "- Nuko: service update ok for 2026-11-30.");

          // An update that started before a heartbeat and failed while it ran is new to the next.
          yield* TestClock.setTime(Date.parse("2026-11-30T11:00:00.000Z"));
          yield* scheduled.runNow({ id: heartbeat.task.id });
          const running = world.launched.at(-1)!.threadId!;
          yield* writeLast("update", "2026-11-30T11:10:00.000Z", {
            at: "2026-11-30T10:50:00.000Z",
            step: "Restart the service",
          });
          yield* TestClock.setTime(Date.parse("2026-11-30T11:20:00.000Z"));
          const settled = world.finishRun(running, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: running,
            runId: settled.id,
            outcome: "completed",
          });
          assert.include(yield* textOf, 'service update failed for 2026-11-30 at "Restart');
        }),
      ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));

      // A failure already sent to the chief is not new, even to a first heartbeat.
      yield* fs.writeFileString(path.join(queue, "sent-2026-11-30-catch-up"), "");
      const fresh = makeRoutineWorld();
      fresh.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
      yield* run(
        fresh,
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-11-30T12:00:00.000Z"));
          const { routines } = yield* services;
          const heartbeat = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "bot" },
          );
          const text = (yield* runOnce(fresh, heartbeat.task.id, "NOTHING TO REPORT"))
            .initialMessage!.text;
          assert.include(text, "Last heartbeat: none");
          assert.notInclude(text, "catch-up failed");
        }),
      ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
