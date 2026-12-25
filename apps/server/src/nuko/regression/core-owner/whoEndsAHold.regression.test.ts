import { assert, describe, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { messagesBot, QUEUE } from "../bot-messaging/ownerChat.testkit.ts";
import {
  assertWaits,
  bot,
  crashes,
  done,
  fails,
  joinsUnread,
  later,
  other,
  othersTurnRuns,
  ownerStops,
  ownerStory,
  ownerWorks,
  ownerWrites,
  receipt,
  starts,
  story,
  theTurnStops,
  threadSend,
} from "./coreOwner.testkit.ts";

const POSTER = "And the poster?";
const poster = /And the poster/;
const two = /TWO/;
const assertOneHeld = () =>
  Story.projection(bot, ({ runs }) =>
    assert.deepEqual(
      runs.flatMap(({ status, queueHeld }) => (status === "queued" ? [queueHeld === true] : [])),
      [true],
    ),
  );
const agentUsesTheQueue = (act: "sends it now" | "sends it into the turn" | "resumes the queue") =>
  Story.perform(
    `an agent ${act}`,
    Effect.gen(function* () {
      const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { runs } = yield* getThreadProjection(bot);
      const queued = runs.find(({ status }) => status === "queued")!;
      const common = {
        threadId: bot,
        commandId: CommandId.make(`command:agent:${act}`),
        nukoBy: "agent" as const,
      };
      yield* act === "resumes the queue"
        ? dispatch({ ...common, type: "queue.resume" })
        : act === "sends it now"
          ? dispatch({ ...common, type: "queued-run.start", runId: queued.id })
          : Effect.flip(
              dispatch({
                ...common,
                type: "queued-message.promote-to-steer",
                queuedRunId: queued.id,
                targetRunId: runs[0]!.id,
              }),
            ).pipe(Effect.asVoid);
    }),
  );

// Regression for #0
describe("what the owner's Stop holds", () => {
  it.effect.each(["sends it now", "sends it into the turn", "resumes the queue"] as const)(
    "#0 stays held when an agent %s, and goes on with the owner's next word",
    (act) =>
      ownerStory(
        act,
        { openEnded: true },
        ownerWorks,
        ownerWrites(POSTER),
        joinsUnread(poster),
        ownerStops,
        theTurnStops,
        later,
        agentUsesTheQueue(act),
        Story.advance("1 hour"),
        assertOneHeld(),
        ownerWrites("Go on"),
        starts(poster),
      ),
  );
});

// Regression for #0
describe("a message that the agent reports as dropped when its turn ends", () => {
  it.effect.each([
    { order: "before", steps: [receipt(two, "cancelled"), fails] },
    { order: "after", steps: [fails, receipt(two, "cancelled")] },
  ])("#0 waits once when that report comes $order the end", ({ order, steps }) =>
    story(
      `dropped ${order}`,
      {},
      othersTurnRuns,
      threadSend("TWO", "steer"),
      joinsUnread(two),
      steps,
      later,
      assertWaits("TWO"),
      Story.advance("1 minute"),
      starts(two),
      done,
      assertWaits(),
    ),
  );
});

const fromBeforeTheCore = Story.perform(
  "the rows were written before the core decided",
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(
        json_remove(payload_json, '$.nukoInLine', '$.nukoHeldBy'),
        '$.queueHeld', json('true'))
      WHERE thread_id = ${bot} AND status = 'queued'
    `,
  ),
);

// Regression for #0
describe("a line that was stored before the core decided", () => {
  it.effect(
    "#0 lets the next completed turn send on what others wrote, not the owner's words",
    () =>
      story(
        "old-holds",
        {},
        ownerWorks,
        messagesBot(other, bot, "TWO", QUEUE, false),
        Story.when(Thread.queue(bot, POSTER)),
        fromBeforeTheCore,
        done,
        starts(two),
        done,
        Story.advance("1 hour"),
        assertWaits(POSTER),
        crashes,
        assertOneHeld(),
        ownerWrites("Go on"),
        starts(poster),
        Story.call(Provider.steerTurn, { threadId: bot, text: /Go on/ }),
      ),
  );
});
