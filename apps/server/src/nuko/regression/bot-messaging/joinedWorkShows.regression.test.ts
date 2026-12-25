import { assert, describe, it } from "@effect/vitest";
import { botChatRunIds, botShownTextIds } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";

import { type Step, steerTaken } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import {
  answers,
  assertOwnerSees,
  assertSearchMisses,
  assertStaysPrivate,
  backgroundWorkReports,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerStarts,
  QUEUE,
  routineStarts,
  shown,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");
const OWNERS_WORK = "Render the poster";
const ROUTINE = "Check the prices";
const QUESTION = "Which hall is free?";
const REPORT = "The poster is rendered";
const FOR_THE_OTHER_BOT = "The big hall is free on Friday.";
const STILL_PRIVATE = "Now I look at the poster.";
const ANSWER = "The poster is ready, and the big hall is free.";

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, core: boolean, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name: `${name}, core ${core}`,
    openEnded: true,
    continueThreadsAfterServerUpdate: true,
    settings: { nukoCoreDecidesBotTurns: core },
    providers: { codex: { reportsSteerAcceptance: true } },
  })(...flat([createsBots(bot, other), steps]));

const otherBotAsks = [
  linkedTurnEnds(other, "OTHER_DONE"),
  Story.turnStarts(other, /OTHER_DONE/),
  messagesBot(other, bot, QUESTION, QUEUE, true),
  Story.turnStarts(bot, /Which hall is free/),
];
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
  Story.turnStarts(bot, /Continue where you left off/),
];

const assertTextStaysPrivate = (text: string): Steps =>
  Story.perform(
    `no place shows "${text}"`,
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* store.getThreadProjection(bot);
      const texts = projection.turnItems.filter((item) => item.type === "assistant_message");
      const visible = botShownTextIds(texts, {
        activeRunId: null,
        chatRunIds: botChatRunIds(projection),
      });
      assert.deepStrictEqual(
        texts.filter(({ id }) => visible.has(id)).filter((item) => item.text === text),
        [],
      );
      assert.notMatch(yield* shown(bot, text), /notification|preview/);
    }),
  );

const none: Nested = [];
const reportIsRead = (joins: boolean): Nested =>
  joins
    ? [
        Story.emit(Provider.assistantMessage(bot, FOR_THE_OTHER_BOT)),
        steerTaken(bot),
        assertSearchMisses(bot, FOR_THE_OTHER_BOT),
        Story.emit(Provider.assistantMessage(bot, STILL_PRIVATE)),
        assertSearchMisses(bot, STILL_PRIVATE),
        answers(bot, ANSWER),
      ]
    : [
        answers(bot, FOR_THE_OTHER_BOT),
        Story.turnStarts(bot, /The poster is rendered|Background/),
        answers(bot, ANSWER),
      ];

// Regression for #572
describe.each([{ core: true }, { core: false }])(
  "a private turn during which background work reports, core on: $core",
  ({ core }) => {
    describe.each([
      { restart: "after a restart", restarted: restarts },
      { restart: "without a restart", restarted: none },
    ] as ReadonlyArray<{ readonly restart: string; readonly restarted: Nested }>)(
      "$restart",
      ({ restart, restarted }) => {
        it.effect("#572 shows the owner only the answer when the owner had started the work", () =>
          story(
            `the owner's work ${restart}`,
            core,
            ownerStarts(bot, OWNERS_WORK),
            answers(bot, "I started it."),
            otherBotAsks,
            backgroundWorkReports(bot, OWNERS_WORK, REPORT),
            restarted,
            reportIsRead(core && restarted !== none),
            assertOwnerSees(bot, ANSWER),
            assertTextStaysPrivate(FOR_THE_OTHER_BOT),
            assertSearchMisses(bot, FOR_THE_OTHER_BOT),
          ),
        );

        it.effect("#572 stays private when a routine had started the work", () =>
          story(
            `a routine's work ${restart}`,
            core,
            routineStarts(bot, ROUTINE),
            answers(bot, "I started it."),
            otherBotAsks,
            backgroundWorkReports(bot, ROUTINE, REPORT),
            restarted,
            reportIsRead(core && restarted !== none),
            assertStaysPrivate(bot, ANSWER),
            assertStaysPrivate(bot, FOR_THE_OTHER_BOT),
          ),
        );
      },
    );

    it.effect("#572 stays private when the turn ends before the Bot had read the report", () =>
      story(
        "a report nobody read",
        core,
        ownerStarts(bot, OWNERS_WORK),
        answers(bot, "I started it."),
        otherBotAsks,
        backgroundWorkReports(bot, OWNERS_WORK, REPORT),
        restarts,
        core
          ? [Story.call(Provider.steerTurn, { threadId: bot }), Story.succeed(Provider.steerTurn)]
          : [],
        answers(bot, FOR_THE_OTHER_BOT),
        assertStaysPrivate(bot, FOR_THE_OTHER_BOT),
        Story.turnStarts(bot, /The poster is rendered|Background/),
        answers(bot, ANSWER),
        assertOwnerSees(bot, ANSWER),
        assertStaysPrivate(bot, FOR_THE_OTHER_BOT),
      ),
    );

    it.effect("#572 keeps the answer to another Bot's question private without a report", () =>
      story(
        "only the question",
        core,
        ownerStarts(bot, OWNERS_WORK),
        answers(bot, "I started it."),
        otherBotAsks,
        restarts,
        answers(bot, FOR_THE_OTHER_BOT),
        assertStaysPrivate(bot, FOR_THE_OTHER_BOT),
      ),
    );
  },
);
