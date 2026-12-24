import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { routineOf, run, services } from "./RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

it.effect("a result whose message to the Bot failed is sent again until it arrives, once", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const routine = yield* routines.save(
        { botThreadId: botId, title: "Domains", prompt: "Check the domains." },
        { kind: "user" },
      );
      world.setDeliverWakes(false);
      yield* scheduled.runNow({ id: routine.task.id });
      const worker = world.launched[0]!.threadId!;
      const { id } = world.finishRun(worker, "completed", "example.com expires tomorrow.");
      yield* routines.handleRunSettled({ threadId: worker, runId: id, outcome: "completed" });
      yield* TestClock.adjust("2 hours");
      const arrived = () =>
        (world.messages.get(botId) ?? []).filter(({ text }) => text.includes("expires tomorrow"));
      assert.lengthOf(arrived(), 0);

      world.setDeliverWakes(true);
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(arrived(), 1);
      const attempts = world.sent.length;
      yield* TestClock.adjust("1 hour");
      assert.lengthOf(world.sent, attempts, "a message that arrived is not sent again");
      assert.isFalse((yield* routineOf(routine.task.id)).recentRuns![0]!.handled);
    }),
    Effect.void,
  );
});
