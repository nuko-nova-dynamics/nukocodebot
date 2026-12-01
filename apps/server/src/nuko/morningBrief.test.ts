import { assert, it } from "@effect/vitest";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../serverActivation.ts";
import { ensureOpenWorkTable } from "./openWork/openWorkStore.ts";
import { ensureMorningBriefTable, morningBriefRunText, withNewBuild } from "./morningBrief.ts";
import * as RoutineService from "./routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "./routines/RoutineTestkit.ts";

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

const chief = { enabled: true, muteChildren: false, chief: true } as const;

const briefRoutine = RoutineService.RoutineService.pipe(
  Effect.flatMap((routines) => routines.list()),
  Effect.map(({ routines }) => routines.find((routine) => routine.task.title === "Morning brief")),
);

/** Runs the brief now, ends its run with `reply`, and returns its first message. */
const runBrief = (
  world: ReturnType<typeof makeRoutineWorld>,
  reply: string,
  outcome: "completed" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    const { routines, scheduled } = yield* services;
    yield* scheduled.runNow({ id: (yield* briefRoutine)!.task.id });
    const launch = world.launched.at(-1)!;
    const threadId = launch.threadId!;
    world.finishRun(threadId, outcome, reply);
    yield* routines.handleRunSettled({
      threadId,
      runId: world.runs.get(threadId)![0]!.id,
      outcome,
    });
    return launch.initialMessage!.text;
  });

it.effect("gives the chief one morning brief at 8:00, and never remakes one Julio deleted", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      yield* routines.reconcile();
      assert.isUndefined(yield* briefRoutine, "no chief yet");

      world.bot.botConfig = chief;
      yield* routines.reconcile();
      yield* routines.reconcile();
      // The chief's heartbeat is made at the same time; only the brief counts here.
      const listed = (yield* routines.list()).routines.filter(
        (routine) => routine.kind !== "heartbeat",
      );
      assert.lengthOf(listed, 1);
      const brief = listed[0]!;
      assert.strictEqual(brief.botThreadId, botId);
      assert.isTrue(brief.task.enabled);
      assert.strictEqual(brief.task.schedule.type, "fixed_time");
      assert.strictEqual(
        brief.task.schedule.type === "fixed_time" ? brief.task.schedule.timeOfDay : null,
        "08:00",
      );

      yield* scheduled.delete({ id: brief.task.id });
      yield* routines.reconcile();
      assert.isUndefined(yield* briefRoutine);
    }),
  );
});

it.effect("gives the run what waits on Julio, open work and each routine's last result", () => {
  const world = makeRoutineWorld();
  const at = "2026-11-30T20:00:00.000Z";
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      yield* sql`
        INSERT INTO nuko_open_work
          (id, bot_thread_id, thread_id, title, state, outcome, started_at, changed_at, last_activity_at)
        VALUES
          (${"w0"}, ${botId}, ${"thread:w0"}, ${"Rotate logs"}, ${"reported"}, ${"completed"}, ${at}, ${"1969-12-31T06:00:00.000Z"}, ${at})
      `;
      world.bot.botConfig = {
        ...chief,
        openWork: [
          {
            id: "w1",
            title: "Fix login",
            threadId: ThreadId.make("thread:w1"),
            state: "running",
            startedAt: at,
            changedAt: at,
          },
          {
            id: "w2",
            title: "Ship docs",
            threadId: ThreadId.make("thread:w2"),
            state: "ended",
            outcome: "failed",
            unreported: true,
            startedAt: at,
            changedAt: at,
          },
          {
            id: "w3",
            title: "Pick a domain",
            threadId: ThreadId.make("thread:w3"),
            state: "needsInput",
            startedAt: at,
            changedAt: at,
          },
        ],
        approvalQuestions: [
          {
            threadId: ThreadId.make("thread:w1"),
            requestId: RuntimeRequestId.make("request:1"),
            question: "Let the worker push to main?",
            askedAt: at,
          },
        ],
      };
      yield* routines.reconcile();
      const prs = yield* routines.save(
        { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
        { kind: "user" },
      );
      yield* scheduled.runNow({ id: prs.task.id });
      const prRun = world.launched.at(-1)!.threadId!;
      world.finishRun(prRun, "completed", "Two PRs wait for review.");
      yield* routines.handleRunSettled({
        threadId: prRun,
        runId: world.runs.get(prRun)![0]!.id,
        outcome: "completed",
      });

      const text = yield* runBrief(world, "Needs you: Ship docs failed.");
      assert.include(text, "Write Julio's morning brief.");
      assert.include(text, "Previous brief: none, this is the first.");
      const waits = text.indexOf("Waits on Julio:");
      const work = text.indexOf("Open work:");
      const shipDocs = text.indexOf('- Scout: "Ship docs", ended (failed)');
      assert.isTrue(waits < shipDocs && shipDocs < work, "unreported work waits on Julio");
      const question = text.indexOf('- Scout: "Pick a domain", waiting for an answer');
      assert.isTrue(waits < question && question < work, "a worker's question waits on Julio");
      assert.include(
        text,
        'asks about a worker\'s approval since 2026-11-30T20:00:00.000Z: "Let the worker push to main?"',
      );
      assert.isTrue(text.indexOf('- Scout: "Fix login", running since') > work);
      assert.include(text, '- Scout: "PR queue", last result at');
      assert.include(text, '"Two PRs wait for review."');
      assert.notInclude(text, '"Morning brief", ', "the brief leaves out its own results");
      assert.include(text, "Last night: this server keeps no catch-up or update results.");
      assert.include(text, '- Scout: "Rotate logs", ended (completed) and reported to Julio at');

      // A failed brief never reached Julio, so the next one counts from the last one that did.
      const sent = /Now: (\S+)\./.exec(text)![1]!;
      yield* TestClock.adjust("1 day");
      yield* runBrief(world, "", "failed");
      yield* TestClock.adjust("1 day");
      // Nor did one whose wake never reached the chief.
      world.setDeliverWakes(false);
      yield* runBrief(world, "Needs you: nothing new.");
      world.setDeliverWakes(true);
      yield* TestClock.adjust("1 day");
      assert.include(yield* runBrief(world, "Nothing new."), `Previous brief: ${sent}.`);
    }),
  );
});

