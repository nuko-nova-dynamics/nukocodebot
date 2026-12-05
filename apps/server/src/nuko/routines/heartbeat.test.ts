import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NUKO_HEARTBEAT_CHECKLIST,
  ProviderInstanceId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { NukoMaintenanceToolkit, nukoMaintenanceHandlers } from "../maintenanceStatus.ts";
import { NUKO_LIST_ONLY_MESSAGE_PREFIX } from "../notifications/messagedKind.ts";
import * as CheckBackService from "../checkBacks/CheckBackService.ts";
import * as IntentService from "../intents/IntentService.ts";
import * as HistorySearchService from "../memory/HistorySearchService.ts";
import * as ProposalService from "../proposals/ProposalService.ts";
import * as WaitService from "../waits/WaitService.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import { heartbeatModel, heartbeatRunText } from "./heartbeat.ts";
import { heartbeatOwnerCheck } from "./heartbeatCaller.ts";
import { RoutineToolkit, routineToolHandlers } from "./mcp.ts";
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
      {
        id: "item-2",
        title: "Rotate the VPS certificates",
        threadId: ThreadId.make("thread:certs"),
        environmentId: EnvironmentId.make("environment:vps"),
        machine: "vps",
        state: "running",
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
      assert.notInclude(text, "threadId thread:invoice; environmentId");
      // A linked machine's worker can only be read with its environmentId.
      assert.include(text, "threadId thread:certs; environmentId environment:vps)");
      assert.include(text, 'a gap, not a failure: report it on a separate line starting "Gap:"');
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

it.effect(
  "a heartbeat surfaces open standing goals (overdue/stale) and repeated routine failures",
  () => {
    const world = makeRoutineWorld();
    world.bot.botConfig = {
      enabled: true,
      muteChildren: false,
      goals: [
        {
          id: "g-overdue",
          text: "Ship invoice export",
          priority: "high",
          due: "2026-11-01",
          state: "open",
          setBy: "julio",
          createdAt: "2026-10-01T00:00:00.000Z",
          changedAt: "2026-10-01T00:00:00.000Z",
        },
        {
          id: "g-done",
          text: "Already finished goal",
          priority: "normal",
          state: "done",
          setBy: "bot",
          createdAt: "2026-10-01T00:00:00.000Z",
          changedAt: "2026-10-02T00:00:00.000Z",
        },
      ],
    };
    return run(
      world,
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-03T12:00:00.000Z"));
        const { routines } = yield* services;
        const flaky = yield* routines.save(
          { botThreadId: botId, title: "Flaky feed", prompt: "Check feed." },
          { kind: "user" },
        );
        yield* runOnce(world, flaky.task.id, "Feed timeout", "failed");
        yield* runOnce(world, flaky.task.id, "Feed timeout", "failed");

        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "bot" },
        );
        const launch = yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT");
        const text = launch.initialMessage!.text;
        assert.include(text, "- Standing goals (open):");
        assert.include(
          text,
          '"Ship invoice export" (high priority; overdue, due 2026-11-01; no update in 63 days)',
        );
        assert.notInclude(text, "Already finished goal");
        assert.include(text, '"Flaky feed": failed at');
        assert.include(text, "(2 identical failures in a row)");
      }),
    );
  },
);

