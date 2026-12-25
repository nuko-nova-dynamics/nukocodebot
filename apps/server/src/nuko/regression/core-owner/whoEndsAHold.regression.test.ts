import { assert, describe, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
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
  joins,
  joinsUnread,
  later,
  other,
  othersTurnRuns,
  ownerAnswersACard,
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

// Regression for c596b6fa5e3
describe("what the owner's Stop holds", () => {
  it.effect.each(["sends it now", "sends it into the turn", "resumes the queue"] as const)(
    "c596b6fa5e3 stays held when an agent %s, and goes on with the owner's next word",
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

const queueCommand = (
  label: string,
  build: (
    line: ReadonlyArray<OrchestrationV2Run>,
  ) => { readonly refused: boolean } & Pick<
    Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    "runId" | "beforeRunId"
  >,
) =>
  Story.perform(
    label,
    Effect.gen(function* () {
      const { dispatch, getThreadProjection } = yield* Orchestrator.OrchestratorV2;
      const { runs } = yield* getThreadProjection(bot);
      const { refused, ...move } = build(runs.filter(({ status }) => status === "queued"));
      const moves = dispatch({
        ...move,
        type: "queued-run.reorder",
        commandId: CommandId.make(`command:agent:${label}`),
        threadId: bot,
        nukoBy: "agent",
      });
      if (refused) yield* Effect.flip(moves);
      else yield* moves;
    }),
  );
const ownerResumes = Story.perform(
  "the owner resumes the queue, always with the same command",
  Effect.gen(function* () {
    const { dispatch } = yield* Orchestrator.OrchestratorV2;
    yield* dispatch({
      type: "queue.resume",
      commandId: CommandId.make("command:owner:resumes"),
      threadId: bot,
    });
  }),
);

// Regression for c596b6fa5e3
describe("what the owner's Stop holds, while another Bot's turn runs", () => {
  it.effect("c596b6fa5e3 is free again when the owner's next word joins that turn", () =>
    story(
      "next-word-joins",
      {},
      ownerWorks,
      Story.when(Thread.queue(bot, POSTER)),
      ownerStops,
      theTurnStops,
      later,
      messagesBot(other, bot, "TWO", QUEUE, false),
      starts(two),
      later,
      ownerWrites("Go on"),
      joins(/Go on/),
      done,
      starts(poster),
      done,
      assertWaits(),
    ),
  );
});

const ownerResumesTwice = Story.perform(
  "the owner resumes, and the app sends it again",
  Effect.gen(function* () {
    const { dispatch } = yield* Orchestrator.OrchestratorV2;
    yield* dispatch({
      type: "queue.resume",
      commandId: CommandId.make("command:owner:resumes"),
      threadId: bot,
    });
    const { storedEvents } = yield* dispatch({
      type: "queue.resume",
      commandId: CommandId.make("command:owner:resumes"),
      threadId: bot,
    });
    assert.isTrue(
      storedEvents.some(
        ({ event }) => event.type === "run.updated" && event.payload.queueHeld === false,
      ),
    );
  }),
);

const posterIsHeld = [
  ownerWorks,
  ownerWrites(POSTER),
  joinsUnread(poster),
  ownerStops,
  theTurnStops,
  later,
];
const whatTheyTypeFreesIt = [
  ownerWrites("Go on"),
  starts(poster),
  joins(/Go on/),
  done,
  assertWaits(),
];

// Regression for c596b6fa5e3
describe("a card answer while the owner's Stop holds an older message", () => {
  it.effect("c596b6fa5e3 joins a running turn, and the rest waits for what they type", () =>
    story(
      "card-joins-beside-a-hold",
      {},
      posterIsHeld,
      messagesBot(other, bot, "TWO", QUEUE, false),
      starts(two),
      later,
      ownerAnswersACard,
      joins(/Merge it/),
      done,
      Story.advance("1 hour"),
      assertOneHeld(),
      whatTheyTypeFreesIt,
    ),
  );

  it.effect("c596b6fa5e3 starts an idle Bot, and the rest waits for what they type", () =>
    ownerStory(
      "card-starts-beside-a-hold",
      {},
      posterIsHeld,
      ownerAnswersACard,
      starts(/Merge it/),
      done,
      Story.advance("1 hour"),
      assertOneHeld(),
      whatTheyTypeFreesIt,
    ),
  );

  it.effect("c596b6fa5e3 runs once the Stop has landed when it was given meanwhile", () =>
    ownerStory(
      "card-while-stopping",
      {},
      ownerWorks,
      ownerWrites(POSTER),
      joinsUnread(poster),
      ownerStops,
      later,
      ownerAnswersACard,
      theTurnStops,
      starts(/Merge it/),
      done,
      Story.advance("1 hour"),
      assertOneHeld(),
      whatTheyTypeFreesIt,
    ),
  );
});

// Regression for c596b6fa5e3
describe("a retry of the owner's resume", () => {
  it.effect("c596b6fa5e3 finds what it freed saved with the first try", () =>
    ownerStory(
      "saved-release",
      { openEnded: true },
      ownerWorks,
      ownerWrites(POSTER),
      joinsUnread(poster),
      ownerStops,
      theTurnStops,
      later,
      ownerResumesTwice,
      starts(poster),
      assertWaits(),
    ),
  );

  it.effect("c596b6fa5e3 does not undo a newer Stop", () =>
    ownerStory(
      "late-retry",
      { openEnded: true },
      ownerWorks,
      ownerWrites(POSTER),
      joinsUnread(poster),
      ownerStops,
      theTurnStops,
      later,
      ownerResumes,
      starts(poster),
      later,
      ownerWrites("And the header?"),
      joinsUnread(/And the header/),
      ownerStops,
      theTurnStops,
      later,
      ownerResumes,
      Story.advance("1 hour"),
      assertOneHeld(),
    ),
  );
});

// Regression for c596b6fa5e3
describe("an agent that reorders the line", () => {
  it.effect("c596b6fa5e3 moves nothing of the owner's, and nothing past it", () =>
    story(
      "agent-reorders",
      { openEnded: true },
      othersTurnRuns,
      Story.when(Thread.queue(bot, POSTER)),
      messagesBot(other, bot, "TWO", QUEUE, false),
      messagesBot(other, bot, "THREE", QUEUE, false),
      queueCommand("moves TWO first", ([owners, second]) => ({
        refused: true,
        runId: second!.id,
        beforeRunId: owners!.id,
      })),
      queueCommand("moves the owner's last", ([owners]) => ({
        refused: true,
        runId: owners!.id,
        beforeRunId: null,
      })),
      queueCommand("moves THREE before TWO", ([, second, third]) => ({
        refused: false,
        runId: third!.id,
        beforeRunId: second!.id,
      })),
      assertWaits(POSTER, "TWO", "THREE"),
      done,
      starts(poster),
    ),
  );
});

// Regression for c596b6fa5e3
describe("a message that the agent reports as dropped when its turn ends", () => {
  it.effect.each([
    { order: "before", steps: [receipt(two, "cancelled"), fails] },
    { order: "after", steps: [fails, receipt(two, "cancelled")] },
  ])("c596b6fa5e3 waits once when that report comes $order the end", ({ order, steps }) =>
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

// Regression for c596b6fa5e3
describe("a line that was stored before the core decided", () => {
  it.effect(
    "c596b6fa5e3 lets the next completed turn send on what others wrote, not the owner's words",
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
