import * as SlowClock from "../../../testkit/slowClock.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeEach, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { NUKO_HEARTBEAT_CHECKLIST } from "@t3tools/contracts/nuko/routines";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { NUKO_LIST_ONLY_MESSAGE_PREFIX } from "../notifications/messagedKind.ts";
import * as CheckBackService from "../checkBacks/CheckBackService.ts";
import * as HistorySearchService from "../memory/HistorySearchService.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import {
  canSkipUnchangedHeartbeat,
  HEARTBEAT_UNCHANGED_SKIP_REASON,
  heartbeatLaunchParts,
  heartbeatModel,
  heartbeatRunText,
  heartbeatSnapshotFingerprint,
  LocalGitRemote,
  type HeartbeatSnapshot,
} from "./heartbeat.ts";
import { ensureBotChatTables } from "../botChat/store.ts";
import {
  ensureOpenWorkTable,
  makeOpenWorkStore,
  OPEN_WORK_BY_OWNER,
  OPEN_WORK_NOT_OWNER,
} from "../openWork/openWorkStore.ts";
import { NukoGh, NukoGhError, type ProjectOpenPullRequest } from "../pullRequests/github.ts";
import { heartbeatOwnerCheck } from "./heartbeatCaller.ts";
import * as RoutineService from "./RoutineService.ts";
import { insertOccurrence } from "./routineStore.ts";
import { routineLaunches } from "./routineTasks.ts";
import * as RsiService from "../rsi/RsiService.ts";
import { RoutineToolkit, routineToolHandlers, routineMemoryCheck } from "./mcp.ts";
import { botId, commandFor, makeRoutineWorld, model, scratch } from "./RoutineTestkit.ts";
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { run, services, runOnce } from "./heartbeat.testkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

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
      {
        id: "item-closed",
        title: "Watch the desktop builds",
        threadId: ThreadId.make("thread:watched"),
        state: "closed",
        outcome: "completed",
        reason: "Alex already has the outcome.",
        closedBy: "bot",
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
      assert.notInclude(text, "Watch the desktop builds");
      assert.notInclude(text, "threadId thread:invoice; environmentId");
      assert.include(text, "threadId thread:certs; environmentId environment:vps)");
      assert.include(text, 'a gap, not a failure: report it on a separate line starting "Gap:"');
      assert.include(text, '"PR queue": attention at');
      assert.include(text, "PR #12 has failing checks.");
      assert.include(text, "Last heartbeat: none");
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
          setBy: "owner",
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
        assert.include(text, "Also check the open standing goals below");
        assert.include(text, "- Standing goals (open):");
        assert.include(
          text,
          '[goal g-overdue] "Ship invoice export" (high priority; overdue, due 2026-11-01; no update in 63 days)',
        );
        assert.notInclude(text, "Already finished goal");
        assert.include(text, '"Flaky feed": failed at');
        assert.include(text, "(2 identical failures in a row)");
      }),
    );
  },
);

it("formats heartbeat snapshot: local due dates, goal ranking, secret masking, verifyCommand, and empty sections", () => {
  const exactVerifyCommand =
    'rg "two  spaces" apps/server/src/nuko/routines/heartbeat.ts && vp test run apps/server/src/nuko/routines/heartbeat.test.ts --reporter=verbose --pool=forks';
  const baseGoal = {
    state: "open" as const,
    priority: "normal" as const,
    setBy: "owner" as const,
    createdAt: "2026-12-03T10:00:00.000Z",
    changedAt: "2026-12-03T10:00:00.000Z",
  };
  const goals = [
    ...Array.from({ length: 10 }, (_, index) => ({
      ...baseGoal,
      id: `overdue-blocked-${index}`,
      text: `Blocked overdue ${index + 1}`,
      priority: "high" as const,
      due: `2026-11-${String(index + 10).padStart(2, "0")}`,
      waitingOn: `Vendor #${index + 1} token=supersecret123`,
    })),
    { ...baseGoal, id: "due-today", text: "Due tonight local time", due: "2026-12-03" },
    {
      ...baseGoal,
      id: "stale",
      text: "Stale normal goal",
      createdAt: "2026-11-20T10:00:00.000Z",
      changedAt: "2026-11-20T10:00:00.000Z",
    },
    {
      ...baseGoal,
      id: "active-ready",
      text: "Keep nightly evals green",
      setBy: "bot" as const,
      cadence: "active" as const,
      criteria: "All eval suites pass",
      verifyCommand: exactVerifyCommand,
    },
    {
      ...baseGoal,
      id: "multiline-verify",
      text: "Multiline command goal",
      setBy: "bot" as const,
      verifyCommand: "echo one\necho two",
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
  assert.include(text, "Other routines: none.");
  assert.notInclude(text, "Projects the Bot looks after");
  assert.notInclude(text, '"Due tonight local time" (overdue');
  assert.include(text, "[secret withheld]");
  assert.notInclude(text, "supersecret123");
  assert.include(
    text,
    `[goal active-ready] "Keep nightly evals green" (active cadence; criteria: All eval suites pass; verify: ${exactVerifyCommand})`,
  );
  assert.include(
    text,
    '[goal multiline-verify] "Multiline command goal" (verify: see t3_bot_memory_read)',
  );
  assert.include(text, "and 4 more");

  // Default heartbeat checklist covers standing goals, and heartbeat cadence ranks ahead of manual.
  assert.include(NUKO_HEARTBEAT_CHECKLIST, "6. Standing goals:");
  const noGoalsText = heartbeatRunText({
    at: "2026-12-04T01:00:00.000Z",
    today: "2026-12-03",
    openWork: [],
    openWorkHidden: 0,
    goals: [],
    projects: [],
    routines: [],
    lastHeartbeat: null,
    nuko: null,
  });
  assert.notInclude(noGoalsText, "Also check the open standing goals below");

  const cadenceText = heartbeatRunText({
    at: "2026-12-04T01:00:00.000Z",
    today: "2026-12-03",
    openWork: [],
    openWorkHidden: 0,
    goals: [
      { ...baseGoal, id: "g-manual", text: "Manual goal", cadence: "manual" },
      { ...baseGoal, id: "g-heartbeat", text: "Heartbeat goal", cadence: "heartbeat" },
      { ...baseGoal, id: "g-active", text: "Active goal", cadence: "active" },
    ],
    projects: [],
    routines: [],
    lastHeartbeat: null,
    nuko: null,
  });
  assert.isBelow(cadenceText.indexOf("[goal g-active]"), cadenceText.indexOf("[goal g-heartbeat]"));
  assert.isBelow(cadenceText.indexOf("[goal g-heartbeat]"), cadenceText.indexOf("[goal g-manual]"));
});

it("a heartbeat tells the Bot its overdue report stays in its open work, not on the owner's list", () => {
  const text = heartbeatRunText({
    at: "2026-12-04T01:00:00.000Z",
    today: "2026-12-03",
    openWork: [
      {
        id: "item-late",
        title: "Fix the invoice export",
        threadId: ThreadId.make("thread:invoice"),
        state: "ended",
        outcome: "completed",
        unreported: true,
        startedAt: "2026-12-03T10:00:00.000Z",
        changedAt: "2026-12-03T11:00:00.000Z",
      },
    ],
    openWorkHidden: 0,
    projects: [],
    routines: [],
    lastHeartbeat: null,
    nuko: null,
  });
  assert.include(text, "(ended, completed, not reported long after it ended;");
  assert.include(
    text,
    "stays in the Bot's open work until the Bot reports or closes it; it does not reach Alex by itself.",
  );
  assert.notInclude(text, "his list, not reported");
});

it.effect(
  "a heartbeat keeps the last attention report across quiet runs so overdue goals do not oscillate",
  () => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "bot" },
        );
        yield* runOnce(
          world,
          heartbeat.task.id,
          "Line 6: [goal g-overdue] is overdue since 2026-12-04.",
        );
        yield* SlowClock.adjust("1 hour");
        yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT");
        yield* SlowClock.adjust("1 hour");
        const thirdPrompt = (yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT"))
          .initialMessage!.text;
        assert.include(thirdPrompt, "- Last heartbeat: nothing at ");
        assert.include(thirdPrompt, "- Last heartbeat report: attention at ");
        assert.include(thirdPrompt, "Line 6: [goal g-overdue] is overdue since 2026-12-04.");
      }),
    );
  },
);

