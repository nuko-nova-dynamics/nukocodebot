import { assert, describe, it } from "@effect/vitest";

import { type Step, steerTaken } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import {
  answers,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerStarts,
  QUEUE,
  stopsBot,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");
const QUESTION = "Which hall is free?";

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    continueThreadsAfterServerUpdate: true,
    providers: {
      codex: {
        reportsSteerAcceptance: true,
        capabilities: { turns: { supportsSteeringByInterruptRestart: false } },
      },
    },
  })(...flat([createsBots(bot, other), steps]));

const anotherBotAsks = [
  linkedTurnEnds(other, "OTHER_DONE"),
  Story.turnStarts(other, /OTHER_DONE/),
  messagesBot(other, bot, "Plan the opening", QUEUE),
  Story.turnStarts(bot, /Plan the opening/),
];
const later = Story.advance("1 minute");
const crashes = [Story.reconcile("startup", { abortInFlightCalls: true }), later];
const turnEnds = [
  Story.call(Provider.interruptTurn, { threadId: bot }),
  Story.succeed(Provider.interruptTurn),
  Story.emit(Provider.turnInterrupted(bot)),
  later,
];
const anotherBotStops = [stopsBot(other, bot), turnEnds];
const assertNotices = (count: number) =>
  Story.projection(bot, ({ turnItems }) => {
    const shown = turnItems.flatMap((item) =>
      item.type === "system_notice" && item.nukoBotTool === true ? [item.message] : [],
    );
    assert.lengthOf(shown, count);
    for (const message of shown) {
      assert.include(message, "another Bot or worker stopped this turn");
      assert.include(message, QUESTION);
    }
  });

// Regression for edf89e2638
describe("a turn with the owner's message that another Bot stops", () => {
  it.effect.each([
    {
      when: "the owner started it",
      steps: [ownerStarts(bot, QUESTION), anotherBotStops, crashes, crashes],
    },
    {
      when: "the owner joined it",
      steps: [
        anotherBotAsks,
        Story.when(Thread.send(bot, QUESTION, { deliveryIntent: "auto" })),
        steerTaken(bot),
        anotherBotStops,
      ],
    },
    {
      when: "the server restarts before the agent stopped",
      steps: [
        ownerStarts(bot, QUESTION),
        stopsBot(other, bot),
        Story.call(Provider.interruptTurn, { threadId: bot }),
        crashes,
        crashes,
      ],
    },
  ] as ReadonlyArray<{ readonly when: string; readonly steps: Nested }>)(
    "edf89e2638 shows that message as open, once, when $when",
    ({ when, steps }) => story(when, steps, assertNotices(1)),
  );

  it.effect.each([
    {
      when: "the owner stops it",
      steps: [ownerStarts(bot, QUESTION), Story.when(Thread.stop(bot)), turnEnds],
    },
    {
      when: "the owner's next message replaces it",
      steps: [
        ownerStarts(bot, QUESTION),
        Story.when(Thread.restart(bot, "Only the big halls")),
        turnEnds,
        Story.turnStarts(bot, /Only the big halls/),
      ],
    },
    {
      when: "the Bot had answered",
      steps: [
        ownerStarts(bot, QUESTION),
        Story.emit(Provider.assistantMessage(bot, "The big one.", { phase: "final_answer" })),
        anotherBotStops,
      ],
    },
    {
      when: "the agent had not read it, so it runs next",
      steps: [
        anotherBotAsks,
        Story.when(Thread.send(bot, QUESTION, { deliveryIntent: "auto" })),
        Story.call(Provider.steerTurn, { threadId: bot }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(bot, { status: "pending" })),
        anotherBotStops,
        Story.turnStarts(bot, /Which hall is free/),
        answers(bot, "The big one."),
        later,
      ],
    },
  ] as ReadonlyArray<{ readonly when: string; readonly steps: Nested }>)(
    "edf89e2638 shows nothing when $when",
    ({ when, steps }) => story(when, steps, assertNotices(0)),
  );
});
