/** Flow 7: events, slots and repeats a routine loses or doubles. Each test fails on a real bug. */
import { assert, it } from "@effect/vitest";
import { MessageId, RunId, type ScheduledTaskId, type ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as RoutineService from "./RoutineService.ts";
import { routineOf, run, services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

type World = ReturnType<typeof makeRoutineWorld>;

const settle = (
  threadId: ThreadId,
  runId: RunId,
  outcome: "completed" | "failed" | "interrupted" = "completed",
) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.handleRunSettled({ threadId, runId, outcome })),
  );

/** Posts one outside event to the routine's real webhook. */
const post = (id: ScheduledTaskId, body: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
    const [row] = yield* sql<{ webhook_token: string }>`
      SELECT webhook_token FROM scheduled_tasks WHERE task_id = ${id}`;
    const result = yield* scheduled.triggerWebhook({
      hookId: id,
      token: row!.webhook_token,
      method: "POST",
      query: "",
      headers: { "content-type": "application/json" },
      body: new TextEncoder().encode(body),
      bodyText: body,
    } as never);
    yield* TestClock.adjust("1 minute");
    return result._tag;
  });

const endLast = (world: World, reply: string, outcome: "completed" | "failed" = "completed") => {
  const threadId = world.launched.at(-1)!.threadId!;
  const ended = world.finishRun(threadId, outcome, reply);
  return settle(threadId, ended.id, outcome);
};

// B6. The control's second event comes after the hour.
it.effect.each(["after the hour", "ten minutes later", "while the first still works"] as const)(
  "B6 a second event the webhook accepted reaches a run or the Bot: %s",
  (when) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        const hook = yield* routines.save(
          {
            botThreadId: botId,
            title: "Orders",
            prompt: "Handle this order: {{body}}",
            schedule: { type: "webhook" },
          },
          { kind: "bot" },
        );
        assert.strictEqual(yield* post(hook.task.id, '{"order":"A-1"}'), "accepted");
        if (when !== "while the first still works") yield* endLast(world, "NOTHING TO REPORT");
        yield* TestClock.adjust(when === "after the hour" ? "61 minutes" : "10 minutes");
        assert.strictEqual(yield* post(hook.task.id, '{"order":"B-2"}'), "accepted");
        if (when === "while the first still works") yield* endLast(world, "NOTHING TO REPORT");
        yield* TestClock.adjust("20 hours");
        const reached =
          world.launched.filter((l) => l.initialMessage!.text.includes("B-2")).length +
          world.sent.filter((s) => s.text.includes("B-2")).length;
        assert.strictEqual(
          reached,
          1,
          `skip shown: ${(yield* routineOf(hook.task.id)).lastSkip?.reason}`,
        );
      }),
      Effect.void,
    );
  },
);

// B7. Two different events, the same words. The control's words differ.
it.effect.each([
  { name: "different answers", replies: ["A deploy failed: api.", "A deploy failed: web."], outcome: "completed" },
  { name: "the same answer", replies: ["A deploy failed.", "A deploy failed."], outcome: "completed" },
  { name: "the same provider error", replies: ["Sign-in required.", "Sign-in required."], outcome: "failed" },
] as const)("B7 two outside events tell the Bot twice: $name", ({ replies, outcome }) => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      const hook = yield* routines.save(
        {
          botThreadId: botId,
          title: "Deploys",
          prompt: "Look at this deploy: {{body}}",
          schedule: { type: "webhook" },
        },
        { kind: "user" },
      );
      for (const [index, reply] of replies.entries()) {
        yield* post(hook.task.id, `{"deploy":${index}}`);
        yield* endLast(world, reply, outcome);
        yield* TestClock.adjust("2 hours");
      }
      assert.lengthOf(world.launched, 2);
      assert.lengthOf(world.sent, 2, "times the Bot was told");
    }),
    Effect.void,
  );
});