it.effect("a heartbeat's finding waits on Alex's list, whatever the model says about it", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      yield* runOnce(world, heartbeat.task.id, "NEEDS ALEX NOW\nLine 5: PR #3 waits for a review.");
      const quiet = world.sent.at(-1)!;
      assert.isTrue(quiet.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
      assert.include(quiet.text, "Line 5: PR #3 waits for a review.");
      assert.include(quiet.text, "goes on his list without a notification");
      assert.notInclude(quiet.text, "NEEDS ALEX NOW");
      const [listed] = (yield* routines.list()).routines;
      assert.isFalse(listed!.recentRuns?.[0]?.needsOwnerNow);

      const restore = swapNukoOwner({ name: "Sam", pronouns: "they" });
      yield* runOnce(world, heartbeat.task.id, "Line 5: PR #4 waits for a review.");
      assert.include(
        world.sent.at(-1)!.text,
        "What you send Sam from this turn goes on their list without a notification. Act on what is yours to do; tell them only what they would want to know.",
      );
      const snapshot = heartbeatRunText({
        at: "2026-12-04T01:00:00.000Z",
        today: "2026-12-03",
        openWork: [],
        openWorkHidden: 0,
        goals: [],
        projects: [],
        routines: [],
        lastHeartbeat: null,
        nuko: null,
      });
      restore();
      assert.include(snapshot, "What you report goes on Sam's list without a notification.");
      assert.notInclude(snapshot, "NEEDS");
      assert.notInclude(snapshot, "Alex");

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

const FINDING = "Line 2: a worker waits.";

const waitingBot = Effect.fnUntraced(function* (
  world: ReturnType<typeof makeRoutineWorld>,
  sql: SqlClient.SqlClient,
  at: string,
) {
  yield* ensureOpenWorkTable(sql);
  yield* ensureBotChatTables(sql);
  world.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
  const ana = ThreadId.make("thread:ana");
  world.addThread(ana, { title: "Ana", botConfig: { enabled: true, muteChildren: false } });
  yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
    (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
    VALUES ('request-1', ${ana}, 'node', 'user_input', 'pending', ${at}, '{}')`;
});

it.effect("a heartbeat needs Alex now once for a Bot that waits on him with no open card", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      yield* waitingBot(world, sql, DateTime.formatIso(yield* DateTime.now));
      yield* SlowClock.adjust("2 minutes");
      const launch = yield* runOnce(
        world,
        heartbeat.task.id,
        "The model is not available.",
        "failed",
      );
      const urgent = world.sent.at(-1)!;
      assert.isTrue(urgent.commandId.startsWith("routine-wake:"));
      assert.include(urgent.text, "Alex needs to hear this now");
      assert.include(urgent.text, '"Ana" waits for his answer, and no open card shows it.');
      const [listed] = (yield* routines.list()).routines;
      assert.isTrue(listed!.recentRuns?.[0]?.needsOwnerNow);

      const threadId = launch.threadId!;
      const told = world.sent.length;
      const report = world.startReportRun(threadId, "delegated");
      world.finishRun(threadId, "completed", "NOTHING TO REPORT");
      yield* SlowClock.adjust("2 minutes");
      yield* routines.handleRunSettled({ threadId, runId: report.id, outcome: "completed" });
      assert.lengthOf(world.sent, told);

      yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT");
      yield* SlowClock.adjust("1 second");
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      yield* Effect.forEach(Array.from({ length: 100 }), (_, tick) =>
        insertOccurrence(sql, {
          occurrenceId: `skipped-${tick}`,
          taskId: heartbeat.task.id,
          threadId: null,
          messageId: null,
          state: "skipped",
          startedAt,
        }),
      );
      yield* runOnce(world, heartbeat.task.id, FINDING);
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
    }),
  );
});

it.effect("a heartbeat's undelivered news for Alex stays in every later report of that run", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      yield* waitingBot(world, sql, DateTime.formatIso(yield* DateTime.now));
      yield* SlowClock.adjust("2 minutes");
      const threadId = (yield* runOnce(world, heartbeat.task.id, FINDING)).threadId!;
      yield* SlowClock.adjust("2 minutes");
      yield* runOnce(world, heartbeat.task.id, FINDING);
      for (const reply of ["NOTHING TO REPORT", "The backup ran."]) {
        yield* sql`UPDATE nuko_routine_runs SET wake_state = 'pending' WHERE thread_id = ${threadId}`;
        const report = world.startReportRun(threadId, "delegated");
        world.finishRun(threadId, "completed", reply);
        yield* routines.handleRunSettled({ threadId, runId: report.id, outcome: "completed" });
        const wake = world.sent.at(-1)!;
        assert.isTrue(wake.commandId.startsWith("routine-wake:"));
        assert.include(wake.text, '"Ana" waits for his answer');
      }
      assert.include(world.sent.at(-1)!.text, "The backup ran.");
    }),
  );
});

it.effect("a heartbeat whose record check failed leaves the news for the next one", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      yield* waitingBot(world, sql, DateTime.formatIso(yield* DateTime.now));
      yield* SlowClock.adjust("2 minutes");
      yield* SlowClock.adjust("1 second");
      const { scheduled } = yield* services;
      yield* scheduled.runNow({ id: heartbeat.task.id });
      const threadId = world.launched.at(-1)!.threadId!;
      const settled = world.finishRun(threadId, "completed", FINDING);
      world.failNextBotProjectionRead();
      yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome: "completed" });
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));

      yield* runOnce(world, heartbeat.task.id, FINDING);
      assert.include(world.sent.at(-1)!.text, '"Ana" waits for his answer');
    }),
  );
});

it.effect("a heartbeat leaves Alex alone about a question an open card already shows him", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* waitingBot(world, sql, at);
      yield* SlowClock.adjust("2 minutes");
      yield* sql`INSERT INTO nuko_bot_questions
        (question_id, bot_thread_id, created_at, question, options_json, status, source_json)
        VALUES ('card-1', ${botId}, ${at}, 'Which plan?', '[]', 'open',
          ${JSON.stringify({ threadId: "thread:ana", requestId: "request-1" })})`;
      yield* runOnce(world, heartbeat.task.id, FINDING);
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));

      const writtenLate = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { seconds: 5 }),
      );
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('request-2', 'thread:ana', 'node', 'user_input', 'pending', ${writtenLate}, '{}')`;
      yield* SlowClock.adjust("2 minutes");
      yield* runOnce(world, heartbeat.task.id, FINDING);
      assert.include(world.sent.at(-1)!.text, '"Ana" waits for his answer');
    }),
  );
});

