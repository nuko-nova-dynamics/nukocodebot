import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, describe, it } from "@effect/vitest";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ROUTINE_AWAY_THRESHOLD_MS } from "@t3tools/contracts/nuko/routines";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { NukoRestartPause } from "../restartPause.ts";
import * as RoutineService from "./RoutineService.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

const countingSqlLayer = (queries: Array<string>) =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const inner = yield* SqlClient.SqlClient;
      return new Proxy(inner, {
        apply(target, thisArg, argArray) {
          const [strings] = argArray as [TemplateStringsArray | string];
          if (Array.isArray(strings)) {
            queries.push(strings.join("?").replace(/\s+/gu, " ").trim());
          }
          return Reflect.apply(target, thisArg, argArray);
        },
        get(target, prop, receiver) {
          if (prop === "unsafe") {
            return (sqlText: string, params?: ReadonlyArray<unknown>) => {
              queries.push(sqlText.replace(/\s+/gu, " ").trim());
              return target.unsafe(sqlText, params);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }),
  ).pipe(Layer.provide(SqlitePersistence.layerMemory));

const loopQueryCounts = (queries: ReadonlyArray<string>) => ({
  keptEvents: queries.filter((q) => q.includes("nuko_routine_kept_events")).length,
  keptEventWrites: queries.filter(
    (q) =>
      q.includes("nuko_routine_kept_events") &&
      (q.startsWith("UPDATE ") || q.startsWith("DELETE ") || q.startsWith("INSERT ")),
  ).length,
  unsentWakes: queries.filter(
    (q) => q.includes("nuko_routine_runs") && q.includes("wake_state = 'pending'"),
  ).length,
  awayState: queries.filter((q) => q.includes("nuko_away_state")).length,
  routineOwners: queries.filter((q) => q.includes("FROM nuko_routines")).length,
});

const routineOf = (id: ScheduledTaskId) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.list()),
    Effect.map(({ routines }) => routines.find((routine) => routine.task.id === id)!),
  );

const onServer = <A, E>(
  world: ReturnType<typeof makeRoutineWorld>,
  body: Effect.Effect<
    A,
    E,
    RoutineService.RoutineService | ScheduledTaskService.ScheduledTaskService | SqlClient.SqlClient
  >,
) => body.pipe(Effect.provide(world.layer), Effect.provideService(ServerActivation, Effect.void));