it.effect("wakes the chief to send the brief with send_to_user, one line on a quiet day", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      world.bot.botConfig = chief;
      yield* (yield* services).routines.reconcile();

      yield* runBrief(world, "Needs you: Scout's deploy failed at 3 AM.");
      const wake = world.sent.at(-1)!;
      assert.include(wake.text, "Send it to Julio with send_to_user, as written, in one message.");
      assert.include(wake.text, "Needs you: Scout's deploy failed at 3 AM.");

      yield* TestClock.adjust("1 day");
      yield* runBrief(world, "All quiet.\nNothing changed.\nNOTHING TO REPORT");
      assert.isTrue(
        world.sent
          .at(-1)!
          .text.endsWith("\n\nNothing new since the last brief, and nothing waits on you."),
        "a quiet day sends one line",
      );
    }),
  );
});

it("says how last night ended and lists guest messages as waiting on Julio", () => {
  const night = {
    id: "00000000-0000-0000-0000-000000000000",
    night: "2026-11-30",
    at: "2026-12-01T09:12:00.000Z",
    logPath: "/tmp/log",
    commit: null,
    upstream: { main: null },
  };
  const text = morningBriefRunText({
    now: "2026-12-01T13:00:00.000Z",
    since: "2026-11-30T13:00:00.000Z",
    bots: [
      {
        name: "Scout",
        waiting: null,
        guestMessages: 2,
        approvalQuestions: [],
        openWork: [],
        reported: [],
      },
    ],
    routines: [],
    lastNight: {
      catchUp: { ...night, status: "failed", step: "verify", reason: "Bot tests failed." },
      update: null,
      newBuild: false,
    },
  });
  assert.include(
    text,
    '- Catch-up for the night of 2026-11-30: failed at "verify": Bot tests failed. (at 2026-12-01T09:12:00.000Z).',
  );
  assert.include(text, "- Update: no result recorded.");
  assert.include(
    text,
    "Waits on Julio:\n- Scout: 2 guest message(s) wait to be sent or dismissed.\n\nOpen work:\n- None.",
  );
});

it.effect("calls an update news only when it installed a build the last brief had not seen", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureMorningBriefTable(sql);
    yield* sql`INSERT INTO nuko_morning_brief (id, task_id, created_at) VALUES (1, 't', 'now')`;
    const update = (status: "ok" | "failed", commit: string) => ({
      catchUp: null,
      update: {
        id: "00000000-0000-0000-0000-000000000000",
        night: "2026-11-30",
        at: "2026-12-01T10:00:00.000Z",
        status,
        step: null,
        reason: null,
        logPath: "/tmp/log",
        commit,
        upstream: { main: null },
      },
    });
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const newBuild = (night: ReturnType<typeof update>) =>
      withNewBuild(sql, night).pipe(Effect.map((result) => result?.newBuild));
    assert.isFalse(yield* newBuild(update("ok", a)), "the first brief has nothing to compare");
    assert.isFalse(yield* newBuild(update("ok", a)), "main was already installed");
    assert.isFalse(yield* newBuild(update("failed", b)));
    assert.isTrue(yield* newBuild(update("ok", b)));
    const text = morningBriefRunText({
      now: "2026-12-01T13:00:00.000Z",
      since: null,
      bots: [],
      routines: [],
      lastNight: { ...update("ok", b), newBuild: true },
    });
    assert.include(
      text,
      "- Update for the night of 2026-11-30: ok, installed a new build (bbbbbbbbbbbb)",
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