it.effect("a heartbeat needs Alex now for work he asked for that failed", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      const heartbeat = yield* routines.save(
        { botThreadId: botId, kind: "heartbeat" },
        { kind: "bot" },
      );
      yield* ensureOpenWorkTable(sql);
      yield* ensureBotChatTables(sql);
      const earlier = yield* runOnce(world, heartbeat.task.id, "NOTHING TO REPORT");
      const store = makeOpenWorkStore(sql);
      const at = DateTime.formatIso(yield* DateTime.now);
      for (const [id, byOwner] of [
        ["deploy", OPEN_WORK_BY_OWNER],
        ["tidy-up", OPEN_WORK_NOT_OWNER],
      ] as const) {
        const runId = RunId.make(`run:${id}`);
        const work = { id, botThreadId: botId, environmentId: "", threadId: id, runId, title: id };
        yield* store.open({ ...work, machine: null, byOwner, at }, "assignment");
        yield* store.transition(id, { states: ["running"], round: 1, runId }, "ended", at, {
          outcome: "failed",
        });
      }
      yield* SlowClock.adjust("2 minutes");
      yield* runOnce(world, heartbeat.task.id, "The backup ran.\nNOTHING TO REPORT");
      const urgent = world.sent.at(-1)!;
      assert.isTrue(urgent.commandId.startsWith("routine-wake:"));
      assert.include(urgent.text, '"deploy", which he asked for, failed.');
      assert.include(urgent.text, "The backup ran.");
      assert.notInclude(urgent.text, "tidy-up");

      const threadId = earlier.threadId!;
      const report = world.startReportRun(threadId, "delegated");
      world.finishRun(threadId, "completed", "NOTHING TO REPORT");
      yield* SlowClock.adjust("2 minutes");
      yield* routines.handleRunSettled({ threadId, runId: report.id, outcome: "completed" });
      assert.strictEqual(world.sent.at(-1), urgent);
    }),
  );
});

it.effect.each([
  { first: OPEN_WORK_BY_OWNER, second: OPEN_WORK_NOT_OWNER, raised: false },
  { first: OPEN_WORK_NOT_OWNER, second: OPEN_WORK_BY_OWNER, raised: true },
] as const)(
  "a worker's failed second job needs Alex now only if he asked for that one: $raised",
  ({ first, second, raised }) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "bot" },
        );
        yield* ensureOpenWorkTable(sql);
        yield* ensureBotChatTables(sql);
        const store = makeOpenWorkStore(sql);
        const at = DateTime.formatIso(yield* DateTime.now);
        const work = { id: "deploy", botThreadId: botId, environmentId: "", threadId: "deploy" };
        const job = { ...work, title: "deploy", machine: null, at };
        const [one, two] = [RunId.make("run:1"), RunId.make("run:2")];
        yield* store.open({ ...job, runId: one, byOwner: first }, "assignment");
        const expect = { states: ["running"], round: 1, runId: one } as const;
        yield* store.transition("deploy", expect, "ended", at, { outcome: "completed" });
        yield* store.transition("deploy", { ...expect, states: ["ended"] }, "reported", at);
        yield* store.open({ ...job, runId: two, byOwner: second }, "followUp");
        const later = { states: ["running"], round: 2, runId: two } as const;
        assert.isTrue(yield* store.transition("deploy", later, "ended", at, { outcome: "failed" }));
        yield* SlowClock.adjust("2 minutes");
        yield* runOnce(world, heartbeat.task.id, FINDING);
        const { text } = world.sent.at(-1)!;
        assert.strictEqual(text.includes('"deploy", which he asked for, failed.'), raised);
      }),
    );
  },
);

it.effect("the chief gets a heartbeat once, and one Alex deleted stays deleted", () => {
  const world = makeRoutineWorld();
  world.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      yield* routines.reconcile();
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
    assert.deepStrictEqual(yield* choose(true, { claude: { enabled: true } }), model);
    assert.deepStrictEqual(yield* heartbeatModel(model), model);
  });
});

it.effect("a failing heartbeat interrupts Alex once, then waits on his list", () => {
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
      yield* runOnce(
        world,
        heartbeat.task.id,
        "NEEDS ALEX NOW\nLine 4: last night's update failed.",
        "failed",
      );
      assert.isTrue(world.sent.at(-1)!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
    }),
  );
});