describe("RoutineService event-driven loops", () => {
  it.effect("runs only cheap read-only safety-net checks during an idle hour", () => {
    const world = makeRoutineWorld();
    const queries: Array<string> = [];
    return onServer(
      world,
      Effect.gen(function* () {
        yield* world.domainEventsStarted;
        yield* SlowClock.adjust("2 minutes");
        queries.length = 0;

        yield* SlowClock.adjust("1 hour");
        assert.deepStrictEqual(loopQueryCounts(queries), {
          keptEvents: 20,
          keptEventWrites: 0,
          unsentWakes: 20,
          awayState: 0,
          routineOwners: 2,
        });

        const routines = yield* RoutineService.RoutineService;
        yield* routines.save(
          {
            botThreadId: botId,
            title: "Webhook watcher",
            prompt: "Handle: {{body.text}}",
            schedule: { type: "webhook" },
          },
          { kind: "user" },
        );
        yield* routines.save(
          {
            botThreadId: botId,
            title: "Daily digest",
            prompt: "Summarize updates.",
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
          },
          { kind: "user" },
        );
        yield* SlowClock.adjust("1 minute");
        queries.length = 0;

        yield* SlowClock.adjust("1 hour");
        assert.deepStrictEqual(loopQueryCounts(queries), {
          keptEvents: 20,
          keptEventWrites: 0,
          unsentWakes: 20,
          awayState: 2,
          routineOwners: 2,
        });
      }),
    ).pipe(Effect.provide(countingSqlLayer(queries)));
  });

  it.effect(
    "fires waiting webhook events at exact rate-limit and failure-backoff deadlines with zero idle polling",
    () => {
      const world = makeRoutineWorld();
      const queries: Array<string> = [];
      return onServer(
        world,
        Effect.gen(function* () {
          yield* world.domainEventsStarted;
          const routines = yield* RoutineService.RoutineService;
          const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
          const { task } = yield* routines.save(
            {
              botThreadId: botId,
              title: "Inbox",
              prompt: "Handle: {{body.text}}",
              schedule: { type: "webhook" },
              webhookEveryMs: 3_600_000,
            },
            { kind: "user" },
          );
          const receive = (text: string) => {
            const bodyText = JSON.stringify({ text });
            return scheduled
              .triggerWebhook({
                hookId: task.id,
                token: task.webhook?.path.split("/").at(-1) ?? "",
                method: "POST",
                path: `/api/hooks/${task.id}`,
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(bodyText),
                bodyText,
              })
              .pipe(Effect.andThen(SlowClock.adjust("1 second")));
          };

          const sql = yield* SqlClient.SqlClient;
          yield* receive("first");
          assert.lengthOf(world.launched, 1);
          const [firstRunRow] = yield* sql<{ readonly started_at: string }>`
            SELECT started_at FROM nuko_routine_runs WHERE task_id = ${task.id}
            ORDER BY started_at DESC LIMIT 1
          `;
          const rateDeadlineMs = Date.parse(firstRunRow!.started_at) + 3_600_000;
          const firstWorker = world.launched[0]!.threadId!;
          const firstRun = world.finishRun(firstWorker, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: firstWorker,
            runId: firstRun.id,
            outcome: "completed",
          });

          yield* SlowClock.adjust("10 minutes");
          yield* receive("second");
          yield* SlowClock.adjust("1 minute");
          assert.lengthOf(world.launched, 1);

          queries.length = 0;
          const beforeRateMs = rateDeadlineMs - DateTime.toEpochMillis(yield* DateTime.now) - 1_000;
          yield* SlowClock.adjust(Duration.millis(beforeRateMs));
          assert.lengthOf(world.launched, 1);
          assert.strictEqual(loopQueryCounts(queries).keptEventWrites, 0);

          yield* SlowClock.adjust("1 second");
          assert.lengthOf(world.launched, 2);
          assert.include(world.launched[1]!.initialMessage!.text, "second");

          const secondWorker = world.launched[1]!.threadId!;
          const secondRun = world.finishRun(secondWorker, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: secondWorker,
            runId: secondRun.id,
            outcome: "completed",
          });
          yield* SlowClock.adjust("1 minute");
          queries.length = 0;
          yield* SlowClock.adjust("1 hour");
          assert.strictEqual(loopQueryCounts(queries).keptEventWrites, 0);
          assert.strictEqual(loopQueryCounts(queries).keptEvents, 20);

          const { task: retryTask } = yield* routines.save(
            {
              botThreadId: botId,
              title: "Retry inbox",
              prompt: "Handle: {{body.text}}",
              schedule: { type: "webhook" },
            },
            { kind: "user" },
          );
          const receiveRetry = (text: string) => {
            const bodyText = JSON.stringify({ text });
            return scheduled
              .triggerWebhook({
                hookId: retryTask.id,
                token: retryTask.webhook?.path.split("/").at(-1) ?? "",
                method: "POST",
                path: `/api/hooks/${retryTask.id}`,
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(bodyText),
                bodyText,
              })
              .pipe(Effect.andThen(SlowClock.adjust("1 second")));
          };

          world.failLaunches(new Error("Transient disk full."));
          yield* receiveRetry("third");
          yield* SlowClock.adjust("1 minute");
          assert.lengthOf(world.launched, 2);
          const [failedRow] = yield* sql<{ readonly started_at: string }>`
            SELECT started_at FROM nuko_routine_runs
            WHERE task_id = ${retryTask.id} AND state = 'abandoned' AND failure_sig IS NOT NULL
            ORDER BY started_at DESC LIMIT 1
          `;
          const retryDeadlineMs = Date.parse(failedRow!.started_at) + 15 * 60_000;
          world.failLaunches(null);

          queries.length = 0;
          const beforeRetryMs =
            retryDeadlineMs - DateTime.toEpochMillis(yield* DateTime.now) - 1_000;
          yield* SlowClock.adjust(Duration.millis(beforeRetryMs));
          assert.lengthOf(world.launched, 2);
          assert.strictEqual(loopQueryCounts(queries).keptEventWrites, 0);

          yield* SlowClock.adjust("2 seconds");
          assert.lengthOf(world.launched, 3);
          assert.include(world.launched[2]!.initialMessage!.text, "third");

          const thirdWorker = world.launched[2]!.threadId!;
          const thirdRun = world.finishRun(thirdWorker, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: thirdWorker,
            runId: thirdRun.id,
            outcome: "completed",
          });
          yield* SlowClock.adjust("1 minute");
          queries.length = 0;
          yield* SlowClock.adjust("1 hour");
          assert.strictEqual(loopQueryCounts(queries).keptEventWrites, 0);
          assert.strictEqual(loopQueryCounts(queries).keptEvents, 20);
        }),
      ).pipe(Effect.provide(countingSqlLayer(queries)));
    },
  );

  it.effect(
    "holds waiting webhook events during restart pause and drains them when cleared",
    () => {
      const world = makeRoutineWorld();
      const queries: Array<string> = [];
      let paused = false;
      return onServer(
        world,
        Effect.gen(function* () {
          yield* world.domainEventsStarted;
          const routines = yield* RoutineService.RoutineService;
          const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
          const { task } = yield* routines.save(
            {
              botThreadId: botId,
              title: "Paused inbox",
              prompt: "Handle: {{body.text}}",
              schedule: { type: "webhook" },
            },
            { kind: "user" },
          );
          const receive = (text: string) => {
            const bodyText = JSON.stringify({ text });
            return scheduled
              .triggerWebhook({
                hookId: task.id,
                token: task.webhook?.path.split("/").at(-1) ?? "",
                method: "POST",
                path: `/api/hooks/${task.id}`,
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(bodyText),
                bodyText,
              })
              .pipe(Effect.andThen(SlowClock.adjust("1 second")));
          };

          yield* receive("one");
          yield* receive("two");
          assert.lengthOf(world.launched, 1);

          paused = true;
          const worker = world.launched[0]!.threadId!;
          const run = world.finishRun(worker, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: run.id,
            outcome: "completed",
          });
          yield* SlowClock.adjust("2 minutes");
          assert.lengthOf(world.launched, 1);

          paused = false;
          yield* SlowClock.adjust("31 seconds");
          assert.lengthOf(world.launched, 2);
          assert.include(world.launched[1]!.initialMessage!.text, "two");

          const worker2 = world.launched[1]!.threadId!;
          const run2 = world.finishRun(worker2, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: worker2,
            runId: run2.id,
            outcome: "completed",
          });
          yield* SlowClock.adjust("1 minute");
          queries.length = 0;
          yield* SlowClock.adjust("1 hour");
          assert.strictEqual(loopQueryCounts(queries).keptEventWrites, 0);
          assert.strictEqual(loopQueryCounts(queries).keptEvents, 20);
        }),
      ).pipe(
        Effect.provideService(
          NukoRestartPause,
          Effect.sync(() => paused),
        ),
        Effect.provide(countingSqlLayer(queries)),
      );
    },
  );

  it.effect(
    "stops polling unsent wakes once delivered and recovers pending wakes across restart",
    () => {
      const world = makeRoutineWorld();
      const queries: Array<string> = [];
      return Effect.gen(function* () {
        yield* onServer(
          world,
          Effect.gen(function* () {
            yield* world.domainEventsStarted;
            const routines = yield* RoutineService.RoutineService;
            const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
            const routine = yield* routines.save(
              { botThreadId: botId, title: "Alerts", prompt: "Check alerts." },
              { kind: "user" },
            );
            world.setDeliverWakes(false);
            yield* scheduled.runNow({ id: routine.task.id });
            const worker = world.launched[0]!.threadId!;
            const { id } = world.finishRun(worker, "completed", "Disk is at 95%.");
            yield* routines.handleRunSettled({ threadId: worker, runId: id, outcome: "completed" });
            assert.lengthOf(world.messages.get(botId) ?? [], 0);
          }),
        );

        world.setDeliverWakes(true);
        yield* onServer(
          world,
          Effect.gen(function* () {
            yield* world.domainEventsStarted;
            yield* SlowClock.adjust("1 second");
            const arrived = (world.messages.get(botId) ?? []).filter(({ text }) =>
              text.includes("Disk is at 95%"),
            );
            assert.lengthOf(arrived, 1);

            queries.length = 0;
            yield* SlowClock.adjust("1 hour");
            assert.strictEqual(loopQueryCounts(queries).unsentWakes, 20);
          }),
        );
      }).pipe(Effect.provide(countingSqlLayer(queries)));
    },
  );

  it.effect(
    "pauses eligible routines at exact away threshold, shifts on owner activity, and idles after pausing",
    () => {
      const world = makeRoutineWorld();
      const queries: Array<string> = [];
      return onServer(
        world,
        Effect.gen(function* () {
          yield* world.domainEventsStarted;
          const routines = yield* RoutineService.RoutineService;
          const digest = yield* routines.save(
            {
              botThreadId: botId,
              title: "Daily rollup",
              prompt: "Summarize PRs.",
              schedule: { type: "interval", everyMs: 48 * 3_600_000 },
            },
            { kind: "user" },
          );
          const optedOut = yield* routines.save(
            {
              botThreadId: botId,
              title: "Opted-out rollup",
              prompt: "Check critical status.",
              schedule: { type: "interval", everyMs: 48 * 3_600_000 },
              pauseWhenAway: false,
            },
            { kind: "user" },
          );

          yield* SlowClock.adjust("12 hours");
          assert.isTrue((yield* routineOf(digest.task.id)).task.enabled);

          yield* routines.recordUserActivity(DateTime.formatIso(yield* DateTime.now));
          const activeAtMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* SlowClock.adjust("1 second");
          queries.length = 0;

          const beforeAwayMs =
            activeAtMs +
            ROUTINE_AWAY_THRESHOLD_MS -
            DateTime.toEpochMillis(yield* DateTime.now) -
            1_000;
          yield* SlowClock.adjust(Duration.millis(beforeAwayMs));
          assert.strictEqual(loopQueryCounts(queries).awayState, 47);
          assert.isTrue((yield* routineOf(digest.task.id)).task.enabled);

          yield* SlowClock.adjust("1 second");
          assert.isFalse((yield* routineOf(digest.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(digest.task.id)).pausedWhileAway);
          assert.isTrue((yield* routineOf(optedOut.task.id)).task.enabled);

          yield* SlowClock.adjust("1 minute");
          queries.length = 0;
          yield* SlowClock.adjust("2 hours");
          assert.deepStrictEqual(loopQueryCounts(queries), {
            keptEvents: 40,
            keptEventWrites: 0,
            unsentWakes: 40,
            awayState: 0,
            routineOwners: 4,
          });
        }),
      ).pipe(Effect.provide(countingSqlLayer(queries)));
    },
  );

  it.effect("recovers overdue away-pause on startup and disarms when opted out", () => {
    const world = makeRoutineWorld();
    const queries: Array<string> = [];
    return Effect.gen(function* () {
      let digestId!: ScheduledTaskId;
      yield* onServer(
        world,
        Effect.gen(function* () {
          yield* world.domainEventsStarted;
          const routines = yield* RoutineService.RoutineService;
          const digest = yield* routines.save(
            {
              botThreadId: botId,
              title: "Morning digest",
              prompt: "Digest.",
              schedule: { type: "fixed_time", timeOfDay: "08:00" },
            },
            { kind: "user" },
          );
          digestId = digest.task.id;
        }),
      );

      yield* SlowClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
      yield* onServer(
        world,
        Effect.gen(function* () {
          yield* world.domainEventsStarted;
          yield* SlowClock.adjust("59 seconds");
          assert.isTrue((yield* routineOf(digestId)).task.enabled);
          assert.isFalse((yield* routineOf(digestId)).pausedWhileAway);

          yield* SlowClock.adjust("1 second");
          assert.isFalse((yield* routineOf(digestId)).task.enabled);
          assert.isTrue((yield* routineOf(digestId)).pausedWhileAway);

          const routines = yield* RoutineService.RoutineService;
          yield* routines.resolveAwayPause({ action: "resume" });
          yield* routines.save(
            { id: digestId, botThreadId: botId, pauseWhenAway: false },
            { kind: "user" },
          );
          yield* SlowClock.adjust("1 second");
          queries.length = 0;
          yield* SlowClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 3_600_000));
          assert.strictEqual(loopQueryCounts(queries).awayState, 0);
          assert.isTrue((yield* routineOf(digestId)).task.enabled);
        }),
      );
    }).pipe(Effect.provide(countingSqlLayer(queries)));
  });

  it.effect(
    "cleans queued webhook events and stops retrying when a routine switches to a clock schedule",
    () => {
      const world = makeRoutineWorld();
      const queries: Array<string> = [];
      return onServer(
        world,
        Effect.gen(function* () {
          yield* world.domainEventsStarted;
          const routines = yield* RoutineService.RoutineService;
          const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
          const sql = yield* SqlClient.SqlClient;
          const { task } = yield* routines.save(
            {
              botThreadId: botId,
              title: "Switchable inbox",
              prompt: "Handle: {{body.text}}",
              schedule: { type: "webhook" },
              webhookEveryMs: 3_600_000,
            },
            { kind: "user" },
          );
          const receive = (text: string) => {
            const bodyText = JSON.stringify({ text });
            return scheduled
              .triggerWebhook({
                hookId: task.id,
                token: task.webhook?.path.split("/").at(-1) ?? "",
                method: "POST",
                path: `/api/hooks/${task.id}`,
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(bodyText),
                bodyText,
              })
              .pipe(Effect.andThen(SlowClock.adjust("1 second")));
          };

          yield* receive("first");
          assert.lengthOf(world.launched, 1);
          const worker = world.launched[0]!.threadId!;
          const run = world.finishRun(worker, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: run.id,
            outcome: "completed",
          });
          yield* SlowClock.adjust("10 minutes");
          yield* receive("queued before switch");
          yield* SlowClock.adjust("1 minute");
          assert.lengthOf(world.launched, 1);

          yield* routines.save(
            {
              id: task.id,
              botThreadId: botId,
              prompt: "Check periodically.",
              schedule: { type: "interval", everyMs: 48 * 3_600_000 },
              pauseWhenAway: false,
            },
            { kind: "user" },
          );
          yield* SlowClock.adjust("1 second");
          assert.lengthOf(yield* sql`SELECT * FROM nuko_routine_kept_events`, 0);
          assert.lengthOf(world.launched, 1);

          queries.length = 0;
          yield* SlowClock.adjust("1 hour");
          assert.lengthOf(world.launched, 1);
          assert.strictEqual(loopQueryCounts(queries).keptEventWrites, 0);
          assert.strictEqual(loopQueryCounts(queries).keptEvents, 20);
        }),
      ).pipe(Effect.provide(countingSqlLayer(queries)));
    },
  );

  it.effect(
    "recovers dropped waiting events and wakes within 3 minutes and overdue away-pause within 30 minutes",
    () => {
      const world = makeRoutineWorld();
      const queries: Array<string> = [];
      return onServer(
        world,
        Effect.gen(function* () {
          yield* world.domainEventsStarted;
          const routines = yield* RoutineService.RoutineService;
          const sql = yield* SqlClient.SqlClient;
          const webhook = yield* routines.save(
            {
              botThreadId: botId,
              title: "Safety-net webhook",
              prompt: "Handle: {{body.text}}",
              schedule: { type: "webhook" },
            },
            { kind: "user" },
          );
          const digest = yield* routines.save(
            {
              botThreadId: botId,
              title: "Safety-net digest",
              prompt: "Summarize.",
              schedule: { type: "interval", everyMs: 48 * 3_600_000 },
            },
            { kind: "user" },
          );
          yield* SlowClock.adjust("1 minute");

          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO nuko_routine_kept_events (occurrence_id, task_id, text, received_at, run_id)
            VALUES (${`scheduled-task:${webhook.task.id}:webhook:dropped-1`}, ${webhook.task.id},
              ${"Handle: dropped webhook payload"}, ${nowIso}, NULL)
          `;
          yield* sql`
            INSERT INTO nuko_routine_runs
              (occurrence_id, task_id, thread_id, message_id, state, started_at, settled_at,
               result_kind, result_text, wake_state, wake_text, wake_summary)
            VALUES (${`scheduled-task:${digest.task.id}:dropped-wake-1`}, ${digest.task.id},
              NULL, NULL, 'settled', ${nowIso}, ${nowIso}, 'attention', 'Dropped wake body',
              'pending', 'Dropped wake recovered by safety net.', 'Safety net wake')
          `;

          yield* SlowClock.adjust("119 seconds");
          assert.lengthOf(world.launched, 0);
          assert.lengthOf(world.messages.get(botId) ?? [], 0);

          yield* SlowClock.adjust("1 second");
          assert.lengthOf(world.launched, 1);
          assert.include(world.launched[0]!.initialMessage!.text, "dropped webhook payload");
          assert.isTrue(
            (world.messages.get(botId) ?? []).some(({ text }) =>
              text.includes("Dropped wake recovered by safety net."),
            ),
          );

          const worker = world.launched[0]!.threadId!;
          const run = world.finishRun(worker, "completed", "NOTHING TO REPORT");
          yield* routines.handleRunSettled({
            threadId: worker,
            runId: run.id,
            outcome: "completed",
          });
          yield* SlowClock.adjust("1 minute");

          const overdueIso = DateTime.formatIso(
            DateTime.makeUnsafe(
              DateTime.toEpochMillis(yield* DateTime.now) - ROUTINE_AWAY_THRESHOLD_MS - 60_000,
            ),
          );
          yield* sql`
            UPDATE nuko_away_state SET last_user_activity_at = ${overdueIso} WHERE id = 1
          `;

          yield* SlowClock.adjust("1739 seconds");
          assert.isTrue((yield* routineOf(digest.task.id)).task.enabled);

          yield* SlowClock.adjust("1 second");
          assert.isFalse((yield* routineOf(digest.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(digest.task.id)).pausedWhileAway);
        }),
      ).pipe(Effect.provide(countingSqlLayer(queries)));
    },
  );
});
