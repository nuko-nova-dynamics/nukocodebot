import { assert, beforeEach, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { derive } from "@t3tools/provider-core/server/IdAllocator";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";
import {
  answers,
  assertStaysPrivate,
  backgroundWorkReports,
  createsBots,
  ownerJoins,
  ownerStarts,
  routineStarts,
  savedBeforeTheUpdate,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const worker = Thread.ref("worker");
const JOB = "price list export";
const NOTICE = "Background work stopped before it finished";

const story = (name: string, ...steps: ReadonlyArray<Steps | ReadonlyArray<Steps>>) =>
  Story.make({ name, openEnded: true, continueThreadsAfterServerUpdate: true })(...steps.flat());

const startsWork = (turn: number, thread: ThreadId = bot): Steps =>
  Story.emit(
    Provider.backgroundTasks(thread, [
      {
        taskId: "job",
        kind: "command",
        description: JOB,
        awaited: true,
        runId: derive.run({ threadId: thread, ordinal: turn }),
      },
    ]),
  );
const startsCommand = Story.emit(
  Provider.turnItem(bot, {
    id: "export",
    type: "command_execution",
    status: "running",
    input: JOB,
  }),
);
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const goesOn = Story.turnStarts(bot, /background work was cancelled before it finished/);
const assertChatSays = (...notices: ReadonlyArray<string>): Steps =>
  Story.projection(bot, ({ turnItems }) =>
    assert.deepEqual(
      turnItems.flatMap((item) =>
        item.type === "system_notice" && item.nukoBotTool === true && item.title === NOTICE
          ? [item.message]
          : [],
      ),
      notices,
    ),
  );
const STOPPED = `T3 Code restarted and stopped:\n- shell: ${JOB} (id job)`;

beforeEach(resetMemoryControlStoreForTest);

// Regression for e8d8d3fd00
describe("background work a restart stopped", () => {
  it.effect("e8d8d3fd00 shows once in his chat when a private turn hears of it", () =>
    story(
      "private-turn-hears",
      createsBots(bot),
      ownerStarts(bot, "Export the price list"),
      startsWork(1),
      answers(bot, "It is running."),
      routineStarts(bot, "Check the calendar"),
      restarts,
      goesOn,
      answers(bot, "Calendar checked."),
      assertChatSays(STOPPED),
      assertStaysPrivate(bot, "Calendar checked."),
      restarts,
      Story.advance("1 minute"),
      assertChatSays(STOPPED),
    ),
  );

  it.effect("e8d8d3fd00 shows once when the turn that started it was already over", () =>
    story(
      "only-a-note",
      createsBots(bot),
      ownerStarts(bot, "Export the price list"),
      startsWork(1),
      answers(bot, "It is running."),
      restarts,
      goesOn,
      answers(bot, "Noted."),
      assertChatSays(STOPPED),
    ),
  );

  it.effect("e8d8d3fd00 adds nothing when the turn that goes on is his", () =>
    story(
      "his-turn-goes-on",
      createsBots(bot),
      ownerStarts(bot, "Export the price list"),
      startsWork(1),
      restarts,
      goesOn,
      answers(bot, "I started it again."),
      assertChatSays(),
    ),
  );

  it.effect("e8d8d3fd00 adds nothing for work a routine started", () =>
    story(
      "work-of-a-routine",
      createsBots(bot),
      ownerStarts(bot, "Good morning"),
      answers(bot, "Good morning."),
      routineStarts(bot, "Export the price list"),
      startsWork(2),
      restarts,
      goesOn,
      answers(bot, "Exported."),
      assertChatSays(),
    ),
  );

  it.effect.each([
    { said: "in the same message", before: [], asks: "Off the record: export the price list" },
    {
      said: "within the hour before",
      before: [...ownerStarts(bot, "Off the record: a surprise"), ...answers(bot, "Understood.")],
      asks: "Export the price list",
    },
  ])("e8d8d3fd00 never names work he asked for off the record $said", ({ said, before, asks }) =>
    story(
      `off-the-record-${said.replaceAll(" ", "-")}`,
      createsBots(bot),
      before,
      ownerStarts(bot, asks),
      startsWork(before.length === 0 ? 1 : 2),
      answers(bot, "It is running."),
      restarts,
      goesOn,
      answers(bot, "Noted."),
      assertChatSays("T3 Code restarted and stopped:\n- shell: off the record"),
    ),
  );

  it.effect("e8d8d3fd00 never names it when the hour off the record ended during the turn", () =>
    story(
      "off-the-record-hour-ends",
      createsBots(bot),
      ownerStarts(bot, "Off the record: a surprise"),
      answers(bot, "Understood."),
      Story.advance("50 minutes"),
      ownerStarts(bot, "Export the price list"),
      Story.advance("20 minutes"),
      restarts,
      Story.turnStarts(bot, /Continue where you left off/),
      startsWork(3),
      answers(bot, "It is running."),
      restarts,
      goesOn,
      answers(bot, "Noted."),
      assertChatSays("T3 Code restarted and stopped:\n- shell: off the record"),
    ),
  );

  it.effect.each([
    { when: "before he joined", before: startsCommand, after: [], told: [] },
    {
      when: "after he joined",
      before: [],
      after: startsCommand,
      told: [`T3 Code restarted and stopped:\n- shell: ${JOB}`],
    },
  ])(
    "e8d8d3fd00 in a routine he joined, tells of work started $when: $told.length",
    ({ when, before, after, told }) =>
      story(
        `routine-${when.replaceAll(" ", "-")}`,
        createsBots(bot),
        routineStarts(bot, "Check the calendar"),
        before,
        ownerJoins(bot, "Anything today?"),
        after,
        answers(bot, "Nothing today."),
        restarts,
        assertChatSays(...told),
      ),
  );

  it.effect.each([
    { when: "unless he wrote in it", joins: [], told: [] },
    {
      when: "once he wrote in it",
      joins: ownerJoins(bot, "Anything today?"),
      told: [`T3 Code restarted and stopped:\n- shell: ${JOB}`],
    },
  ])(
    "e8d8d3fd00 never names work of a turn that also reports private work, $when: $told.length",
    ({ when, joins, told }) =>
      story(
        `mixed-turn-${when.replaceAll(" ", "-")}`,
        createsBots(bot),
        ownerStarts(bot, "Compare the two funds"),
        answers(bot, "It is running."),
        routineStarts(bot, "Check the mail"),
        answers(bot, "Mail check is running."),
        backgroundWorkReports(bot, ["It is running.", "Mail check is running."], "both are done"),
        Story.turnStarts(bot, /both are done/),
        joins,
        startsCommand,
        answers(bot, "The first fund is better."),
        restarts,
        assertChatSays(...told),
      ),
  );

  it.effect("e8d8d3fd00 says nothing when an older server did not record what he could see", () =>
    story(
      "older-server",
      createsBots(bot),
      routineStarts(bot, "Check the calendar"),
      startsWork(1),
      ownerJoins(bot, "Anything today?"),
      answers(bot, "Nothing today."),
      savedBeforeTheUpdate(bot),
      restarts,
      goesOn,
      answers(bot, "Noted."),
      assertChatSays(),
    ),
  );

  it.effect("e8d8d3fd00 leaves a worker's thread as it was", () =>
    story(
      "a-worker",
      Story.when(Thread.create(worker, { title: "Worker" })),
      Story.when(Thread.send(worker, "Export the price list")),
      Story.turnStarts(worker),
      startsWork(1, worker),
      answers(worker, "It is running."),
      restarts,
      Story.projection(worker, ({ turnItems }) =>
        assert.isFalse(
          turnItems.some((item) => item.type === "system_notice" && item.nukoBotTool === true),
        ),
      ),
    ),
  );
});
