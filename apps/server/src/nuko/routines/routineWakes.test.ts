import { assert, it } from "@effect/vitest";
import { type MilestoneEvent, MilestoneId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotService from "../../bots/BotService.ts";
import { decorateBots } from "./routineWakes.ts";
import * as RoutineService from "./RoutineService.ts";

const settled = (threadId: string): MilestoneEvent => ({
  id: MilestoneId.make(`milestone:${threadId}`),
  occurredAt: "2026-11-28T00:00:00.000Z",
  projectId: ProjectId.make("project:scratch"),
  parentThreadId: null,
  actor: { type: "agent" },
  isSubagentChild: false,
  type: "thread.run_settled",
  threadId: ThreadId.make(threadId),
  runId: RunId.make(`run:${threadId}`),
  outcome: "completed",
});

it.effect(
  "hands a routine run's end to the routine service and every other milestone upstream",
  () => {
    const upstream: Array<MilestoneEvent> = [];
    const routineEnds: Array<string> = [];
    const layer = decorateBots(
      Layer.mock(BotService.BotService)({
        forgetWorkerEnd: () => Effect.void,
        handleMilestone: (event) => Effect.sync(() => void upstream.push(event)),
      }),
    ).pipe(
      Layer.provide(
        Layer.mock(RoutineService.RoutineService)({
          handleRunSettled: ({ threadId }) =>
            Effect.sync(() => {
              routineEnds.push(threadId);
              return threadId === "thread:routine-run";
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.handleMilestone(settled("thread:routine-run"));
      yield* bots.handleMilestone(settled("thread:worker"));
      assert.deepStrictEqual(routineEnds, ["thread:routine-run", "thread:worker"]);
      assert.deepStrictEqual(
        upstream.map((event) => event.threadId),
        [ThreadId.make("thread:worker")],
      );
    }).pipe(Effect.provide(layer));
  },
);
