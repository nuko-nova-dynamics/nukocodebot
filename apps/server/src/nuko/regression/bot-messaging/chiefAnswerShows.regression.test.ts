import { assert, beforeEach, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";
import {
  ensureOpenWorkTable,
  makeOpenWorkStore,
  OPEN_WORK_BY_OWNER,
  OPEN_WORK_NOT_OWNER,
  type OpenWorkOrigin,
} from "../../openWork/openWorkStore.ts";
import { chiefAnswersCard, ownerAnswersCard, postsCard } from "./cards.testkit.ts";
import {
  answers,
  assertNoOwnerAuthority,
  assertOwnerSees,
  assertStaysPrivate,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerJoins,
  ownerStarts,
  QUEUE,
  routineStarts,
} from "./ownerChat.testkit.ts";
import { swapBotDecidesOffTheRecord } from "../../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const guide = Thread.ref("bot-guide");
const chief = Thread.ref("bot-studio");
const hall = Thread.ref("bot-hall");
const painter = ThreadId.make("thread:painter");
const plumber = ThreadId.make("thread:plumber");
const CARD = "Book the hall?";
const answered = /> Book the hall\?.*> A\. Yes/su;
const RESULT = "The hall is booked.";

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { reportsSteerAcceptance: true } },
  })(...flat([createsBots(guide, chief), steps]));

const asksAndEnds: Nested = [postsCard(guide, CARD), answers(guide, "I asked on a card.")];
const chiefAnswers = chiefAnswersCard(guide, chief, CARD);
const booksIt: Nested = [Story.turnStarts(guide, answered), answers(guide, RESULT)];
const joinsTheTurn: Nested = [
  Story.call(Provider.steerTurn, { threadId: guide, text: answered }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(guide, { status: "completed" })),
];
const restarts: Nested = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
  Story.turnStarts(guide, /Continue where you left off/),
];
const worksFor = (
  byOwner: OpenWorkOrigin,
  worker = painter,
  at = "1970-01-01T00:00:00.000Z",
  kind: "assignment" | "followUp" = "assignment",
) =>
  Story.perform(
    `the Bot gives ${worker} work`,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      yield* makeOpenWorkStore(sql).open(
        {
          id: `work:${worker}`,
          botThreadId: guide,
          environmentId: "env:linked-mac",
          threadId: worker,
          runId: null,
          title: "Fix the hall",
          machine: null,
          byOwner,
          at,
        },
        kind,
      );
    }),
  );
const painterEnds: Nested = [
  linkedTurnEnds(guide, "PAINTER_DONE", painter),
  Story.turnStarts(guide, /PAINTER_DONE/),
];
const bothEndAndOneAsks = (worker: ThreadId): Nested => [
  worksFor(OPEN_WORK_BY_OWNER, painter),
  worksFor(OPEN_WORK_NOT_OWNER, plumber),
  routineStarts(guide, "Check the calendar"),
  linkedTurnEnds(guide, "PAINTER_DONE", painter),
  linkedTurnEnds(guide, "PLUMBER_DONE", plumber),
  answers(guide, "Checked."),
  Story.turnStarts(guide, /PAINTER_DONE.*PLUMBER_DONE/su),
  postsCard(guide, CARD, worker),
  answers(guide, "I asked on a card."),
];
const privacyRulesCannotBeRead = Story.perform(
  "a restarted server cannot read the privacy rules",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE nuko_memory_control_rules (unreadable TEXT)`;
    resetMemoryControlStoreForTest();
  }),
);
const laterJobFor = (byOwner: OpenWorkOrigin): Nested => [
  Story.perform(
    "the painter's first job is reported",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE nuko_open_work SET state = 'reported'`;
    }),
  ),
  worksFor(byOwner, painter, undefined, "followUp"),
];
const startNotRecorded = Story.perform(
  "an older server did not record since when the job is his",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE nuko_open_work SET origin_since = NULL`;
  }),
);
const becameHisBeforeTheUpgrade = Story.perform(
  "an older server made the work his",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE nuko_open_work SET by_owner = 1, origin_since = NULL`;
  }),
);
const assertWroteOnce = (text: string) =>
  Story.projection(guide, ({ messages }) =>
    assert.lengthOf(
      messages.filter((message) => message.text === text),
      1,
    ),
  );

beforeEach(resetMemoryControlStoreForTest);