// B8. The server is off at 08:00. The control is back within the 10 minutes allowed.
it.effect.each(["08:05", "08:30"] as const)(
  "B8 a daily routine whose time passed while the server was off runs or is told: back at %s",
  (back) => {
    const world = makeRoutineWorld();
    const serve = <A, E>(
      body: Effect.Effect<
        A,
        E,
        RoutineService.RoutineService | ScheduledTaskService.ScheduledTaskService
      >,
    ) =>
      Effect.scoped(
        body.pipe(Effect.provide(Layer.fresh(world.layer)), Effect.provideService(ServerActivation, Effect.void)),
      );
    return Effect.gen(function* () {
      const midnight = DateTime.toEpochMillis(
        DateTime.startOf(DateTime.setZone(yield* DateTime.now, DateTime.zoneMakeLocal()), "day"),
      );
      const at = (hhmm: string) => {
        const [h, m] = hhmm.split(":").map(Number);
        return midnight + 86_400_000 + (h! * 60 + m!) * 60_000;
      };
      yield* TestClock.setTime(at("07:00"));
      const id = yield* serve(
        Effect.gen(function* () {
          const { routines } = yield* services;
          return (yield* routines.save(
            {
              botThreadId: botId,
              title: "Standup notes",
              prompt: "Write today's standup notes.",
              schedule: { type: "fixed_time", timeOfDay: "08:00" },
            },
            { kind: "user" },
          )).task.id;
        }),
      );
      yield* TestClock.setTime(at(back));
      const shown = yield* serve(
        Effect.gen(function* () {
          yield* TestClock.adjust("8 hours");
          const routine = yield* routineOf(id);
          return { runs: routine.recentRuns?.length, error: routine.task.lastRunError };
        }),
      );
      assert.strictEqual(
        world.launched.length + world.sent.length,
        1,
        `only trace: ${JSON.stringify(shown)}`,
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

// B9. The write that records the result fails once, as when the database is busy.
it.effect.each(["the write works", "the write fails once"] as const)(
  "B9 the Bot hears a run's end once, a later restart included: %s",
  (write) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Certificates", prompt: "Check the certificates." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        const worker = world.launched[0]!.threadId!;
        const ended = world.finishRun(worker, "completed", "One certificate expires tomorrow.");
        if (write === "the write fails once")
          yield* sql`CREATE TRIGGER busy BEFORE UPDATE ON nuko_routine_runs
            BEGIN SELECT RAISE(ABORT, 'database is locked'); END`;
        const handled = yield* settle(worker, ended.id);
        yield* sql`DROP TRIGGER IF EXISTS busy`;
        // Not handled: routineWakes.ts hands the end to the Bot service, which wakes the Bot itself.
        const fromBotService = handled ? 0 : 1;
        yield* routines.reconcile();
        assert.deepStrictEqual(
          { fromBotService, fromRoutine: world.sent.length },
          { fromBotService: 0, fromRoutine: 1 },
        );
      }),
    );
  },
);

// B10. A restart cuts the Bot's turn on the wake, and Nuko continues that turn.
it.effect.each(["completes", "is cut by a restart and still runs"] as const)(
  "B10 a result reads as reported only once the Bot's turn on it ends: the turn %s",
  (how) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const routine = yield* routines.save(
          { botThreadId: botId, title: "Invoices", prompt: "Check the invoices." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: routine.task.id });
        yield* endLast(world, "NEEDS ALEX NOW\nInvoice 7 is overdue.");
        const wake = world.messages.get(botId)!.at(-1)!;
        const turn = {
          id: RunId.make("run:bot:1"),
          ordinal: 1,
          userMessageId: MessageId.make(wake.id),
          startedAt: DateTime.makeUnsafe(1),
          status: how === "completes" ? ("completed" as const) : ("interrupted" as const),
        };
        world.runs.set(botId, [turn]);
        if (how !== "completes") {
          world.holdRestart(turn.id);
          const resumed = world.startReportRun(botId, { kind: "system" });
          resumed.restartContinuationOfRunId = turn.id;
        }
        yield* settle(botId, turn.id, turn.status);
        const [last] = (yield* routineOf(routine.task.id)).recentRuns!;
        assert.strictEqual(last!.handled, how === "completes");
      }),
    );
  },
);
