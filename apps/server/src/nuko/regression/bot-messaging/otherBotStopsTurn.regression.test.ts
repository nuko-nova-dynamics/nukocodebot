import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { type Step, steerTaken } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { NUKO_AGENT_FORCE_STOP_REASON } from "../../ownerRunsNext.ts";
import {
  answers,
  createsBots,
  forceStops,
  linkedTurnEnds,
  messagesBot,
  ownerStarts,
  QUEUE,
  stopsBot,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");
const QUESTION = "Which hall is free?";
const ANSWERED_AT = "2026-01-01T00:00:00.000Z";

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (
  name: string,
  { core }: { readonly core?: boolean },
  ...steps: ReadonlyArray<Nested>
) =>
  Story.make({
    name,
    ...(core === undefined ? {} : { settings: { nukoCoreDecidesBotTurns: core } }),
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
const answered = [
  Story.turnStarts(bot, /Which hall is free[^]*another agent stopped your turn/),
  answers(bot, "The big one."),
  later,
];
const assertAtRest = Story.projection(bot, ({ runs }) => {
  assert.notInclude(
    runs.map(({ status }) => status),
    "running",
  );
  assert.isFalse(runs.some(({ status, queueHeld }) => status === "queued" && queueHeld !== true));
});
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

type Case = { readonly when: string; readonly steps: Nested };

// Regression for edf89e2638
describe("a turn with the owner's message that another Bot stops", () => {
  // Regression for 2613e49d34
  describe.each([{ core: true }, { core: false }])("with the core on: $core", ({ core }) => {
    it.effect.each([
      { when: "the owner started it", steps: [ownerStarts(bot, QUESTION), anotherBotStops] },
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
        when: "the Bot had only said what it would do",
        steps: [
          ownerStarts(bot, QUESTION),
          Story.emit(Provider.assistantMessage(bot, "I'll look.", { phase: "commentary" })),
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
        ],
      },
      {
        when: "the agent forces the stop",
        steps: [ownerStarts(bot, QUESTION), forceStops(bot, NUKO_AGENT_FORCE_STOP_REASON), later],
      },
      {
        when: "the agent stops the whole thread",
        steps: [ownerStarts(bot, QUESTION), stopsBot(other, bot, "the thread"), turnEnds],
      },
    ] as ReadonlyArray<Case>)(
      "2613e49d34 the Bot gets that message again and answers, when $when",
      ({ when, steps }) =>
        story(`${when}, core ${core}`, { core }, steps, answered, assertNotices(0)),
    );

    it.effect("2613e49d34 a skill the owner started comes back with the same warning", () =>
      story(
        `a skill, core ${core}`,
        { core },
        ownerStarts(bot, "$file-pr for the menu page"),
        anotherBotStops,
        Story.turnStarts(bot, /^\$file-pr for the menu page\n\n.*another agent stopped your turn/),
        answers(bot, "It is open."),
        later,
        assertNotices(0),
      ),
    );

    it.effect("2613e49d34 what the owner wrote first is answered first", () =>
      story(
        `a newer message waits, core ${core}`,
        { core },
        ownerStarts(bot, QUESTION),
        Story.when(Thread.queue(bot, "And the garden?")),
        anotherBotStops,
        Story.turnStarts(bot, /Which hall is free/),
        answers(bot, "The big one."),
        Story.turnStarts(bot, /And the garden/),
        answers(bot, "Free too."),
        later,
        assertNotices(0),
      ),
    );

    it.effect("2613e49d34 a second stop by an agent does not end it either", () =>
      story(
        `stopped twice, core ${core}`,
        { core },
        ownerStarts(bot, QUESTION),
        anotherBotStops,
        Story.turnStarts(bot, /Which hall is free/),
        stopsBot(other, bot, "the turn", "again"),
        turnEnds,
        answered,
        assertNotices(0),
      ),
    );

    it.effect("2613e49d34 a card answer that had a turn of its own gets one again", () =>
      story(
        `its own turn, core ${core}`,
        { core },
        Story.perform(
          "the owner answers a card",
          Effect.gen(function* () {
            const { dispatch } = yield* ThreadManagementService.ThreadManagementService;
            yield* dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("command:card-answer"),
              messageId: MessageId.make("card-answer"),
              threadId: bot,
              text: QUESTION,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
              freshContext: true,
              explicitQueue: true,
              nukoOwnTurnFrom: ANSWERED_AT,
            });
          }),
        ),
        Story.turnStarts(bot, /Which hall is free/),
        anotherBotStops,
        Story.projection(bot, ({ runs }) =>
          assert.deepEqual(
            runs.map(({ nukoOwnTurnFrom, freshContext }) => [nukoOwnTurnFrom, freshContext]),
            [
              [ANSWERED_AT, true],
              [ANSWERED_AT, undefined],
            ],
          ),
        ),
        answered,
        assertNotices(0),
      ),
    );

    it.effect("2613e49d34 one that never reached the Bot comes back as it was", () =>
      story(
        `stopped while it starts, core ${core}`,
        { core },
        Story.when(Thread.send(bot, QUESTION, { freshContext: true })),
        Story.call(Provider.startTurn, { threadId: bot }),
        stopsBot(other, bot),
        later,
        Story.turnStarts(bot, /^Which hall is free\?(?![^]*another agent stopped)/),
        Story.projection(bot, ({ runs, messages }) => {
          assert.deepEqual(
            runs.map(({ freshContext }) => freshContext),
            [true, true],
          );
          assert.isUndefined(messages.find(({ text }) => text === QUESTION)?.nukoCutsByAgents);
        }),
        answers(bot, "The big one."),
        later,
        assertNotices(0),
      ),
    );

    it.effect("2613e49d34 it comes back three times, then the owner is told", () =>
      story(
        `stopped in a loop, core ${core}`,
        { core },
        ownerStarts(bot, QUESTION),
        ["first", "second", "third"].map((time) => [
          stopsBot(other, bot, "the turn", time),
          turnEnds,
          Story.turnStarts(bot, /Which hall is free/),
        ]),
        assertNotices(0),
        stopsBot(other, bot, "the turn", "fourth"),
        turnEnds,
        assertAtRest,
        assertNotices(1),
      ),
    );

    it.effect("2613e49d34 the owner's Stop ends the turn that brought it back", () =>
      story(
        `the owner stops it then, core ${core}`,
        { core },
        ownerStarts(bot, QUESTION),
        anotherBotStops,
        Story.turnStarts(bot, /Which hall is free/),
        Story.when(Thread.stop(bot)),
        turnEnds,
        assertAtRest,
        assertNotices(0),
      ),
    );

    it.effect("2613e49d34 the owner's forced Stop ends a turn that an agent could not stop", () =>
      story(
        `the owner forces it, core ${core}`,
        { core },
        ownerStarts(bot, QUESTION),
        stopsBot(other, bot),
        Story.call(Provider.interruptTurn, { threadId: bot }),
        forceStops(bot),
        later,
        assertAtRest,
        assertNotices(0),
      ),
    );

    it.effect("2613e49d34 the owner's Stop also counts right after an agent's", () =>
      story(
        `both stop it, core ${core}`,
        { core },
        ownerStarts(bot, QUESTION),
        stopsBot(other, bot),
        Story.when(Thread.stop(bot)),
        turnEnds,
        assertAtRest,
        assertNotices(0),
      ),
    );
  });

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
    ({ when, steps }) => story(when, {}, steps, assertNotices(0)),
  );
});
