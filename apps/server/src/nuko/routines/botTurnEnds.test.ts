import { assert, it } from "@effect/vitest";
import { type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as RoutineService from "./RoutineService.ts";
import { routineOf, run, services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

type World = ReturnType<typeof makeRoutineWorld>;
type End = "completed" | "failed" | "interrupted" | "cancelled";

const FINDING = "Line 1: the release worker waits on a decision.";

const settle = (threadId: ThreadId, runId: RunId, outcome: End) =>
  RoutineService.RoutineService.pipe(
    Effect.flatMap((routines) => routines.handleRunSettled({ threadId, runId, outcome })),
  );

const endRoutineRun = (world: World, reply: string) => {
  const worker = world.launched.at(-1)!.threadId!;
  return settle(worker, world.finishRun(worker, "completed", reply).id, "completed");
};

const startTurnOnWake = (world: World) => {
  const wake = world.messages.get(botId)!.at(-1)!;
  const runs = world.runs.get(botId) ?? [];
  world.runs.set(botId, runs);
  const turn = { ...world.startReportRun(botId, { kind: "system" }), userMessageId: wake.id };
  runs[runs.length - 1] = turn;
  return turn;
};

const endBotTurn = (world: World, status: End) =>
  settle(botId, world.finishRun(botId, status, null).id, status);

const told = (world: World) => world.sent.filter(({ text }) => text.includes(FINDING)).length;

it.effect.each([
  ["completed", 1],
  ["failed", 2],
  ["failed, then its backup model completed it", 1],
] as const)(
  "a heartbeat finding is told again only when the Bot's turn on it %s",
  ([how, times]) => {
    const world = makeRoutineWorld();
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const heartbeat = yield* routines.save(
          { botThreadId: botId, kind: "heartbeat" },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: heartbeat.task.id });
        yield* endRoutineRun(world, FINDING);
        assert.strictEqual(told(world), 1);

        const turn = startTurnOnWake(world);
        yield* endBotTurn(world, how === "completed" ? "completed" : "failed");
        if (how === "failed, then its backup model completed it") {
          yield* TestClock.adjust("30 seconds");
          world.startReportRun(botId, { kind: "system" }).manualContinuationOfRunId = turn.id;
          yield* TestClock.adjust("5 minutes");
          yield* endBotTurn(world, "completed");
        }
        const { recentRuns } = yield* routineOf(heartbeat.task.id);
        assert.strictEqual(
          recentRuns!.find(({ state }) => state === "settled")!.handled,
          how !== "failed",
        );

        const launchedBefore = world.launched.length;
        yield* TestClock.adjust("5 hours");
        if (world.launched.length > launchedBefore) yield* endRoutineRun(world, FINDING);
        assert.strictEqual(told(world), times);
      }),
      Effect.void,
    );
  },
);

it.effect.each(["cancelled", "interrupted"] as const)(
  "a result counts as handled once the Bot's turn that a restart cut has gone on and ended: %s",
  (status) => {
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
        yield* endRoutineRun(world, "NEEDS ALEX NOW\nInvoice 7 is overdue.");
        const handled = routineOf(routine.task.id).pipe(
          Effect.map(({ recentRuns }) => recentRuns![0]!.handled),
        );

        const cut = startTurnOnWake(world);
        const release = world.holdRestart(cut.id);
        yield* endBotTurn(world, status);
        assert.isFalse(yield* handled, "the turn is about to go on");

        world.startReportRun(botId, { kind: "system" }).restartContinuationOfRunId = cut.id;
        release();
        yield* settle(botId, cut.id, status);
        assert.isFalse(yield* handled, "the turn goes on");

        yield* endBotTurn(world, "completed");
        assert.isTrue(yield* handled);
      }),
    );
  },
);
