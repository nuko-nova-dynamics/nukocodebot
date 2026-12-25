import { assert, describe, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { createsBots, ownerStarts } from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

const turnEnds = [
  Story.call(Provider.interruptTurn, { threadId: bot }),
  Story.succeed(Provider.interruptTurn),
  Story.emit(Provider.turnInterrupted(bot)),
  Story.advance("1 minute"),
];
const agentStops = Story.perform(
  "an agent stops the Bot",
  Effect.gen(function* () {
    const { dispatch } = yield* ThreadManagementService.ThreadManagementService;
    yield* dispatch({
      type: "thread.stop",
      threadId: bot,
      commandId: CommandId.make("command:agent-stops"),
      reason: "Stopped by an agent",
      stoppedBy: { threadId: other },
    });
  }),
);
const ownerStops = Story.when(Thread.stop(bot));
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const resumeWaits = [
  restarts,
  Story.turnStarts(bot, /Continue where you left off/),
  Story.emit(
    Provider.turnFailed(bot, {
      message: "The provider timed out.",
      class: "transport_error",
      promptDropped: true,
    }),
  ),
  Story.advance("5 seconds"),
];
const assertLastStop = (by: "the owner" | "an agent") =>
  Story.projection(bot, ({ turnItems }) => {
    const stops = turnItems.flatMap((item) =>
      item.type === "run_interrupt_request" ? [[item.message, item.stoppedBy?.threadId]] : [],
    );
    assert.deepEqual(
      stops.at(-1),
      by === "the owner" ? ["Stopped by user", undefined] : ["Stopped by an agent", other],
    );
  });

// Regression for 72d06f4b6a
describe("who stopped a Bot's turn", () => {
  it.effect.each([
    {
      how: "after an agent's stop ended it",
      steps: [agentStops, turnEnds, ownerStops],
      by: "the owner",
    },
    { how: "before an agent's", steps: [ownerStops, turnEnds, agentStops], by: "the owner" },
    { how: "never and only an agent stopped it", steps: [agentStops, turnEnds], by: "an agent" },
    {
      how: "after an agent's, while the turn waits to resume",
      steps: [resumeWaits, agentStops, ownerStops],
      by: "the owner",
    },
  ] as ReadonlyArray<{
    readonly how: string;
    readonly steps: Nested;
    readonly by: "the owner" | "an agent";
  }>)("72d06f4b6a is on record when the owner's Stop comes $how", ({ how, steps, by }) =>
    Story.make({ name: how, openEnded: true, continueThreadsAfterServerUpdate: true })(
      ...flat([createsBots(bot, other), ownerStarts(bot, "Which hall?"), steps]),
      assertLastStop(by),
    ),
  );

  it.effect("72d06f4b6a keeps what waited held, also after a restart", () =>
    Story.make({ name: "held", openEnded: true, continueThreadsAfterServerUpdate: true })(
      ...flat([
        createsBots(bot, other),
        ownerStarts(bot, "Which hall?"),
        Story.when(
          Thread.queue(bot, "Plan the opening", {
            createdBy: "agent",
            creationSource: "server",
          }),
        ),
        agentStops,
        turnEnds,
        ownerStops,
        restarts,
        Story.advance("1 hour"),
      ]),
      assertLastStop("the owner"),
      Story.projection(bot, ({ runs }) =>
        assert.deepEqual(
          runs.map(({ status, queueHeld }) => [status, queueHeld === true]),
          [
            ["interrupted", false],
            ["queued", true],
            ["interrupted", false],
            ["queued", true],
          ],
        ),
      ),
    ),
  );
});
