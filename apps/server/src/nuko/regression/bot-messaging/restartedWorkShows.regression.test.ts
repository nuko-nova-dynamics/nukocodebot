import { assert, beforeEach, describe, it } from "@effect/vitest";
import { derive } from "@t3tools/provider-core/server/IdAllocator";

import { backgroundWorkEnds } from "../../../../testkit/days/server.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";
import {
  answers,
  assertOwnerSees,
  assertStaysPrivate,
  createsBots,
  messagesBot,
  ownerStarts,
  QUEUE,
  routineStarts,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const otherBot = Thread.ref("bot-studio");
const JOB = "price list export";
const NOTE = /background work was cancelled before it finished/;
const LIST = /stopped these background commands before they finished/;

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Exclude<Steps, ReadonlyArray<unknown>>> =>
  (Array.isArray(steps) ? steps.flatMap(flat) : [steps]) as never;
const story = (name: string, turnsAreResumed: boolean, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true, continueThreadsAfterServerUpdate: turnsAreResumed })(
    ...flat([createsBots(bot, otherBot), ...steps]),
  );

const worksFor = (...turns: ReadonlyArray<number | undefined>) =>
  Story.emit(
    Provider.backgroundTasks(
      bot,
      turns.map((turn, index) => ({
        taskId: `job-${turn}-${index}`,
        kind: "command",
        description: JOB,
        awaited: true,
        ...(turn === undefined ? {} : { runId: derive.run({ threadId: bot, ordinal: turn }) }),
      })),
    ),
  );
const startsWork = (turn: number) => worksFor(turn);
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const startsItAgain = (turn: number, told = NOTE) => [
  Story.turnStarts(bot, told),
  startsWork(turn),
  answers(bot, "I started it again."),
  assertStaysPrivate(bot, "I started it again."),
];
const itsResultComes = (turn: number) => [
  Story.emit(Provider.backgroundTasks(bot, [])),
  backgroundWorkEnds(bot, derive.run({ threadId: bot, ordinal: turn }), "The export is done"),
  Story.turnStarts(bot, /The export is done/),
  answers(bot, "The price list is ready."),
];
const ownersWorkRuns = [
  ownerStarts(bot, "Export the price list"),
  startsWork(1),
  answers(bot, "It is running."),
];

beforeEach(resetMemoryControlStoreForTest);

// Regression for d28a96b920
describe("the result of the owner's work that a Bot started again after a restart", () => {
  it.effect.each([
    { when: "the Bot was idle", resumed: true, meanwhile: [], told: NOTE, turn: 2 },
    {
      when: "a routine's turn goes on",
      resumed: true,
      meanwhile: [routineStarts(bot, "Check the calendar")],
      told: NOTE,
      turn: 3,
    },
    { when: "no turn is resumed", resumed: false, meanwhile: [], told: LIST, turn: 2 },
  ])("d28a96b920 shows to the owner when $when", ({ when, resumed, meanwhile, told, turn }) =>
    story(
      when,
      resumed,
      ownersWorkRuns,
      meanwhile,
      restarts,
      startsItAgain(turn, told),
      itsResultComes(turn),
      assertOwnerSees(bot, "The price list is ready."),
      Story.projection(bot, ({ runs }) => assert.strictEqual(runs.at(-1)!.nukoVisibility, "owner")),
    ),
  );

  it.effect("d28a96b920 shows to the owner after a second restart too", () =>
    story(
      "two restarts",
      true,
      ownersWorkRuns,
      restarts,
      startsItAgain(2),
      restarts,
      startsItAgain(3),
      itsResultComes(3),
      assertOwnerSees(bot, "The price list is ready."),
    ),
  );

  it.effect(
    "d28a96b920 is asked for again when a second restart cuts the turn that started it",
    () =>
      story(
        "second restart in that turn",
        true,
        ownersWorkRuns,
        routineStarts(bot, "Check the calendar"),
        restarts,
        Story.turnStarts(bot, NOTE),
        startsWork(3),
        restarts,
        Story.turnStarts(bot, /start it again or tell .+ in one sentence with send_to_user/),
        startsWork(4),
        answers(bot, "I started it again."),
        itsResultComes(4),
        assertOwnerSees(bot, "The price list is ready."),
      ),
  );

  it.effect.each([
    { whose: "a routine's work", routines: 2 },
    { whose: "work that names no turn", routines: undefined },
  ])("d28a96b920 shows only the closing text when $whose was stopped too", ({ whose, routines }) =>
    story(
      `the owner's work and ${whose}`,
      true,
      ownersWorkRuns,
      routineStarts(bot, "Clean the calendar"),
      worksFor(1, routines),
      answers(bot, "I clean it."),
      restarts,
      Story.turnStarts(bot, NOTE),
      worksFor(3, 3),
      restarts,
      Story.turnStarts(bot, NOTE),
      worksFor(4, 4),
      answers(bot, "I started both again."),
      assertStaysPrivate(bot, "I started both again."),
      itsResultComes(4),
      assertOwnerSees(bot, "The price list is ready."),
      Story.projection(bot, ({ runs }) =>
        assert.strictEqual(runs.at(-1)!.nukoVisibility, "owner_final_only"),
      ),
    ),
  );

  it.effect.each([
    { who: "a routine", begins: [routineStarts(bot, "Export the price list")], hears: [] },
    {
      who: "another Bot",
      begins: [
        routineStarts(otherBot, "Plan the fair"),
        messagesBot(otherBot, bot, "Export the price list, please?", QUEUE, true),
        Story.turnStarts(bot, /Export the price list/),
        answers(otherBot, "I asked for the list."),
      ],
      hears: [Story.turnStarts(otherBot, /It is running/), answers(otherBot, "Good.")],
    },
  ])("d28a96b920 stays private when $who had started the work", ({ who, begins, hears }) =>
    story(
      `work of ${who}`,
      true,
      begins,
      startsWork(1),
      answers(bot, "It is running."),
      hears,
      restarts,
      startsItAgain(2),
      itsResultComes(2),
      assertStaysPrivate(bot, "The price list is ready."),
      Story.projection(bot, ({ runs }) =>
        assert.isTrue(runs.every(({ nukoOwnerWaits }) => nukoOwnerWaits !== true)),
      ),
    ),
  );
});
