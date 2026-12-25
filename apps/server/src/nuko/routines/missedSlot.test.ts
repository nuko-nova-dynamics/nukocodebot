import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import type { ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { catchUpPromptPath } from "../catchUpRoutinePrompt.ts";
import { formatOwnerTime } from "../dayReview/time.ts";
import * as RoutineService from "./RoutineService.ts";
import { services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld, model, scratch } from "./RoutineTestkit.ts";

type World = ReturnType<typeof makeRoutineWorld>;

const serve = <A, E>(
  world: World,
  body: Effect.Effect<
    A,
    E,
    RoutineService.RoutineService | ScheduledTaskService.ScheduledTaskService | SqlClient.SqlClient
  >,
) =>
  Effect.scoped(
    body.pipe(
      Effect.provide(Layer.fresh(world.layer)),
      Effect.provideService(ServerActivation, Effect.void),
    ),
  );

const clockTimes = Effect.map(DateTime.now, (now) => {
  const today = DateTime.startOf(DateTime.setZone(now, DateTime.zoneMakeLocal()), "day");
  return (day: number, time: string) => {
    const [hours, minutes] = time.split(":").map(Number);
    return DateTime.toEpochMillis(
      DateTime.add(today, { days: day, hours: hours!, minutes: minutes! }),
    );
  };
});

const saved = (title: string, schedule: ScheduledTaskUpsertSchedule, prompt = `Do: ${title}.`) =>
  services.pipe(
    Effect.flatMap(({ routines }) =>
      routines.save({ botThreadId: botId, title, prompt, schedule }, { kind: "user" }),
    ),
  );

const daily = { type: "fixed_time", timeOfDay: "08:00" } as const;

const reply = Effect.fn(function* (world: World, text: string) {
  const { routines } = yield* services;
  const threadId = world.launched.at(-1)!.threadId!;
  const ended = world.finishRun(threadId, "completed", text);
  yield* routines.handleRunSettled({ threadId, runId: ended.id, outcome: "completed" });
});

const dueText = (ms: number) => formatOwnerTime(DateTime.formatIso(DateTime.makeUnsafe(ms)));

it.effect.each([
  { name: "10 minutes late or less, on time", back: [1, "08:05"], runs: 1, told: 0 },
  { name: "closer to the missed slot than to the next", back: [1, "08:30"], runs: 1, told: 0 },
  { name: "closer to the next slot", back: [1, "21:00"], runs: 0, told: 1 },
  { name: "after several missed days", back: [4, "08:30"], runs: 1, told: 0 },
] as const)(
  "a daily routine missed while the server was off runs once or tells its Bot: $name",
  ({ back: [day, time], runs, told }) => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const at = yield* clockTimes;
      yield* TestClock.setTime(at(1, "07:00"));
      yield* serve(world, saved("Standup notes", daily));
      yield* TestClock.setTime(at(day, time));
      yield* serve(
        world,
        Effect.gen(function* () {
          yield* SlowClock.adjust("6 hours");
          assert.lengthOf(world.launched, runs);
          assert.lengthOf(world.sent, told);
          if (runs === 1) yield* reply(world, "The notes are written.");
          assert.lengthOf(world.sent, 1);
          const text = world.sent[0]!.text;
          if (time === "08:05") assert.notInclude(text, "was due at");
          else assert.include(text, dueText(at(day, "08:00")));
          if (told === 1) assert.include(text, `runs next at ${dueText(at(day + 1, "08:00"))}`);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect.each([
  { back: "11:20", atOnce: 1 },
  { back: "11:50", atOnce: 0 },
])("an hourly routine that missed several slots does not make them up: back at $back", (row) => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const at = yield* clockTimes;
    yield* TestClock.setTime(at(1, "07:00"));
    yield* serve(world, saved("Queue check", { type: "interval", everyMs: 3_600_000 }));
    yield* TestClock.setTime(at(1, row.back));
    yield* serve(
      world,
      Effect.gen(function* () {
        yield* SlowClock.adjust("5 minutes");
        assert.lengthOf(world.launched, row.atOnce);
        if (row.atOnce === 1) yield* reply(world, "NOTHING TO REPORT");
        yield* TestClock.setTime(at(1, "12:01"));
        yield* SlowClock.adjust("1 minute");
        assert.lengthOf(world.launched, row.atOnce + 1);
        assert.lengthOf(world.sent, 0);
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect(
  "a missed nightly catch-up waits for the next night, unlike other nightly routines",
  () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const at = yield* clockTimes;
      const nightly = { type: "fixed_time", timeOfDay: "23:00" } as const;
      yield* TestClock.setTime(at(1, "22:00"));
      yield* serve(
        world,
        Effect.gen(function* () {
          yield* saved("Catch-up", nightly, `Follow ${catchUpPromptPath}, then report briefly.`);
          yield* saved("Backup check", nightly);
        }),
      );
      yield* TestClock.setTime(at(2, "09:00"));
      yield* serve(world, SlowClock.adjust("6 hours"));
      assert.deepStrictEqual(
        world.launched.map(({ title }) => title),
        ["Backup check"],
      );
      assert.lengthOf(world.sent, 1);
      assert.include(world.sent[0]!.text, '"Catch-up"');
      assert.include(world.sent[0]!.text, dueText(at(1, "23:00")));
      assert.include(world.sent[0]!.text, `runs next at ${dueText(at(2, "23:00"))}`);
      assert.notInclude(world.sent[0]!.text, "run it now");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect("a reminder that comes late says when it was due", () => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const at = yield* clockTimes;
    yield* TestClock.setTime(at(1, "09:00"));
    const runAt = DateTime.formatIso(DateTime.makeUnsafe(at(1, "15:00")));
    yield* serve(world, saved("Call the bank", { type: "once", runAt }));
    yield* TestClock.setTime(at(1, "18:00"));
    yield* serve(
      world,
      Effect.gen(function* () {
        yield* SlowClock.adjust("1 minute");
        assert.lengthOf(world.launched, 1);
        yield* reply(world, "Time to call the bank.");
        assert.include(world.sent[0]?.text, `was due at ${dueText(at(1, "15:00"))}`);
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect.each([
  { name: "one-time", why: "The database is busy.", schedule: null },
  { name: "daily", why: "The database is busy.", schedule: daily },
  { name: "one-time", why: "The routine's Bot could not be read.", schedule: null },
])("a $name routine that cannot start tells its Bot the first time: $why", ({ schedule, why }) => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const at = yield* clockTimes;
    yield* TestClock.setTime(at(1, "07:00"));
    yield* serve(
      world,
      Effect.gen(function* () {
        const runAt = DateTime.formatIso(DateTime.makeUnsafe(at(1, "08:00")));
        yield* saved("Call the bank", schedule ?? { type: "once", runAt });
        yield* SlowClock.adjust("59 minutes");
        if (why.includes("read")) world.failNextBotProjectionRead();
        else world.failLaunches(why);
        yield* SlowClock.adjust("2 minutes");
        world.failLaunches(null);
        yield* SlowClock.adjust("22 hours");
        assert.lengthOf(world.launched, 0);
        assert.lengthOf(world.sent, 1);
        assert.include(world.sent[0]!.text, "Call the bank");
        assert.include(world.sent[0]!.text, why);
        if (schedule === null) assert.include(world.sent[0]!.text, dueText(at(1, "08:00")));
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

const failRunWrites = Effect.fn(function* (when: "every update" | "marked running") {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TRIGGER busy BEFORE UPDATE ON nuko_routine_runs
    WHEN ${when === "marked running" ? "NEW.state = 'running'" : "1"}
    BEGIN SELECT RAISE(ABORT, 'database is locked'); END`);
  return sql`DROP TRIGGER busy`;
});

it.effect("a reminder whose failed start could not be saved is told once it can be", () => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const at = yield* clockTimes;
    yield* TestClock.setTime(at(1, "07:00"));
    yield* serve(
      world,
      Effect.gen(function* () {
        const runAt = DateTime.formatIso(DateTime.makeUnsafe(at(1, "08:00")));
        yield* saved("Call the bank", { type: "once", runAt });
        yield* SlowClock.adjust("59 minutes");
        world.failLaunches("The database is busy.");
        const writesWork = yield* failRunWrites("every update");
        yield* SlowClock.adjust("10 minutes");
        assert.lengthOf(world.sent, 0);
        yield* writesWork;
        yield* SlowClock.adjust("1 minute");
        assert.lengthOf(world.launched, 0);
        assert.lengthOf(world.sent, 1);
        assert.include(world.sent[0]!.text, dueText(at(1, "08:00")));
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect("a reminder whose failed start was being saved when the server stopped runs once", () => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const at = yield* clockTimes;
    yield* TestClock.setTime(at(1, "07:00"));
    const writesWork = yield* serve(
      world,
      Effect.gen(function* () {
        const runAt = DateTime.formatIso(DateTime.makeUnsafe(at(1, "08:00")));
        yield* saved("Call the bank", { type: "once", runAt });
        yield* SlowClock.adjust("59 minutes");
        world.failNextBotProjectionRead();
        const drop = yield* failRunWrites("every update");
        yield* SlowClock.adjust("2 minutes");
        return drop;
      }),
    );
    yield* writesWork;
    assert.lengthOf(world.launched, 0);
    yield* TestClock.setTime(at(1, "08:03"));
    yield* serve(world, SlowClock.adjust("1 hour"));
    assert.lengthOf(world.launched, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect(
  "a worker whose start could not be marked keeps the next slot from starting another",
  () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const at = yield* clockTimes;
      yield* TestClock.setTime(at(1, "07:00"));
      yield* serve(
        world,
        Effect.gen(function* () {
          yield* saved("Queue check", { type: "interval", everyMs: 3_600_000 });
          const writesWork = yield* failRunWrites("marked running");
          yield* SlowClock.adjust("61 minutes");
          yield* writesWork;
          yield* SlowClock.adjust("1 hour");
          assert.lengthOf(world.launched, 1);
          yield* reply(world, "The queue is stuck.");
          assert.lengthOf(world.sent, 1);
          yield* SlowClock.adjust("1 hour");
          assert.lengthOf(world.launched, 2);
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect("a late run is told when startup recovery looks while it is still launching", () => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const at = yield* clockTimes;
    yield* TestClock.setTime(at(1, "07:00"));
    yield* serve(world, saved("Standup notes", daily));
    yield* TestClock.setTime(at(1, "08:30"));
    const release = world.holdLaunches();
    yield* serve(
      world,
      Effect.gen(function* () {
        const { routines } = yield* services;
        yield* SlowClock.adjust("1 second");
        yield* routines.reconcile();
        const launched = new Promise<void>((resolve) => world.onLaunch.push(resolve));
        release();
        yield* Effect.promise(() => launched);
        yield* SlowClock.adjust("1 minute");
        assert.lengthOf(world.launched, 1);
        yield* reply(world, "The notes are written.");
        assert.lengthOf(world.sent, 1);
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect.each([
  { name: "daily", schedule: daily, back: "08:03" },
  { name: "daily", schedule: daily, back: "08:30" },
  { name: "one-time", schedule: null, back: "08:03" },
  { name: "one-time", schedule: null, back: "08:30" },
])(
  "a $name run cut by a crash before its worker existed runs once: back at $back",
  ({ schedule, back }) => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      const at = yield* clockTimes;
      yield* TestClock.setTime(at(1, "07:59"));
      const runAt = DateTime.formatIso(DateTime.makeUnsafe(at(1, "08:00")));
      const release = world.holdLaunches();
      yield* serve(
        world,
        saved("Standup notes", schedule ?? { type: "once", runAt }).pipe(
          Effect.andThen(SlowClock.adjust("2 minutes")),
        ),
      );
      release();
      assert.lengthOf(world.launched, 0);
      yield* TestClock.setTime(at(1, back));
      yield* serve(
        world,
        Effect.gen(function* () {
          yield* SlowClock.adjust("1 hour");
          assert.lengthOf(world.launched, 1);
          yield* reply(world, "The notes are written.");
          assert.lengthOf(world.sent, 1);
          if (back === "08:30") {
            assert.include(world.sent[0]?.text, `was due at ${dueText(at(1, "08:00"))}`);
          }
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect("a daily scheduled task that is not a routine still skips a missed run", () => {
  const world = makeRoutineWorld();
  return Effect.gen(function* () {
    const at = yield* clockTimes;
    yield* TestClock.setTime(at(1, "07:00"));
    yield* serve(
      world,
      services.pipe(
        Effect.flatMap(({ scheduled }) =>
          scheduled.upsert({
            title: "Plain task",
            prompt: "Check the build.",
            projectId: scratch,
            enabled: true,
            schedule: daily,
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: { type: "root" },
            createdBy: "user",
            creationSource: "web",
          }),
        ),
      ),
    );
    yield* TestClock.setTime(at(1, "08:30"));
    yield* serve(world, SlowClock.adjust("6 hours"));
    assert.lengthOf(world.launched, 0);
    assert.lengthOf(world.sent, 0);
    yield* TestClock.setTime(at(2, "08:01"));
    yield* serve(world, SlowClock.adjust("1 minute"));
    assert.lengthOf(world.launched, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});