it.effect("the chief's heartbeat shows a maintenance failure only until a heartbeat saw it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-heartbeat-" });
    const queue = path.join(home, "maintenance-failures");
    yield* fs.makeDirectory(queue);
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
        assert.include(yield* textOf, "- Nuko: catch-up failed for 2026-11-30");
        yield* TestClock.setTime(Date.parse("2026-11-30T10:00:00.000Z"));
        const first = yield* textOf;
        assert.include(first, 'catch-up failed for 2026-11-30 at "Merge upstream main"');
        assert.include(first, '"Nightly catch-up": failed at');
        const second = yield* textOf;
        assert.notInclude(second, "catch-up failed");
        assert.notInclude(second, "Nightly catch-up");
        assert.include(second, "- Nuko: service update ok for 2026-11-30.");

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
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "limits routine reads to heartbeats and opted-in runs, and warns about unavailable tools",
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
      Layer.provide(Layer.mock(CheckBackService.CheckBackService)({})),
      Layer.provide(Layer.mock(HistorySearchService.BotHistorySearchService)({})),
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
      const { scheduled } = yield* services;
      yield* SlowClock.adjust("1 minute");
      yield* scheduled.runNow({ id: job.task.id });
      yield* SlowClock.adjust("1 minute");
      yield* scheduled.runNow({ id: job.task.id });

      const ownerOf = yield* heartbeatOwnerCheck;
      assert.strictEqual(yield* ownerOf(heartbeatRun), botId);
      assert.isUndefined(yield* ownerOf(jobRun));
      assert.isUndefined(yield* ownerOf(plain));

      const heartbeatOf = yield* ownerOf(heartbeatRun);
      const memoryOf = yield* routineMemoryCheck;
      const caller = (threadId: ThreadId) => ({
        threadId,
        providerSessionId: `session:${threadId}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
        bot: threadId === botId,
        ...(threadId === heartbeatRun ? { heartbeatOf } : {}),
      });
      const server = yield* McpServer.McpServer;
      const as = (threadId: ThreadId) =>
        Effect.provideServiceEffect(
          McpInvocationContext.McpInvocationContext,
          Effect.map(memoryOf(caller(threadId)), (routineMemoryOf) => ({
            environmentId: EnvironmentId.make("env:here"),
            requestNamespace: threadId,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 1,
            client: undefined,
            thread: { ...caller(threadId), routineMemoryOf },
          })),
        );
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
      const refused = (threadId: ThreadId, name: string, args: object = {}) =>
        Effect.result(call(threadId, name, args)).pipe(
          Effect.map((result) => result._tag === "Failure" || result.success.isError === true),
        );

      assert.deepStrictEqual(yield* listed(heartbeatRun), ["t3_bot_routine_list"]);
      const own = (yield* call(heartbeatRun, "t3_bot_routine_list")).structuredContent as {
        readonly routines: ReadonlyArray<{
          readonly title: string;
          readonly lastRunStatus: string;
          readonly note?: string;
        }>;
      };
      assert.deepStrictEqual(own.routines.map((routine) => routine.title).sort(), [
        "Heartbeat",
        "PR queue",
      ]);
      const skipped = own.routines.find((routine) => routine.title === "PR queue");
      assert.strictEqual(skipped?.lastRunStatus, "skipped");
      assert.strictEqual(skipped?.note, "Last occurrence skipped: The last run was still working.");
      world.finishRun(world.launched.at(-1)!.threadId!, "completed", "NOTHING TO REPORT");
      assert.isTrue(
        yield* refused(heartbeatRun, "t3_bot_routine_list", {
          botThreadId: otherBot,
        }),
      );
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
      Object.assign(world.bot, {
        activeRunId: RunId.make("run:bot"),
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const save = (fields: object) =>
        call(botId, "t3_bot_routine_save", { routineId: job.task.id, ...fields }).pipe(
          Effect.map((result) => {
            assert.isNotTrue(result.isError, JSON.stringify(result.content));
            return result.structuredContent as { memoryTools?: boolean; warning?: string };
          }),
        );
      const before = yield* save({
        prompt: "Use mcp__t3-code__t3_bot_routine_list and mcp__t3_code__t3_bot_knowledge.",
      });
      assert.include(before.warning ?? "", "t3_bot_routine_list");
      assert.include(before.warning ?? "", "t3_bot_knowledge");
      const after = yield* save({ memoryTools: true });
      assert.isTrue(after.memoryTools);
      assert.isUndefined(after.warning);
      const edited = yield* save({ prompt: "Use t3_bot_routine_list and t3_bot_routine_save." });
      assert.isTrue(edited.memoryTools);
      assert.include(edited.warning ?? "", "t3_bot_routine_save");
      assert.notInclude(edited.warning ?? "", "t3_bot_routine_list");
      assert.deepStrictEqual(yield* listed(jobRun), []);
      yield* SlowClock.adjust("1 second");
      yield* scheduled.runNow({ id: job.task.id });
      const workerId = world.launched.at(-1)!.threadId!;
      Object.assign(world.threads.get(workerId)!, {
        activeRunId: world.runs.get(workerId)![0]!.id,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      assert.deepStrictEqual(yield* listed(workerId), ["t3_bot_routine_list", "t3_bot_knowledge"]);
      assert.isFalse(yield* refused(workerId, "t3_bot_routine_list"));
      assert.isTrue(yield* refused(workerId, "t3_bot_routine_list", { botThreadId: otherBot }));
      assert.isUndefined(yield* memoryOf({ ...caller(workerId), subagent: true }));
      const query = yield* call(workerId, "t3_bot_knowledge", { action: "search", query: "CI" });
      assert.isNotTrue(query.isError, JSON.stringify(query.content));
      assert.isTrue(yield* refused(workerId, "t3_bot_knowledge", { action: "gaps" }));
      assert.isTrue(
        yield* refused(workerId, "t3_bot_knowledge", {
          action: "record",
          topic: "CI",
          claim: "A claim",
          evidence: ["logs"],
        }),
      );
      assert.isTrue(
        yield* refused(workerId, "t3_bot_routine_save", { routineId: job.task.id, paused: true }),
      );
      world.finishRun(workerId, "completed", "Checking in the background.");
      world.startReportRun(workerId, "delegated");
      assert.strictEqual(yield* memoryOf(caller(workerId)), botId);
      world.finishRun(workerId, "completed", "Checked.");
      world.startReportRun(workerId, { kind: "system" });
      assert.deepStrictEqual(yield* listed(workerId), []);
      assert.isTrue(yield* refused(workerId, "t3_bot_routine_list"));
      const disabled = yield* save({
        memoryTools: false,
        schedule: { type: "interval", everyMs: 300_000 },
      });
      assert.isFalse(disabled.memoryTools);
    }).pipe(
      Effect.provide(
        tools.pipe(Layer.provideMerge(world.layer), Layer.provideMerge(RsiService.layer)),
      ),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  },
);

it("injects localWorkers, peerLinks, and projectPullRequests into heartbeatRunText and scrubs volatile timestamps from fingerprints", () => {
  const samplePr: ProjectOpenPullRequest = {
    url: "https://github.com/acme/app/pull/15",
    title: "Add billing retries",
    repo: "acme/app",
    number: 15,
    author: "teammate",
    state: "ready",
    why: "checks passed",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    checksState: "SUCCESS",
    headSha: "a".repeat(40),
    commentCount: 1,
    reviewCount: 1,
    updatedAt: "2026-12-08T10:00:00.000Z",
  };
  const base: HeartbeatSnapshot = {
    at: "2026-12-08T10:00:00.000Z",
    today: "2026-12-08",
    openWork: [],
    openWorkHidden: 0,
    goals: [],
    projects: ["Acme App (/tmp/acme)"],
    routines: [
      {
        title: "CI watch",
        result: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
      },
    ],
    lastHeartbeat: { kind: "nothing", text: "", at: "2026-12-08T09:00:00.000Z" },
    nuko: null,
    pullRequests: null,
    projectPullRequests: { open: [samplePr], total: 1, complete: true },
    localWorkers: [
      {
        threadId: "thread:worker-1",
        title: "Investigate flaky test",
        runStatus: "completed",
        lastRunId: "run:1",
        hasPendingRequest: false,
      },
    ],
    peerLinks: [
      {
        environmentId: "env:mac",
        label: "mac-studio",
        access: "full-access",
        expiresAt: "2026-12-30T00:00:00.000Z",
        expiryBucket: "ok",
        lastError: null,
        fenced: false,
        unreachableSince: null,
      },
    ],
  };

  // Pre-injected prompt includes local workers, linked machines, and project PRs.
  const prompt = heartbeatRunText(base);
  assert.include(prompt, "- Project open pull requests (0 blocked, 1 ready, 0 working):");
  assert.include(
    prompt,
    'acme/app#15 (ready, checks passed, by teammate, 1c/1r): "Add billing retries"',
  );
  assert.include(prompt, "- Local workers (1; already read by Nuko");
  assert.include(prompt, '"Investigate flaky test" (completed; threadId thread:worker-1)');
  assert.include(prompt, "- Linked machines (already read by Nuko):");
  assert.include(prompt, "mac-studio (env:mac): reachable");

  // Volatile routine.result.at (ONLY for kind === "nothing") and PR updatedAt changes do NOT bust the fingerprint.
  const hash1 = heartbeatSnapshotFingerprint(base, NUKO_HEARTBEAT_CHECKLIST);
  const hashNoisyTick = heartbeatSnapshotFingerprint(
    {
      ...base,
      at: "2026-12-08T11:00:00.000Z",
      routines: [
        {
          title: "CI watch",
          result: { kind: "nothing", text: "", at: "2026-12-08T10:55:00.000Z" },
        },
      ],
      projectPullRequests: {
        open: [{ ...samplePr, updatedAt: "2026-12-08T10:50:00.000Z" }],
        total: 1,
        complete: true,
      },
    },
    NUKO_HEARTBEAT_CHECKLIST,
  );
  assert.strictEqual(hash1, hashNoisyTick);

  const blindAt = (at: string) =>
    heartbeatSnapshotFingerprint(
      {
        ...base,
        routines: [
          {
            title: "Work mail",
            result: { kind: "blind", text: "Couldn't see alex@work.example since Dec 5.", at },
          },
        ],
      },
      NUKO_HEARTBEAT_CHECKLIST,
    );
  assert.strictEqual(
    blindAt("2026-12-08T10:00:00.000Z"),
    blindAt("2026-12-08T11:00:00.000Z"),
    "an hour later a blind check is no change",
  );

  // For routines with outcome === "attention", routine.result.at MUST stay in the fingerprint!
  const attentionAt1 = heartbeatSnapshotFingerprint(
    {
      ...base,
      routines: [
        {
          title: "CI watch",
          result: { kind: "attention", text: "Flaky test failed", at: "2026-12-08T09:00:00.000Z" },
        },
      ],
    },
    NUKO_HEARTBEAT_CHECKLIST,
  );
  const attentionAt2 = heartbeatSnapshotFingerprint(
    {
      ...base,
      routines: [
        {
          title: "CI watch",
          result: { kind: "attention", text: "Flaky test failed", at: "2026-12-08T10:00:00.000Z" },
        },
      ],
    },
    NUKO_HEARTBEAT_CHECKLIST,
  );
  assert.notStrictEqual(attentionAt1, attentionAt2);

  // Worker pending request ID/kind changes and stall-state transitions MUST bust the fingerprint.
  const workerPendingReq1 = heartbeatSnapshotFingerprint(
    {
      ...base,
      localWorkers: [
        {
          threadId: "thread:worker-1",
          title: "Investigate flaky test",
          runStatus: "running",
          lastRunId: "run:1",
          hasPendingRequest: true,
          pendingRequests: ["req-1:approval"],
          stallState: "active",
        },
      ],
    },
    NUKO_HEARTBEAT_CHECKLIST,
  );
  const workerPendingReq2 = heartbeatSnapshotFingerprint(
    {
      ...base,
      localWorkers: [
        {
          threadId: "thread:worker-1",
          title: "Investigate flaky test",
          runStatus: "running",
          lastRunId: "run:1",
          hasPendingRequest: true,
          pendingRequests: ["req-2:user_input"],
          stallState: "active",
        },
      ],
    },
    NUKO_HEARTBEAT_CHECKLIST,
  );
  const workerStalled = heartbeatSnapshotFingerprint(
    {
      ...base,
      localWorkers: [
        {
          threadId: "thread:worker-1",
          title: "Investigate flaky test",
          runStatus: "running",
          lastRunId: "run:1",
          hasPendingRequest: true,
          pendingRequests: ["req-1:approval"],
          stallState: "stalled",
        },
      ],
    },
    NUKO_HEARTBEAT_CHECKLIST,
  );
  assert.notStrictEqual(workerPendingReq1, workerPendingReq2);
  assert.notStrictEqual(workerPendingReq1, workerStalled);

  // Project-owning Bot CAN skip when complete project PR state is unchanged.
  assert.isTrue(
    canSkipUnchangedHeartbeat({
      isManual: false,
      checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
      isChief: false,
      hasProjects: true,
      lastHeartbeat: base.lastHeartbeat,
      pullRequests: null,
      projectPullRequests: base.projectPullRequests,
      previousHash: hash1,
      currentHash: hashNoisyTick,
    }),
  );

  // Incomplete, errored, peerLinksError, or verifyCommand standing goals fail closed (never skip).
  assert.isFalse(
    canSkipUnchangedHeartbeat({
      isManual: false,
      checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
      isChief: false,
      hasProjects: true,
      lastHeartbeat: base.lastHeartbeat,
      pullRequests: null,
      projectPullRequests: { open: [samplePr], total: 55, complete: false },
      previousHash: hash1,
      currentHash: hashNoisyTick,
    }),
  );
  assert.isFalse(
    canSkipUnchangedHeartbeat({
      isManual: false,
      checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
      isChief: false,
      hasProjects: true,
      lastHeartbeat: base.lastHeartbeat,
      pullRequests: null,
      projectPullRequests: { error: "gh timeout" },
      previousHash: hash1,
      currentHash: hashNoisyTick,
    }),
  );
  assert.isFalse(
    canSkipUnchangedHeartbeat({
      isManual: false,
      checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
      isChief: false,
      hasProjects: true,
      lastHeartbeat: base.lastHeartbeat,
      pullRequests: null,
      projectPullRequests: base.projectPullRequests,
      previousHash: hash1,
      currentHash: hashNoisyTick,
      peerLinksError: true,
    }),
  );
  assert.isFalse(
    canSkipUnchangedHeartbeat({
      isManual: false,
      checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
      isChief: false,
      hasProjects: true,
      lastHeartbeat: base.lastHeartbeat,
      pullRequests: null,
      projectPullRequests: base.projectPullRequests,
      previousHash: hash1,
      currentHash: hashNoisyTick,
      hasVerifyCommandGoals: true,
    }),
  );

  // Every semantic project PR mutation (including reviewRequests, checkContexts, and comment/review edits) invalidates the fingerprint.
  const prMutations: ReadonlyArray<Partial<ProjectOpenPullRequest>> = [
    { checksState: "FAILURE", state: "blocked", why: "checks failing" },
    { reviewDecision: "CHANGES_REQUESTED", state: "blocked", why: "changes requested" },
    { commentCount: 2 },
    { reviewCount: 2 },
    { mergeable: "CONFLICTING", state: "blocked", why: "merge conflicts" },
    { isDraft: true, state: "working", why: "draft" },
    { headSha: "b".repeat(40) },
    { reviewRequests: ["reviewer-1", "team:acme/core"] },
    { reviewRequests: ["enterprise-team:security-reviewers"] },
    { checkContexts: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }] },
    { latestCommentUpdatedAt: "2026-12-08T10:30:00.000Z" },
    { latestReviewUpdatedAt: "2026-12-08T10:35:00.000Z" },
    { commentsDigest: "abc123" },
    { reviewsDigest: "def456" },
  ];
  for (const mutation of prMutations) {
    const mutatedHash = heartbeatSnapshotFingerprint(
      {
        ...base,
        projectPullRequests: {
          open: [{ ...samplePr, ...mutation }],
          total: 1,
          complete: true,
        },
      },
      NUKO_HEARTBEAT_CHECKLIST,
    );
    assert.notStrictEqual(hash1, mutatedHash);
  }
});

const makeMinimalGitRepo = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  dir: string,
  originUrl?: string,
) {
  yield* fs.makeDirectory(path.join(dir, ".git", "objects"), { recursive: true });
  yield* fs.makeDirectory(path.join(dir, ".git", "refs"), { recursive: true });
  yield* fs.writeFileString(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const remoteBlock = originUrl === undefined ? "" : `[remote "origin"]\n\turl = ${originUrl}\n`;
  yield* fs.writeFileString(
    path.join(dir, ".git", "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${remoteBlock}`,
  );
});

