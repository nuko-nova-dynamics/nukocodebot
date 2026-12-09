import { assert, describe, it } from "@effect/vitest";
import { ROUTINE_AWAY_THRESHOLD_MS, type ScheduledTaskId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import * as RoutineService from "./RoutineService.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";
import { defaultPauseWhenAway } from "./routineStore.ts";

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

const routineOf = (id: ScheduledTaskId) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.list()),
    Effect.map(({ routines }) => routines.find((routine) => routine.task.id === id)!),
  );

describe("Routine away-pause", () => {
  it("applies safe defaults so urgent alerts and maintenance stay running while away", () => {
    assert.isTrue(defaultPauseWhenAway({ kind: null, scheduleType: "interval", isCatchUp: false }));
    assert.isTrue(
      defaultPauseWhenAway({ kind: null, scheduleType: "fixed_time", isCatchUp: false }),
    );
    assert.isTrue(
      defaultPauseWhenAway({ kind: "dream", scheduleType: "fixed_time", isCatchUp: false }),
    );
    assert.isFalse(
      defaultPauseWhenAway({ kind: "heartbeat", scheduleType: "interval", isCatchUp: false }),
    );
    assert.isFalse(
      defaultPauseWhenAway({ kind: null, scheduleType: "fixed_time", isCatchUp: true }),
    );
    assert.isFalse(defaultPauseWhenAway({ kind: null, scheduleType: "webhook", isCatchUp: false }));
    assert.isFalse(defaultPauseWhenAway({ kind: null, scheduleType: "once", isCatchUp: false }));
  });

  it.effect(
    "pauses only eligible routines after 24h away, arms welcome-back on return, and resumes or keeps paused",
    () => {
      const world = makeRoutineWorld();
      return run(
        world,
        Effect.gen(function* () {
          const routines = yield* RoutineService.RoutineService;
          const scheduled = yield* ScheduledTaskService.ScheduledTaskService;

          // Recurring digest (pauses by default)
          const digest = yield* routines.save(
            {
              botThreadId: botId,
              title: "PR Queue Digest",
              prompt: "Summarize open PRs.",
              schedule: { type: "interval", everyMs: 3_600_000 },
            },
            { kind: "user" },
          );
          assert.isTrue(digest.pauseWhenAway);
          assert.isFalse(digest.pausedWhileAway);

          // Heartbeat (stays running by default)
          const heartbeat = yield* routines.save(
            { botThreadId: botId, kind: "heartbeat" },
            { kind: "user" },
          );
          assert.isFalse(heartbeat.pauseWhenAway);

          // Nightly catch-up (stays running by default)
          const catchUp = yield* routines.save(
            {
              botThreadId: botId,
              title: "Nuko nightly catch-up",
              prompt: catchUpRoutinePrompt,
              schedule: { type: "fixed_time", timeOfDay: "04:00" },
            },
            { kind: "user" },
          );
          assert.isFalse(catchUp.pauseWhenAway);

          // Webhook / mail watcher (stays running by default)
          const mailWatcher = yield* routines.save(
            {
              botThreadId: botId,
              title: "Urgent mail triage",
              prompt: "Check incoming mail: {{body}}",
              schedule: { type: "webhook" },
            },
            { kind: "user" },
          );
          assert.isFalse(mailWatcher.pauseWhenAway);

          // Custom recurring routine explicitly opted out
          const optedOut = yield* routines.save(
            {
              botThreadId: botId,
              title: "Critical uptime probe",
              prompt: "Check production health.",
              schedule: { type: "interval", everyMs: 3_600_000 },
              pauseWhenAway: false,
            },
            { kind: "user" },
          );
          assert.isFalse(optedOut.pauseWhenAway);

          // Before 24h elapses, nothing pauses.
          yield* TestClock.adjust(Duration.hours(12));
          const early = yield* routines.checkAwayPause();
          assert.strictEqual(early.pausedCount, 0);

          // After 24h+ without user activity, only the recurring digest pauses.
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS));
          const away = yield* routines.checkAwayPause();
          assert.strictEqual(away.pausedCount, 1);

          const listWhileAway = yield* routines.list();
          assert.strictEqual(listWhileAway.awayPause?.pausedCount, 1);
          assert.isFalse(listWhileAway.awayPause?.welcomeBackPending);

          assert.isFalse((yield* routineOf(digest.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(digest.task.id)).pausedWhileAway);
          assert.isTrue((yield* routineOf(heartbeat.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(catchUp.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(mailWatcher.task.id)).task.enabled);
          assert.isTrue((yield* routineOf(optedOut.task.id)).task.enabled);

          // User returns -> arms welcome-back question.
          yield* TestClock.adjust(Duration.minutes(5));
          yield* routines.recordUserActivity(DateTime.formatIso(yield* DateTime.now));

          const listOnReturn = yield* routines.list();
          assert.strictEqual(listOnReturn.awayPause?.pausedCount, 1);
          assert.isTrue(listOnReturn.awayPause?.welcomeBackPending);

          // Clicking "Resume routines" re-enables it and clears welcome-back state.
          const resumed = yield* routines.resolveAwayPause({ action: "resume" });
          assert.strictEqual(resumed.resumedCount, 1);
          assert.strictEqual(resumed.keptPausedCount, 0);

          const digestAfterResume = yield* routineOf(digest.task.id);
          assert.isTrue(digestAfterResume.task.enabled);
          assert.isFalse(digestAfterResume.pausedWhileAway);
          const listAfterResume = yield* routines.list();
          assert.strictEqual(listAfterResume.awayPause?.pausedCount, 0);
          assert.isFalse(listAfterResume.awayPause?.welcomeBackPending);

          // Away again, then user chooses "Keep them paused".
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 1);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* routines.recordUserActivity();
          assert.isTrue((yield* routines.list()).awayPause?.welcomeBackPending);

          const kept = yield* routines.resolveAwayPause({ action: "keep_paused" });
          assert.strictEqual(kept.resumedCount, 0);
          assert.strictEqual(kept.keptPausedCount, 1);
          assert.isFalse((yield* routineOf(digest.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(digest.task.id)).pausedWhileAway);
          assert.isFalse((yield* routines.list()).awayPause?.welcomeBackPending);

          // Re-enabling manually via scheduled task toggle clears pausedWhileAway too.
          yield* scheduled.setEnabled({ id: digest.task.id, enabled: true });
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 1);
          yield* scheduled.setEnabled({ id: digest.task.id, enabled: true });
          assert.isFalse((yield* routineOf(digest.task.id)).pausedWhileAway);
          assert.strictEqual((yield* routines.list()).awayPause?.pausedCount, 0);
        }),
      );
    },
  );

  it.effect(
    "resets away-pause when converting a clock routine to a webhook, preserves keep_paused across pending approvals, and skips expired one-time tasks during resume",
    () => {
      const world = makeRoutineWorld();
      return run(
        world,
        Effect.gen(function* () {
          const routines = yield* RoutineService.RoutineService;
          const sql = yield* SqlClient.SqlClient;

          // 1. Clock routine converted to a webhook without explicit pauseWhenAway resets to false.
          const clock = yield* routines.save(
            {
              botThreadId: botId,
              title: "Inbox check",
              prompt: "Check inbox.",
              schedule: { type: "interval", everyMs: 3_600_000 },
              pauseWhenAway: true,
            },
            { kind: "user" },
          );
          assert.isTrue(clock.pauseWhenAway);
          const converted = yield* routines.save(
            {
              id: clock.task.id,
              botThreadId: botId,
              title: "Inbox watcher",
              prompt: "Check incoming mail: {{body}}",
              schedule: { type: "webhook" },
            },
            { kind: "user" },
          );
          assert.isFalse(converted.pauseWhenAway);

          // 2. Opted-in one-time task that expires while away must not block resuming other routines.
          const now = yield* DateTime.now;
          const oneTime = yield* routines.save(
            {
              botThreadId: botId,
              title: "One-off reminder",
              prompt: "Ping once.",
              schedule: {
                type: "once",
                runAt: DateTime.formatIso(DateTime.add(now, { hours: 2 })),
              },
              pauseWhenAway: true,
            },
            { kind: "user" },
          );
          const recurring = yield* routines.save(
            {
              botThreadId: botId,
              title: "Hourly rollup",
              prompt: "Roll up metrics.",
              schedule: { type: "interval", everyMs: 3_600_000 },
            },
            { kind: "user" },
          );

          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          const away = yield* routines.checkAwayPause();
          assert.strictEqual(away.pausedCount, 2);

          // Both were paused; oneTime's runAt (2h) is now in the past (>24h elapsed).
          // Resuming must skip the expired one-time task and still resume the recurring routine.
          yield* routines.recordUserActivity();
          const resumed = yield* routines.resolveAwayPause({ action: "resume" });
          assert.strictEqual(resumed.resumedCount, 1);
          assert.strictEqual(resumed.keptPausedCount, 1);
          assert.isTrue((yield* routineOf(recurring.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(oneTime.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(oneTime.task.id)).pausedWhileAway);

          // 3. Pending faster-schedule approval on an away-paused routine honors "keep_paused".
          const proposed = yield* routines.save(
            {
              id: recurring.task.id,
              botThreadId: botId,
              schedule: { type: "interval", everyMs: 300_000 },
            },
            { kind: "bot" },
          );
          assert.isNotNull(proposed.pendingChange);
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 1);
          yield* routines.recordUserActivity();
          yield* routines.resolveAwayPause({ action: "keep_paused" });

          const afterKeep = yield* routineOf(recurring.task.id);
          assert.isFalse(afterKeep.task.enabled);
          assert.isFalse(afterKeep.pendingChange?.enabled);

          const approved = yield* routines.decide({
            id: recurring.task.id,
            approve: true,
            from: "page",
            ...(afterKeep.pendingChange?.requestId === undefined
              ? {}
              : { requestId: afterKeep.pendingChange.requestId }),
          });
          assert.isFalse(approved.task.enabled);

          // 4. Crash-recovery reconciliation clears torn paused_while_away on an enabled task.
          yield* sql`UPDATE nuko_routines SET paused_while_away = 1 WHERE task_id = ${converted.task.id}`;
          yield* routines.reconcile();
          assert.isFalse((yield* routineOf(converted.task.id)).pausedWhileAway);

          // 5. Expired one-time task + archived Bot: unarchive still restores the recurring routine.
          const recurring2 = yield* routines.save(
            {
              botThreadId: botId,
              title: "Post-archive digest",
              prompt: "Digest.",
              schedule: { type: "interval", everyMs: 3_600_000 },
            },
            { kind: "user" },
          );
          const now2 = yield* DateTime.now;
          const expiringOnce = yield* routines.save(
            {
              botThreadId: botId,
              title: "Expiring once",
              prompt: "Once.",
              schedule: {
                type: "once",
                runAt: DateTime.formatIso(DateTime.add(now2, { hours: 1 })),
              },
              pauseWhenAway: true,
            },
            { kind: "user" },
          );
          yield* TestClock.adjust(Duration.millis(ROUTINE_AWAY_THRESHOLD_MS + 60_000));
          assert.strictEqual((yield* routines.checkAwayPause()).pausedCount, 2);
          world.bot.archivedAt = DateTime.formatIso(yield* DateTime.now);
          yield* routines.resolveAwayPause({ action: "resume" });
          assert.isFalse((yield* routineOf(expiringOnce.task.id)).pausedWithBot);
          assert.isTrue((yield* routineOf(recurring2.task.id)).pausedWithBot);

          world.bot.archivedAt = null;
          yield* routines.reconcile();
          assert.isTrue((yield* routineOf(recurring2.task.id)).task.enabled);
          assert.isFalse((yield* routineOf(expiringOnce.task.id)).task.enabled);
        }),
      );
    },
  );
});