it("uses the local calendar day for due dates and ranks overdue or stale goals ahead of the display cap", () => {
  // 2026-12-04T01:00:00Z is still 2026-12-03 in UTC-5 (e.g. Miami at 8 p.m.).
  const goals = [
    ...Array.from({ length: 10 }, (_, index) => ({
      id: `hi-${index}`,
      text: `Future high goal ${index + 1}`,
      state: "open" as const,
      priority: "high" as const,
      setBy: "julio" as const,
      due: "2026-12-20",
      createdAt: "2026-12-03T10:00:00.000Z",
      changedAt: "2026-12-03T10:00:00.000Z",
    })),
    {
      id: "due-today-local",
      text: "Due tonight local time",
      state: "open" as const,
      priority: "normal" as const,
      setBy: "julio" as const,
      due: "2026-12-03",
      createdAt: "2026-12-03T10:00:00.000Z",
      changedAt: "2026-12-03T10:00:00.000Z",
    },
    {
      id: "overdue-normal",
      text: "Overdue normal goal",
      state: "open" as const,
      priority: "normal" as const,
      setBy: "julio" as const,
      due: "2026-12-01",
      createdAt: "2026-12-01T10:00:00.000Z",
      changedAt: "2026-12-03T10:00:00.000Z",
    },
    {
      id: "stale-normal",
      text: "Stale normal goal",
      state: "open" as const,
      priority: "normal" as const,
      setBy: "julio" as const,
      createdAt: "2026-11-20T10:00:00.000Z",
      changedAt: "2026-11-20T10:00:00.000Z",
    },
  ];
  const text = heartbeatRunText({
    at: "2026-12-04T01:00:00.000Z",
    today: "2026-12-03",
    openWork: [],
    openWorkHidden: 0,
    goals,
    projects: [],
    routines: [],
    lastHeartbeat: null,
    nuko: null,
  });
  assert.include(text, '"Overdue normal goal" (overdue, due 2026-12-01)');
  assert.include(text, '"Stale normal goal" (no update in 13 days)');
  assert.notInclude(text, '"Due tonight local time" (overdue');
  assert.include(text, "and 3 more");
});

it("ranks actionable goals ahead of blocked ones, surfaces criteria/verify/cadence, and masks secrets", () => {
  const text = heartbeatRunText({
    at: "2026-12-04T12:00:00.000Z",
    today: "2026-12-04",
    openWork: [],
    openWorkHidden: 0,
    goals: [
      {
        id: "blocked-fresh",
        text: "Wait on vendor invoice",
        priority: "high",
        state: "open",
        setBy: "julio",
        waitingOn: "Sarah reply token=supersecret123",
        createdAt: "2026-12-03T10:00:00.000Z",
        changedAt: "2026-12-03T10:00:00.000Z",
      },
      {
        id: "active-ready",
        text: "Keep nightly evals green",
        priority: "normal",
        state: "open",
        setBy: "bot",
        cadence: "active",
        criteria: "All eval suites pass",
        verifyCommand: "vp test run apps/server/src/nuko/promptSurface.test.ts",
        createdAt: "2026-12-03T10:00:00.000Z",
        changedAt: "2026-12-03T10:00:00.000Z",
      },
      {
        id: "overdue-blocked",
        text: "Ship billing migration",
        priority: "normal",
        state: "open",
        setBy: "julio",
        due: "2026-12-01",
        waitingOn: "PR #281 merge",
        createdAt: "2026-11-30T10:00:00.000Z",
        changedAt: "2026-12-03T10:00:00.000Z",
      },
    ],
    projects: [],
    routines: [],
    lastHeartbeat: null,
    nuko: null,
  });
  const overdueBlockedPos = text.indexOf('"Ship billing migration"');
  const activeReadyPos = text.indexOf('"Keep nightly evals green"');
  const blockedFreshPos = text.indexOf('"Wait on vendor invoice"');
  assert.isAbove(overdueBlockedPos, -1);
  assert.isAbove(activeReadyPos, overdueBlockedPos);
  assert.isAbove(blockedFreshPos, activeReadyPos);
  assert.include(
    text,
    '"Keep nightly evals green" (active cadence; criteria: All eval suites pass; verify: vp test run apps/server/src/nuko/promptSurface.test.ts)',
  );
  assert.include(
    text,
    '"Wait on vendor invoice" (high priority; blocked, waiting on: Sarah reply [secret withheld])',
  );
  assert.notInclude(text, "supersecret123");
});

