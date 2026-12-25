import * as SlowClock from "../../../../testkit/slowClock.ts";
import { assert, beforeEach, it } from "@effect/vitest";
import { ROUTINE_NOTHING_TO_REPORT } from "@t3tools/contracts/nuko/routines";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import { findDreamRun } from "../../memory/dream.ts";
import {
  dreamTestLayer,
  insertProjectionMessage,
  startDreamRoutine,
} from "../../memory/dream.testkit.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { listDreamReports } from "../../rsi/store.ts";
import * as RoutineService from "../../routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "../../routines/RoutineTestkit.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

// Regression for #663
it.effect.each([
  { tier: "skip", messages: ["ok", "Thanks!", "LGTM."], launches: 0, status: "skipped" },
  {
    tier: "micro",
    messages: ["Stop running release builds against the old integration."],
    launches: 1,
    status: "completed",
  },
  {
    tier: "full",
    messages: [
      "Pin the dependency during the migration.",
      "Summarize build errors for the release lead.",
      "Keep the old integration enabled for the rollout.",
    ],
    launches: 1,
    status: "completed",
  },
] as const)(
  "#663 records the dream tier in the launch snapshot and RSI report: $tier",
  (scenario) => {
    const world = makeRoutineWorld();
    const activation = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const routines = yield* RoutineService.RoutineService;
      const taskId = yield* startDreamRoutine;

      for (const [index, text] of scenario.messages.entries()) {
        yield* insertProjectionMessage(sql, {
          id: `dream-tier-owner-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index}:00:00.000Z`,
        });
      }
      const dueAt = (yield* scheduled.find(taskId))?.nextRunAt;
      assert.isString(dueAt);
      yield* TestClock.setTime(Date.parse(dueAt!) - 5_000);
      const finished = yield* Effect.forkChild(
        scheduled.subscribeList().pipe(
          Stream.filter(({ tasks }) =>
            tasks.some(
              (task) =>
                task.id === taskId && task.lastRunAt === dueAt && task.lastRunStatus !== "running",
            ),
          ),
          Stream.runHead,
        ),
      );
      yield* Deferred.succeed(activation, undefined);
      yield* SlowClock.adjust("5 seconds");
      yield* Fiber.join(finished);
      assert.lengthOf(world.launched, scenario.launches);

      const threadId = world.launched[0]?.threadId;
      if (threadId !== undefined) {
        const run = world.finishRun(threadId, "completed", ROUTINE_NOTHING_TO_REPORT);
        yield* routines.handleRunSettled({
          threadId,
          runId: run.id,
          outcome: "completed",
        });
      }

      const [report] = yield* listDreamReports(sql, botId);
      assert.isDefined(report);
      assert.strictEqual(report!.status, scenario.status);
      assert.strictEqual(report!.surpriseTier, scenario.tier);
      assert.strictEqual(report!.surpriseSignals?.ownerMessageCount, scenario.messages.length);
      const snapshot = yield* findDreamRun(sql, report!.occurrenceId);
      assert.strictEqual(snapshot?.surpriseTier, scenario.tier);
      assert.deepEqual(snapshot?.surpriseSignals, report!.surpriseSignals);
      if (scenario.tier === "skip") {
        const routine = (yield* routines.list()).routines.find(({ task }) => task.id === taskId);
        assert.strictEqual(routine?.lastSkip?.reason, report!.skipReason);
      }
    }).pipe(Effect.provide(dreamTestLayer(world, undefined, Deferred.await(activation))));
  },
);