const emptyRepoNode = (nameWithOwner: string) => ({
  nameWithOwner,
  isPrivate: false,
  pullRequests: {
    totalCount: 0,
    pageInfo: { hasNextPage: false },
    nodes: [],
  },
});

const onePrRepoNode = (nameWithOwner: string, number: number, title: string) => ({
  nameWithOwner,
  isPrivate: false,
  pullRequests: {
    totalCount: 1,
    pageInfo: { hasNextPage: false },
    nodes: [
      {
        url: `https://github.com/${nameWithOwner}/pull/${number}`,
        number,
        title,
        isDraft: false,
        mergeable: "MERGEABLE",
        reviewDecision: "REVIEW_REQUIRED",
        updatedAt: "2026-12-08T14:00:00Z",
        headRefOid: "d".repeat(40),
        author: { login: "teammate" },
        reviewRequests: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
        comments: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
        reviews: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: "SUCCESS",
                  contexts: { pageInfo: { hasNextPage: false }, nodes: [] },
                },
              },
            },
          ],
        },
      },
    ],
  },
});

it.effect(
  "caches local git remote lookups across steady-state ticks, skips with non-GitHub projects, and invalidates immediately when .git/config changes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const ghDir = path.join(root, "gh-repo");
      const noRemoteDir = path.join(root, "local-git");
      const plainDir = path.join(root, "plain-folder");
      yield* makeMinimalGitRepo(fs, path, ghDir, "https://github.com/acme/web.git");
      yield* makeMinimalGitRepo(fs, path, noRemoteDir);
      yield* fs.makeDirectory(plainDir, { recursive: true });

      const ghProj = ProjectId.make("project:gh");
      const noRemoteProj = ProjectId.make("project:no-remote");
      const plainProj = ProjectId.make("project:plain");
      const world = makeRoutineWorld();
      world.bot.botConfig = {
        enabled: true,
        muteChildren: false,
        projects: [
          { projectId: ghProj, environmentId: EnvironmentId.make("env:here") },
          { projectId: noRemoteProj, environmentId: EnvironmentId.make("env:here") },
          { projectId: plainProj, environmentId: EnvironmentId.make("env:here") },
        ],
      };

      const defaultGit = LocalGitRemote.defaultValue();
      const gitCalls: Array<string> = [];
      const countingGit = {
        getOriginUrl: (workspaceRoot: string) => {
          gitCalls.push(workspaceRoot);
          return defaultGit.getOriginUrl(workspaceRoot);
        },
      };

      let addedPr = false;
      let ghError: string | null = null;
      const ghQueries: Array<string> = [];
      const ghMock = {
        run: (args: ReadonlyArray<string>) => {
          const query = args.join(" ");
          ghQueries.push(query);
          if (ghError !== null) {
            return Effect.fail(new NukoGhError({ message: ghError }));
          }
          if (addedPr && query.includes("added")) {
            return Effect.succeed(
              JSON.stringify({
                data: {
                  r0: onePrRepoNode("acme/added", 7, "Add newly linked repo PR"),
                  r1: emptyRepoNode("acme/web"),
                },
              }),
            );
          }
          return Effect.succeed(
            JSON.stringify({
              data: {
                r0: emptyRepoNode("acme/web"),
              },
            }),
          );
        },
      };

      const projectLayer = Layer.mock(ProjectService.ProjectService)({
        getById: (id) => {
          const map = new Map<ProjectId, { id: ProjectId; title: string; workspaceRoot: string }>([
            [ghProj, { id: ghProj, title: "Web", workspaceRoot: ghDir }],
            [noRemoteProj, { id: noRemoteProj, title: "Local Git", workspaceRoot: noRemoteDir }],
            [plainProj, { id: plainProj, title: "Plain", workspaceRoot: plainDir }],
          ]);
          const found = map.get(id);
          return Effect.succeed(
            found === undefined ? Option.some({ id } as never) : Option.some(found as never),
          );
        },
      });

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
        const routines = yield* RoutineService.RoutineService;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureOpenWorkTable(sql);
        yield* ensureBotChatTables(sql);
        const hb = yield* routines.save({ botThreadId: botId, kind: "heartbeat" }, { kind: "bot" });

        const fire = (tick: number) =>
          launches.launch({
            commandId: commandFor(hb.task.id, `${tick}:scheduled`),
            projectId: scratch,
            title: "Heartbeat",
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`hb-cache:${tick}`),
              scheduledTaskId: hb.task.id,
              text: NUKO_HEARTBEAT_CHECKLIST,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          });

        yield* fire(1);
        assert.strictEqual(world.launched.length, 1);
        assert.deepStrictEqual([...gitCalls].sort(), [ghDir, noRemoteDir].sort());
        const t1 = world.launched[0]!.threadId!;
        const s1 = world.finishRun(t1, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({ threadId: t1, runId: s1.id, outcome: "completed" });

        gitCalls.length = 0;
        for (const tick of [2, 3]) {
          yield* SlowClock.adjust("1 hour");
          const skipped = yield* Effect.flip(fire(tick));
          assert.include(String(skipped.cause), HEARTBEAT_UNCHANGED_SKIP_REASON);
        }
        assert.strictEqual(world.launched.length, 1);
        assert.deepStrictEqual(gitCalls, []);

        ghError = "503 Service Unavailable";
        yield* SlowClock.adjust("1 hour");
        yield* fire(4);
        assert.strictEqual(world.launched.length, 2);
        const t4 = world.launched[1]!.threadId!;
        const s4 = world.finishRun(t4, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({ threadId: t4, runId: s4.id, outcome: "completed" });

        ghError = null;
        yield* SlowClock.adjust("1 hour");
        yield* fire(5);
        assert.strictEqual(world.launched.length, 3);
        assert.deepStrictEqual(gitCalls, []);
        const t5 = world.launched[2]!.threadId!;
        const s5 = world.finishRun(t5, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({ threadId: t5, runId: s5.id, outcome: "completed" });

        yield* SlowClock.adjust("1 hour");
        const skipAfterRecovery = yield* Effect.flip(fire(6));
        assert.include(String(skipAfterRecovery.cause), HEARTBEAT_UNCHANGED_SKIP_REASON);
        assert.deepStrictEqual(gitCalls, []);

        addedPr = true;
        yield* fs.writeFileString(
          path.join(noRemoteDir, ".git", "config"),
          '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/acme/added.git\n',
        );
        yield* SlowClock.adjust("1 hour");
        yield* fire(7);
        assert.strictEqual(world.launched.length, 4);
        assert.deepStrictEqual(gitCalls, [noRemoteDir]);
        assert.include(world.launched[3]!.initialMessage!.text, "acme/added#7");
        assert.include(ghQueries.at(-1) ?? "", "added");
      }).pipe(
        Effect.provide(
          Layer.fresh(routineLaunches).pipe(
            Layer.provideMerge(Layer.merge(world.layer, projectLayer)),
          ),
        ),
        Effect.provideService(LocalGitRemote, countingGit),
        Effect.provideService(NukoGh, ghMock),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "fails closed when a git lookup times out or a local workspace is missing, and skips cleanly for all-non-GitHub project Bots",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const nonGithubDir = path.join(root, "gitlab-repo");
      yield* makeMinimalGitRepo(fs, path, nonGithubDir, "https://gitlab.com/org/private.git");

      const projId = ProjectId.make("project:gitlab");
      const world = makeRoutineWorld();
      world.bot.botConfig = {
        enabled: true,
        muteChildren: false,
        projects: [{ projectId: projId, environmentId: EnvironmentId.make("env:here") }],
      };

      const defaultGit = LocalGitRemote.defaultValue();
      let simulateTimeout = false;
      const gitRunner = {
        getOriginUrl: (workspaceRoot: string) =>
          simulateTimeout
            ? Effect.succeed({ ok: false as const, code: null, killed: true, stderr: "" })
            : defaultGit.getOriginUrl(workspaceRoot),
      };

      let ghCalls = 0;
      const ghMock = {
        run: () => {
          ghCalls += 1;
          return Effect.fail(new NukoGhError({ message: "unexpected gh call" }));
        },
      };

      let workspacePath = nonGithubDir;
      const projectLayer = Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(
            id === projId
              ? Option.some({
                  id: projId,
                  title: "GitLab Repo",
                  workspaceRoot: workspacePath,
                } as never)
              : Option.some({ id } as never),
          ),
      });

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
        const routines = yield* RoutineService.RoutineService;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureOpenWorkTable(sql);
        yield* ensureBotChatTables(sql);
        const hb = yield* routines.save({ botThreadId: botId, kind: "heartbeat" }, { kind: "bot" });

        const fire = (tick: number) =>
          launches.launch({
            commandId: commandFor(hb.task.id, `${tick}:scheduled`),
            projectId: scratch,
            title: "Heartbeat",
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make(`hb-failclosed:${tick}`),
              scheduledTaskId: hb.task.id,
              text: NUKO_HEARTBEAT_CHECKLIST,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          });

        yield* fire(1);
        assert.strictEqual(world.launched.length, 1);
        assert.strictEqual(ghCalls, 0);
        const t1 = world.launched[0]!.threadId!;
        const s1 = world.finishRun(t1, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({ threadId: t1, runId: s1.id, outcome: "completed" });

        yield* SlowClock.adjust("1 hour");
        const skipNonGithub = yield* Effect.flip(fire(2));
        assert.include(String(skipNonGithub.cause), HEARTBEAT_UNCHANGED_SKIP_REASON);
        assert.strictEqual(ghCalls, 0);

        simulateTimeout = true;
        yield* fs.writeFileString(
          path.join(nonGithubDir, ".git", "config"),
          '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://gitlab.com/org/private-v2.git\n',
        );
        yield* SlowClock.adjust("1 hour");
        yield* fire(3);
        assert.strictEqual(world.launched.length, 2);
        const t3 = world.launched[1]!.threadId!;
        const s3 = world.finishRun(t3, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({ threadId: t3, runId: s3.id, outcome: "completed" });

        simulateTimeout = false;
        workspacePath = path.join(root, "does-not-exist");
        yield* SlowClock.adjust("1 hour");
        yield* fire(4);
        assert.strictEqual(world.launched.length, 3);
      }).pipe(
        Effect.provide(
          Layer.fresh(routineLaunches).pipe(
            Layer.provideMerge(Layer.merge(world.layer, projectLayer)),
          ),
        ),
        Effect.provideService(LocalGitRemote, gitRunner),
        Effect.provideService(NukoGh, ghMock),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "avoids launch-time heartbeatNeedsOwner on launching ticks while checking on skip-eligible ticks",
  () => {
    const world = makeRoutineWorld();
    world.bot.botConfig = { enabled: true, muteChildren: false };
    let launchListBotsCalls = 0;
    const countingProjection = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const base = yield* ProjectionStore.ProjectionStoreV2;
        return {
          ...base,
          listBots: () => {
            launchListBotsCalls += 1;
            return base.listBots();
          },
        };
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
      const routines = yield* RoutineService.RoutineService;
      const launches = yield* ThreadLaunchService.ThreadLaunchService;
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      yield* ensureBotChatTables(sql);
      const hb = yield* routines.save({ botThreadId: botId, kind: "heartbeat" }, { kind: "bot" });

      const fire = (suffix: string) =>
        launches.launch({
          commandId: commandFor(hb.task.id, suffix),
          projectId: scratch,
          title: "Heartbeat",
          modelSelection: model,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: MessageId.make(`hb-ownernews:${suffix}`),
            scheduledTaskId: hb.task.id,
            text: NUKO_HEARTBEAT_CHECKLIST,
            attachments: [],
          },
          createdBy: "agent",
          creationSource: "server",
        });

      launchListBotsCalls = 0;
      yield* fire("1:scheduled");
      assert.strictEqual(launchListBotsCalls, 0);
      const t1 = world.launched[0]!.threadId!;
      const s1 = world.finishRun(t1, "completed", "NOTHING TO REPORT");
      yield* routines.handleRunSettled({ threadId: t1, runId: s1.id, outcome: "completed" });

      launchListBotsCalls = 0;
      yield* SlowClock.adjust("1 hour");
      const skipped = yield* Effect.flip(fire("2:scheduled"));
      assert.include(String(skipped.cause), HEARTBEAT_UNCHANGED_SKIP_REASON);
      assert.strictEqual(launchListBotsCalls, 1);

      launchListBotsCalls = 0;
      yield* SlowClock.adjust("1 hour");
      yield* fire("3:manual");
      assert.strictEqual(launchListBotsCalls, 0);
      const t3 = world.launched[1]!.threadId!;
      const s3 = world.finishRun(t3, "completed", "NOTHING TO REPORT");
      yield* routines.handleRunSettled({ threadId: t3, runId: s3.id, outcome: "completed" });
    }).pipe(
      Effect.provide(
        Layer.fresh(routineLaunches).pipe(
          Layer.provideMerge(countingProjection.pipe(Layer.provideMerge(world.layer))),
        ),
      ),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  },
);