// Regression for f9aa176fcc
describe("the chief answers a card for the owner", () => {
  it.effect.each<readonly [string, Nested]>([
    ["he started the turn that asked", [ownerStarts(guide, "Plan the party"), asksAndEnds]],
    [
      "he joined it before the card",
      [
        routineStarts(guide, "Check the calendar"),
        ownerJoins(guide, "And the party?"),
        asksAndEnds,
      ],
    ],
    [
      "he joined it after the card",
      [
        routineStarts(guide, "Check the calendar"),
        postsCard(guide, CARD),
        ownerJoins(guide, "And the party?"),
        answers(guide, "I asked on a card."),
      ],
    ],
    [
      "a restart cut his turn after the card",
      [
        ownerStarts(guide, "Plan the party"),
        postsCard(guide, CARD),
        restarts,
        answers(guide, "I asked on a card."),
      ],
    ],
    [
      "he only joined after a restart continued the turn that asked",
      [
        routineStarts(guide, "Check the calendar"),
        postsCard(guide, CARD),
        restarts,
        ownerJoins(guide, "And the party?"),
        answers(guide, "I asked on a card."),
      ],
    ],
    [
      "work he ordered led to a card after a restart",
      [worksFor(OPEN_WORK_BY_OWNER), painterEnds, restarts, asksAndEnds],
    ],
    ["work he ordered led to the card", [worksFor(OPEN_WORK_BY_OWNER), painterEnds, asksAndEnds]],
    ["of two workers the one he ordered asked", bothEndAndOneAsks(painter)],
    [
      "a third job he ordered led to the card, after two an older server recorded",
      [
        worksFor(OPEN_WORK_BY_OWNER),
        laterJobFor(OPEN_WORK_BY_OWNER),
        startNotRecorded,
        laterJobFor(OPEN_WORK_BY_OWNER),
        painterEnds,
        asksAndEnds,
      ],
    ],
    [
      "a later job he ordered led to the card",
      [worksFor(OPEN_WORK_NOT_OWNER), laterJobFor(OPEN_WORK_BY_OWNER), painterEnds, asksAndEnds],
    ],
    [
      "a second job he gave the same worker led to the card",
      [worksFor(OPEN_WORK_BY_OWNER), worksFor(OPEN_WORK_BY_OWNER), painterEnds, asksAndEnds],
    ],
  ])("f9aa176fcc the owner sees the result when %s", ([name, asked]) =>
    story(
      name.replaceAll(" ", "-"),
      asked,
      chiefAnswers,
      booksIt,
      assertOwnerSees(guide, RESULT),
      assertWroteOnce(RESULT),
    ),
  );

  it.effect.each<readonly [string, Nested]>([
    ["a routine", [routineStarts(guide, "Check the calendar"), asksAndEnds]],
    [
      "a routine that a restart cut",
      [
        routineStarts(guide, "Check the calendar"),
        postsCard(guide, CARD),
        restarts,
        answers(guide, "I asked on a card."),
      ],
    ],
    [
      "an update about work he did not order",
      [worksFor(OPEN_WORK_NOT_OWNER), painterEnds, asksAndEnds],
    ],
    ["the one of two workers he did not order", bothEndAndOneAsks(plumber)],
    [
      "a later job he did not order, of a worker whose first job was his",
      [worksFor(OPEN_WORK_BY_OWNER), laterJobFor(OPEN_WORK_NOT_OWNER), painterEnds, asksAndEnds],
    ],
    [
      "work he did not order, though its worker got work from him later",
      [
        worksFor(OPEN_WORK_NOT_OWNER),
        painterEnds,
        asksAndEnds,
        worksFor(OPEN_WORK_BY_OWNER, painter, "1970-01-02T00:00:00.000Z"),
      ],
    ],
    [
      "work that became his at a time an older server did not record",
      [worksFor(OPEN_WORK_NOT_OWNER), painterEnds, asksAndEnds, becameHisBeforeTheUpgrade],
    ],
    [
      "an off-the-record hour whose rules can't be read",
      [
        ownerStarts(guide, "Off the record: plan a surprise party"),
        answers(guide, "Understood."),
        ownerStarts(guide, "Which hall is free?"),
        asksAndEnds,
        privacyRulesCannotBeRead,
      ],
    ],
    [
      "a turn he put off the record",
      [ownerStarts(guide, "Off the record: plan a surprise party"), asksAndEnds],
    ],
    [
      "a turn he put off the record that a restart cut before the card",
      [ownerStarts(guide, "Off the record: plan a surprise party"), restarts, asksAndEnds],
    ],
    [
      "a turn he started within the hour after that",
      [
        ownerStarts(guide, "Off the record: plan a surprise party"),
        answers(guide, "Understood."),
        ownerStarts(guide, "Which hall is free?"),
        asksAndEnds,
      ],
    ],
    [
      "a routine he joined off the record",
      [
        routineStarts(guide, "Check the calendar"),
        postsCard(guide, CARD),
        ownerJoins(guide, "Off the record: is it for the surprise party?"),
        answers(guide, "I asked on a card."),
      ],
    ],
  ])("f9aa176fcc the result stays private when the card came out of %s", ([name, asked]) =>
    story(
      name.replaceAll(" ", "-"),
      asked,
      chiefAnswers,
      booksIt,
      assertStaysPrivate(guide, RESULT),
    ),
  );

  it.effect.each<readonly [string, Nested, typeof assertOwnerSees]>([
    ["of his", ownerStarts(guide, "Plan the party"), assertOwnerSees],
    ["from work he ordered", [worksFor(OPEN_WORK_BY_OWNER), painterEnds], assertOwnerSees],
    ["of a routine", routineStarts(guide, "Check the calendar"), assertStaysPrivate],
  ])("f9aa176fcc the answer joins the running turn %s that asked", ([name, starts, assertPlace]) =>
    story(
      `joins-the-turn-${name.replaceAll(" ", "-")}`,
      starts,
      postsCard(guide, CARD),
      chiefAnswers,
      joinsTheTurn,
      answers(guide, RESULT),
      assertPlace(guide, RESULT),
    ),
  );

  it.effect("f9aa176fcc the result goes on showing through a second card", () =>
    story(
      "second-card",
      ownerStarts(guide, "Plan the party"),
      asksAndEnds,
      chiefAnswers,
      Story.turnStarts(guide, answered),
      postsCard(guide, "Order flowers?"),
      answers(guide, "I asked about flowers."),
      chiefAnswersCard(guide, chief, "Order flowers?"),
      Story.turnStarts(guide, /> Order flowers\?/),
      answers(guide, "Flowers are ordered."),
      assertOwnerSees(guide, "I asked about flowers."),
      assertOwnerSees(guide, "Flowers are ordered."),
    ),
  );

  it.effect("f9aa176fcc the answer never counts as the owner's own words", () =>
    story(
      "no-authority",
      ownerStarts(guide, "Plan the party"),
      asksAndEnds,
      chiefAnswers,
      Story.turnStarts(guide, answered),
      Story.perform("no owner authority", assertNoOwnerAuthority(guide)),
      Story.projection(guide, ({ messages }) =>
        assert.deepInclude(
          messages.find(({ text }) => answered.test(text)),
          { createdBy: "agent", creationSource: "server", senderThreadId: chief },
        ),
      ),
      answers(guide, RESULT),
      assertOwnerSees(guide, RESULT),
    ),
  );

  it.effect.each([
    ["the chief", chiefAnswers],
    ["the owner", ownerAnswersCard(guide, CARD)],
  ] as const)(
    "f9aa176fcc a Bot that asked before the card gets no other message when %s answers",
    ([, tap]) =>
      Effect.suspend(() => {
        let before = 0;
        return story(
          "another-bot-waits",
          createsBots(hall),
          routineStarts(hall, "Check the bookings"),
          messagesBot(hall, guide, "Is the party on?", QUEUE),
          Story.turnStarts(guide, /Is the party on/),
          ownerJoins(guide, "And what does it cost?"),
          asksAndEnds,
          answers(hall, "I asked the guide."),
          Story.turnReached(guide, /Your answer was not sent/),
          answers(guide, "Noted."),
          Story.projection(hall, ({ messages }) => {
            before = messages.length;
          }),
          tap,
          booksIt,
          assertOwnerSees(guide, RESULT),
          Story.projection(hall, ({ messages }) => assert.lengthOf(messages, before)),
          Story.projection(guide, ({ runs, messages }) => {
            const answer = messages.find(({ text }) => answered.test(text));
            const run = runs.find(({ id }) => id === answer?.runId);
            assert.isDefined(run);
            assert.isUndefined(run?.nukoAskingRuns);
          }),
        );
      }),
  );

  const hallAnswersMeanwhile = [
    createsBots(hall),
    ownerStarts(guide, "Plan the party"),
    messagesBot(guide, hall, "Is Friday free?", QUEUE),
    Story.turnStarts(hall),
    asksAndEnds,
    chiefAnswers,
    Story.turnStarts(guide, answered),
  ];

  it.effect("f9aa176fcc another Bot's answer still joins the turn the chief's answer started", () =>
    story(
      "another-bots-answer-joins",
      hallAnswersMeanwhile,
      answers(hall, "Friday is free."),
      Story.call(Provider.steerTurn, { threadId: guide, text: /Friday is free/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(guide, { status: "completed" })),
      answers(guide, RESULT),
      Story.projection(guide, ({ runs }) => assert.lengthOf(runs, 2)),
      assertOwnerSees(guide, RESULT),
    ),
  );

  it.effect("f9aa176fcc another Bot's answer waits once the owner wrote in that turn", () =>
    story(
      "another-bots-answer-waits",
      hallAnswersMeanwhile,
      ownerJoins(guide, "Take the big one"),
      answers(hall, "Friday is free."),
      Story.runs(guide, ["completed", "running", "queued"]),
      Story.projection(guide, ({ runs }) => assert.strictEqual(runs[2]?.nukoWaitsFor, "owner")),
    ),
  );
});