it("reserves heartbeat slots for actionable goals even behind ten overdue blockers and keeps verifyCommand verbatim", () => {
  const exactVerifyCommand =
    'rg "two  spaces" apps/server/src/nuko/routines/heartbeat.ts && vp test run apps/server/src/nuko/routines/heartbeat.test.ts --reporter=verbose --pool=forks';
  assert.isAbove(exactVerifyCommand.length, 120);
  const goals = [
    ...Array.from({ length: 10 }, (_, index) => ({
      id: `overdue-blocked-${index}`,
      text: `Blocked overdue ${index + 1}`,
      priority: "high" as const,
      state: "open" as const,
      setBy: "julio" as const,
      due: `2026-11-${String(index + 10).padStart(2, "0")}`,
      waitingOn: `Vendor #${index + 1}`,
      createdAt: "2026-11-01T00:00:00.000Z",
      changedAt: "2026-12-03T00:00:00.000Z",
    })),
    {
      id: "active-unblocked",
      text: "Verify exact command",
      priority: "normal" as const,
      state: "open" as const,
      setBy: "bot" as const,
      cadence: "active" as const,
      verifyCommand: exactVerifyCommand,
      createdAt: "2026-12-03T10:00:00.000Z",
      changedAt: "2026-12-03T10:00:00.000Z",
    },
    {
      id: "multiline-verify",
      text: "Multiline command goal",
      priority: "normal" as const,
      state: "open" as const,
      setBy: "bot" as const,
      verifyCommand: "echo one\necho two",
      createdAt: "2026-12-03T11:00:00.000Z",
      changedAt: "2026-12-03T11:00:00.000Z",
    },
  ];
  const text = heartbeatRunText({
    at: "2026-12-04T12:00:00.000Z",
    today: "2026-12-04",
    openWork: [],
    openWorkHidden: 0,
    goals,
    projects: [],
    routines: [],
    lastHeartbeat: null,
    nuko: null,
  });
  assert.include(text, `"Verify exact command" (active cadence; verify: ${exactVerifyCommand})`);
  assert.include(text, '"Multiline command goal" (verify: see t3_bot_memory_read)');
  assert.include(text, "and 2 more");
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

it.effect("a heartbeat's silence marker stays literal until its log fence actually closes", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      const log = ["Line 1: checker output", "~~~text", "```"];
      const counts: number[] = [];
      for (const report of [
        ["- Logs:", "", "  ~~~text", "  all quiet", "    ~~~", "", "NOTHING TO REPORT"],
        ["> ~~~text", `> ${"log ".repeat(1_100)}`, "> ~~~", "NOTHING TO REPORT"],
        [...log, "~~~", "NOTHING TO REPORT"],
        [...log, "NOTHING TO REPORT"],
      ]) {
        yield* runOnce(world, heartbeat.task.id, report.join("\n"));
        counts.push(world.sent.length);
      }
      assert.deepStrictEqual(counts, [0, 0, 0, 1]);
      assert.isTrue(world.sent[0]!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
      assert.include(world.sent[0]!.text, log.join("\n"));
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

it.effect(
  "only a heartbeat run lists and calls its Bot's routine list, and reads it for that Bot",
  () => {
    const world = makeRoutineWorld();
    const otherBot = ThreadId.make("thread:other-bot");
    world.addThread(otherBot, { botConfig: { enabled: true, muteChildren: false } });
    const plain = ThreadId.make("thread:plain");
    world.addThread(plain);
    const tools = McpHttpServer.toolkitRegistration(RoutineToolkit, routineToolHandlers).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        Layer.mock(BotService.BotService)({
          isBot: (threadId) => Effect.succeed(world.threads.get(threadId)?.botConfig != null),
        }),
      ),
      Layer.provide(Layer.mock(WatcherService.WatcherService)({ list: () => Effect.succeed([]) })),
      Layer.provide(Layer.mock(WaitService.WaitService)({})),
      Layer.provide(Layer.mock(CheckBackService.CheckBackService)({})),
      Layer.provide(Layer.mock(HistorySearchService.BotHistorySearchService)({})),
      Layer.provide(Layer.mock(IntentService.IntentService)({})),
      Layer.provide(Layer.mock(ProposalService.ProposalService)({})),
    );
    const clientInfo = { name: "heartbeat-tools-test", version: "1" };
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      clientCapabilities: {},
      clientInfo,
      protocolVersion: "2025-06-18",
      initializePayload: { capabilities: {}, clientInfo, protocolVersion: "2025-06-18" },
      getClient: Effect.die("In-process calls need no client connection."),
    });
    return Effect.gen(function* () {
      const { routines } = yield* services;
      yield* routines.save(
        { botThreadId: otherBot, title: "Other Bot's job", prompt: "Not this Bot's." },
        { kind: "bot" },
      );
      const job = yield* routines.save(
        { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
        { kind: "bot" },
      );
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      const heartbeatRun = (yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT"))
        .threadId!;
      const jobRun = (yield* runOnce(world, job.task.id, "NOTHING TO REPORT")).threadId!;

      const ownerOf = yield* heartbeatOwnerCheck;
      assert.strictEqual(yield* ownerOf(heartbeatRun), botId);
      assert.isUndefined(yield* ownerOf(jobRun));
      assert.isUndefined(yield* ownerOf(plain));

      const heartbeatOf = yield* ownerOf(heartbeatRun);
      const server = yield* McpServer.McpServer;
      const as = (threadId: ThreadId) =>
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env:here"),
          requestNamespace: threadId,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 1,
          client: undefined,
          thread: {
            threadId,
            providerSessionId: `session:${threadId}`,
            providerInstanceId: ProviderInstanceId.make("codex"),
            ...(threadId === heartbeatRun ? { heartbeatOf } : {}),
          },
        });
      const listed = (threadId: ThreadId) =>
        Effect.sync(() =>
          server.tools
            .filter(({ annotations }) =>
              Context.getOrUndefined(annotations, McpSchema.EnabledWhen)!(client.initializePayload),
            )
            .map(({ tool }) => tool.name),
        ).pipe(as(threadId));
      const call = (threadId: ThreadId, name: string, args: object = {}) =>
        server
          .callTool({ name, arguments: args })
          .pipe(as(threadId), Effect.provideService(McpSchema.McpServerClient, client));
      // An unlisted tool is not found; a listed one refused for this caller is an error result.
      const refused = (threadId: ThreadId, name: string, args: object = {}) =>
        Effect.result(call(threadId, name, args)).pipe(
          Effect.map((result) => result._tag === "Failure" || result.success.isError === true),
        );

      assert.deepStrictEqual(yield* listed(heartbeatRun), ["t3_bot_routine_list"]);
      const own = (yield* call(heartbeatRun, "t3_bot_routine_list")).structuredContent as {
        readonly routines: ReadonlyArray<{ readonly title: string }>;
      };
      assert.deepStrictEqual(own.routines.map((routine) => routine.title).sort(), [
        "Heartbeat",
        "PR queue",
      ]);
      // Writes stay the Bot's own.
      assert.isTrue(
        yield* refused(heartbeatRun, "t3_bot_routine_save", {
          title: "Sneaky",
          prompt: "Change something.",
        }),
      );

      for (const other of [jobRun, plain]) {
        assert.deepStrictEqual(yield* listed(other), []);
        assert.isTrue(yield* refused(other, "t3_bot_routine_list"));
      }
    }).pipe(
      Effect.provide(tools.pipe(Layer.provideMerge(world.layer))),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  },
);

it.effect(
  "a heartbeat run's status and routine list leave out a maintenance failure already sent; the Bot still sees it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-heartbeat-tools-" });
      const world = makeRoutineWorld();
      world.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
      const tools = Layer.mergeAll(
        McpHttpServer.toolkitRegistration(RoutineToolkit, routineToolHandlers),
        McpHttpServer.toolkitRegistration(NukoMaintenanceToolkit, nukoMaintenanceHandlers),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(BotService.BotService)({
            isBot: (threadId) => Effect.succeed(world.threads.get(threadId)?.botConfig != null),
          }),
        ),
        Layer.provide(
          Layer.mock(WatcherService.WatcherService)({ list: () => Effect.succeed([]) }),
        ),
        Layer.provide(Layer.mock(WaitService.WaitService)({})),
        Layer.provide(Layer.mock(CheckBackService.CheckBackService)({})),
        Layer.provide(Layer.mock(HistorySearchService.BotHistorySearchService)({})),
        Layer.provide(Layer.mock(IntentService.IntentService)({})),
        Layer.provide(Layer.mock(ProposalService.ProposalService)({})),
      );
      const clientInfo = { name: "heartbeat-maintenance-test", version: "1" };
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        clientCapabilities: {},
        clientInfo,
        protocolVersion: "2025-06-18",
        initializePayload: { capabilities: {}, clientInfo, protocolVersion: "2025-06-18" },
        getClient: Effect.die("In-process calls need no client connection."),
      });
      yield* Effect.gen(function* () {
        const { routines } = yield* services;
        const catchUp = yield* routines.save(
          { botThreadId: botId, title: "Nightly catch-up", prompt: "Catch up with upstream." },
          { kind: "bot" },
        );
        const catchUpRun = (yield* runOnce(world, catchUp.task.id, "Merge failed.", "failed"))
          .threadId!;
        yield* fs.makeDirectory(path.join(home, "catch-up"), { recursive: true });
        yield* fs.writeFileString(
          path.join(home, "catch-up", "last.json"),
          JSON.stringify({
            id: "67c019ba-59cb-4d62-9f61-d077cabcbac5",
            threadId: catchUpRun,
            night: "2026-11-30",
            at: "2026-11-30T09:10:00.000Z",
            status: "failed",
            step: "Merge upstream main",
            reason: "Conflict.",
            logPath: path.join(home, "catch-up", "nightly.log"),
            commit: null,
            upstream: { main: null },
          }),
        );
        // The chief was already told.
        yield* fs.makeDirectory(path.join(home, "maintenance-failures"));
        yield* fs.writeFileString(
          path.join(home, "maintenance-failures", "sent-2026-11-30-catch-up"),
          "",
        );
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "bot" },
        );
        const heartbeatRun = (yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT"))
          .threadId!;

        const server = yield* McpServer.McpServer;
        const call = (threadId: ThreadId, name: string) =>
          server.callTool({ name, arguments: {} }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env:here"),
              requestNamespace: threadId,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 1,
              client: undefined,
              thread: {
                threadId,
                providerSessionId: `session:${threadId}`,
                providerInstanceId: ProviderInstanceId.make("codex"),
                ...(threadId === botId ? { bot: true } : { heartbeatOf: botId }),
              },
            }),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.map(
              (result) =>
                result.structuredContent as {
                  readonly catchUp?: { readonly status: string } | null;
                  readonly routines?: ReadonlyArray<{
                    readonly title: string;
                    readonly lastResult: unknown;
                  }>;
                },
            ),
          );
        // Each routine's title, and whether its last result is shown.
        const titles = (threadId: ThreadId) =>
          Effect.map(call(threadId, "t3_bot_routine_list"), (content) =>
            content
              .routines!.map((routine) => `${routine.title}: ${routine.lastResult !== null}`)
              .sort(),
          );

        assert.notProperty(yield* call(heartbeatRun, "t3_bot_nuko_status"), "catchUp");
        assert.deepStrictEqual(yield* titles(heartbeatRun), [
          "Heartbeat: true",
          "Nightly catch-up: false",
        ]);
        assert.strictEqual((yield* call(botId, "t3_bot_nuko_status")).catchUp?.status, "failed");
        assert.deepStrictEqual(yield* titles(botId), ["Heartbeat: true", "Nightly catch-up: true"]);
      }).pipe(
        Effect.provide(tools.pipe(Layer.provideMerge(world.layer))),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(
          Layer.mergeAll(SqlitePersistence.layerMemory, ServerConfig.layerTest(home, home)),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