it.effect(
  "fails closed for ambiguous SSH aliases and unknown local environment, resolves symlinked repo subdirectories, and invalidates on global git config or config.worktree edits",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const aliasDir = path.join(root, "ssh-alias");
      const repoParent = path.join(root, "real-repo");
      const repoSubdir = path.join(repoParent, "packages", "app");
      const symlinkWorkspace = path.join(root, "symlink-app");
      const worktreeDir = path.join(root, "worktree-repo");
      const globalCfg = path.join(root, "global.gitconfig");
      yield* makeMinimalGitRepo(fs, path, aliasDir, "git@github-work:acme/web.git");
      yield* makeMinimalGitRepo(fs, path, repoParent, "https://github.com/acme/sub.git");
      yield* fs.makeDirectory(repoSubdir, { recursive: true });
      yield* fs.symlink(repoSubdir, symlinkWorkspace);
      yield* makeMinimalGitRepo(fs, path, worktreeDir, "https://gitlab.com/org/wt.git");
      yield* fs.writeFileString(
        path.join(worktreeDir, ".git", "config"),
        '[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tworktreeConfig = true\n[remote "origin"]\n\turl = https://gitlab.com/org/wt.git\n',
      );
      yield* fs.writeFileString(globalCfg, "");

      const env = yield* HostProcess.Environment;
      const prevGlobal = env.GIT_CONFIG_GLOBAL;
      const prevNoSystem = env.GIT_CONFIG_NOSYSTEM;
      env.GIT_CONFIG_GLOBAL = globalCfg;
      env.GIT_CONFIG_NOSYSTEM = "1";

      yield* Effect.gen(function* () {
        const aliasProj = ProjectId.make("project:alias");
        const aliasWorld = makeRoutineWorld();
        aliasWorld.bot.botConfig = {
          enabled: true,
          muteChildren: false,
          projects: [{ projectId: aliasProj, environmentId: EnvironmentId.make("env:here") }],
        };
        const aliasProjectLayer = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === aliasProj
                ? Option.some({ id: aliasProj, title: "Alias", workspaceRoot: aliasDir } as never)
                : Option.some({ id } as never),
            ),
        });
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
          const routines = yield* RoutineService.RoutineService;
          const launches = yield* ThreadLaunchService.ThreadLaunchService;
          const sql = yield* SqlClient.SqlClient;
          yield* ensureOpenWorkTable(sql);
          yield* ensureBotChatTables(sql);
          const hb = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "bot" },
          );
          const fire = (tick: number) =>
            launches.launch({
              commandId: commandFor(hb.task.id, `${tick}:scheduled`),
              projectId: scratch,
              title: "Heartbeat",
              modelSelection: model,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: {
                messageId: MessageId.make(`hb-alias:${tick}`),
                scheduledTaskId: hb.task.id,
                text: NUKO_HEARTBEAT_CHECKLIST,
                attachments: [],
              },
              createdBy: "agent",
              creationSource: "server",
            });
          yield* fire(1);
          const t1 = aliasWorld.launched[0]!.threadId!;
          const s1 = aliasWorld.finishRun(t1, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({ threadId: t1, runId: s1.id, outcome: "completed" });
          yield* SlowClock.adjust("1 hour");
          yield* fire(2);
          assert.strictEqual(aliasWorld.launched.length, 2);
        }).pipe(
          Effect.provide(
            Layer.fresh(routineLaunches).pipe(
              Layer.provideMerge(Layer.merge(aliasWorld.layer, aliasProjectLayer)),
            ),
          ),
          Effect.provideService(ServerActivation, Effect.never),
          Effect.provide(SqlitePersistence.layerMemory),
        );

        const symProj = ProjectId.make("project:symlink");
        const symWorld = makeRoutineWorld();
        symWorld.bot.botConfig = {
          enabled: true,
          muteChildren: false,
          projects: [{ projectId: symProj, environmentId: EnvironmentId.make("env:here") }],
        };
        const symProjectLayer = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === symProj
                ? Option.some({
                    id: symProj,
                    title: "Symlink App",
                    workspaceRoot: symlinkWorkspace,
                  } as never)
                : Option.some({ id } as never),
            ),
        });
        const symGhMock = {
          run: () =>
            Effect.succeed(
              JSON.stringify({
                data: { r0: onePrRepoNode("acme/sub", 19, "Symlink PR") },
              }),
            ),
        };
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
          const routines = yield* RoutineService.RoutineService;
          const launches = yield* ThreadLaunchService.ThreadLaunchService;
          const sql = yield* SqlClient.SqlClient;
          yield* ensureOpenWorkTable(sql);
          yield* ensureBotChatTables(sql);
          const hb = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "bot" },
          );
          yield* launches.launch({
            commandId: commandFor(hb.task.id, "1:scheduled"),
            projectId: scratch,
            title: "Heartbeat",
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            initialMessage: {
              messageId: MessageId.make("hb-sym:1"),
              scheduledTaskId: hb.task.id,
              text: NUKO_HEARTBEAT_CHECKLIST,
              attachments: [],
            },
            createdBy: "agent",
            creationSource: "server",
          });
          assert.include(symWorld.launched[0]!.initialMessage!.text, "acme/sub#19");
        }).pipe(
          Effect.provide(
            Layer.fresh(routineLaunches).pipe(
              Layer.provideMerge(Layer.merge(symWorld.layer, symProjectLayer)),
            ),
          ),
          Effect.provideService(NukoGh, symGhMock),
          Effect.provideService(ServerActivation, Effect.never),
          Effect.provide(SqlitePersistence.layerMemory),
        );

        const wtProj = ProjectId.make("project:wt");
        const wtWorld = makeRoutineWorld();
        wtWorld.bot.botConfig = {
          enabled: true,
          muteChildren: false,
          projects: [{ projectId: wtProj, environmentId: EnvironmentId.make("env:here") }],
        };
        const wtProjectLayer = Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === wtProj
                ? Option.some({
                    id: wtProj,
                    title: "Worktree",
                    workspaceRoot: worktreeDir,
                  } as never)
                : Option.some({ id } as never),
            ),
        });
        const wtGhMock = {
          run: () =>
            Effect.succeed(
              JSON.stringify({
                data: { r0: onePrRepoNode("acme/rewritten", 23, "Rewritten PR") },
              }),
            ),
        };
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-08T12:00:00.000Z"));
          const routines = yield* RoutineService.RoutineService;
          const launches = yield* ThreadLaunchService.ThreadLaunchService;
          const sql = yield* SqlClient.SqlClient;
          yield* ensureOpenWorkTable(sql);
          yield* ensureBotChatTables(sql);
          const hb = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "bot" },
          );
          const fire = (tick: number) =>
            launches.launch({
              commandId: commandFor(hb.task.id, `${tick}:scheduled`),
              projectId: scratch,
              title: "Heartbeat",
              modelSelection: model,
              runtimeMode: "full-access",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: {
                messageId: MessageId.make(`hb-wt:${tick}`),
                scheduledTaskId: hb.task.id,
                text: NUKO_HEARTBEAT_CHECKLIST,
                attachments: [],
              },
              createdBy: "agent",
              creationSource: "server",
            });
          yield* fire(1);
          const t1 = wtWorld.launched[0]!.threadId!;
          const s1 = wtWorld.finishRun(t1, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({ threadId: t1, runId: s1.id, outcome: "completed" });
          yield* SlowClock.adjust("1 hour");
          assert.include(
            String((yield* Effect.flip(fire(2))).cause),
            HEARTBEAT_UNCHANGED_SKIP_REASON,
          );

          yield* fs.writeFileString(
            globalCfg,
            '[url "https://github.com/acme/rewritten"]\n\tinsteadOf = https://gitlab.com/org/wt\n',
          );
          yield* SlowClock.adjust("1 hour");
          yield* fire(3);
          assert.include(wtWorld.launched[1]!.initialMessage!.text, "acme/rewritten#23");
          const t3 = wtWorld.launched[1]!.threadId!;
          const s3 = wtWorld.finishRun(t3, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({ threadId: t3, runId: s3.id, outcome: "completed" });

          yield* fs.writeFileString(globalCfg, "");
          yield* SlowClock.adjust("1 hour");
          yield* fire(4);
          assert.strictEqual(wtWorld.launched.length, 3);
          const t4 = wtWorld.launched[2]!.threadId!;
          const s4 = wtWorld.finishRun(t4, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({ threadId: t4, runId: s4.id, outcome: "completed" });

          yield* SlowClock.adjust("1 hour");
          assert.include(
            String((yield* Effect.flip(fire(5))).cause),
            HEARTBEAT_UNCHANGED_SKIP_REASON,
          );

          yield* fs.writeFileString(
            path.join(worktreeDir, ".git", "config.worktree"),
            '[url "https://github.com/acme/rewritten"]\n\tinsteadOf = https://gitlab.com/org/wt\n',
          );
          yield* SlowClock.adjust("1 hour");
          yield* fire(6);
          assert.strictEqual(wtWorld.launched.length, 4);
          assert.include(wtWorld.launched[3]!.initialMessage!.text, "acme/rewritten#23");
          const t6 = wtWorld.launched[3]!.threadId!;
          const s6 = wtWorld.finishRun(t6, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({ threadId: t6, runId: s6.id, outcome: "completed" });

          const includedCfg = path.join(root, "included.gitconfig");
          yield* fs.writeFileString(includedCfg, "");
          yield* fs.remove(path.join(worktreeDir, ".git", "config.worktree"));
          yield* fs.writeFileString(globalCfg, `[core] [include] path = ${includedCfg}\n`);
          yield* SlowClock.adjust("1 hour");
          yield* fire(7);
          assert.strictEqual(wtWorld.launched.length, 5);
          const t7 = wtWorld.launched[4]!.threadId!;
          const s7 = wtWorld.finishRun(t7, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({ threadId: t7, runId: s7.id, outcome: "completed" });

          yield* fs.writeFileString(
            includedCfg,
            '[url "https://github.com/acme/rewritten"]\n\tinsteadOf = https://gitlab.com/org/wt\n',
          );
          yield* SlowClock.adjust("1 hour");
          yield* fire(8);
          assert.strictEqual(wtWorld.launched.length, 6);
          assert.include(wtWorld.launched[5]!.initialMessage!.text, "acme/rewritten#23");
        }).pipe(
          Effect.provide(
            Layer.fresh(routineLaunches).pipe(
              Layer.provideMerge(Layer.merge(wtWorld.layer, wtProjectLayer)),
            ),
          ),
          Effect.provideService(NukoGh, wtGhMock),
          Effect.provideService(ServerActivation, Effect.never),
          Effect.provide(SqlitePersistence.layerMemory),
        );

        const remoteCollidingId = ProjectId.make("project:shared-id");
        const remoteWorld = makeRoutineWorld();
        remoteWorld.bot.botConfig = {
          enabled: true,
          muteChildren: false,
          projects: [
            { projectId: remoteCollidingId, environmentId: EnvironmentId.make("env:remote") },
          ],
        };
        const collidingProjects = {
          getById: (id: ProjectId) =>
            Effect.succeed(
              id === remoteCollidingId
                ? Option.some({
                    id: remoteCollidingId,
                    title: "Local Colliding",
                    workspaceRoot: worktreeDir,
                  } as never)
                : Option.some({ id } as never),
            ),
        } as unknown as ProjectService.ProjectService["Service"];
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const routines = yield* RoutineService.RoutineService;
          const hb = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "bot" },
          );
          const firstParts = yield* heartbeatLaunchParts({
            sql,
            projections,
            projects: collidingProjects,
            botThreadId: botId,
            botModel: model,
            taskId: hb.task.id,
            checklistPrompt: NUKO_HEARTBEAT_CHECKLIST,
            previousHash: null,
            isManual: false,
          }).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.fail(
                new ServerEnvironment.ServerEnvironmentIdPersistenceError({
                  operation: "read",
                  environmentIdPath: "/tmp/missing-env-id",
                }),
              ) as never,
              getDescriptor: Effect.die("unused"),
            }),
          );
          assert.isFalse("skipReason" in firstParts);
          if (!("skipReason" in firstParts)) {
            assert.isUndefined(firstParts.snapshot.projectPullRequests);
            assert.isFalse(firstParts.evidenceComplete);
          }
        }).pipe(
          Effect.provide(remoteWorld.layer),
          Effect.provideService(ServerActivation, Effect.never),
          Effect.provide(SqlitePersistence.layerMemory),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (prevGlobal === undefined) delete env.GIT_CONFIG_GLOBAL;
            else env.GIT_CONFIG_GLOBAL = prevGlobal;
            if (prevNoSystem === undefined) delete env.GIT_CONFIG_NOSYSTEM;
            else env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
