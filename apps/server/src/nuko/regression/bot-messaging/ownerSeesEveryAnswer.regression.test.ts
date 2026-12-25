import { assert, describe, it } from "@effect/vitest";
import { EventId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoPrivateUntilJoined } from "@t3tools/contracts/bots";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import {
  answers,
  assertSearchMisses,
  backgroundWorkReports,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  assertNoOwnerAuthority,
  ownerJoins,
  assertOwnerSees,
  ownerStarts,
  postsToGroup,
  QUEUE,
  routineStarts,
  savedBeforeTheUpdate,
  SEND_NOW,
  shown,
  assertStaysPrivate,
  workflowEnds,
} from "./ownerChat.testkit.ts";

const guide = Thread.ref("bot-guide");
const studio = Thread.ref("bot-studio");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(steps));

// Regression for #256
it.effect(
  "#256 shows the answer when the owner only joined the turn that asked another Bot again",
  () =>
    story(
      "joined-turn-asks-again",
      createsBots(guide, studio),
      ownerStarts(guide, "Plan the opening week"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      answers(guide, "I asked the studio."),
      answers(studio, "Friday works."),
      Story.turnStarts(guide, /Friday works/),
      ownerJoins(guide, "Also ask about the price"),
      messagesBot(guide, studio, "What does Friday cost?", QUEUE),
      Story.turnStarts(studio),
      answers(guide, "Friday it is. I asked for the price."),
      answers(studio, "It costs 40."),
      Story.turnStarts(guide, /It costs 40/),
      answers(guide, "The opening is on Friday and costs 40."),
      assertOwnerSees(guide, "Friday it is. I asked for the price."),
      assertOwnerSees(guide, "The opening is on Friday and costs 40."),
    ),
);

// Regression for #256
describe("another Bot's message joins a turn the owner started", () => {
  it.effect.each([
    ["an answer", true, "Friday works."],
    ["a question", false, "Is the hall free on Friday?"],
  ] as const)("#256 %s: the final text still shows", ([kind, asks, joins]) =>
    story(
      `peer-joins-${kind.replaceAll(" ", "-")}`,
      createsBots(guide, studio),
      ownerStarts(guide, "Plan the opening week"),
      asks
        ? [messagesBot(guide, studio, "Which day works?", QUEUE), Story.turnStarts(studio)]
        : routineStarts(studio, "Check the calendar"),
      messagesBot(studio, guide, joins, SEND_NOW),
      Story.call(Provider.steerTurn, { threadId: guide }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(guide, { status: "completed" })),
      answers(guide, "The opening is on Friday."),
      assertOwnerSees(guide, "The opening is on Friday."),
    ),
  );
});

type Channel = (bot: ThreadId, n: number, late: Nested) => Nested;
const channels: Record<string, Channel> = {
  "background work": (bot, n, late) => [
    late,
    answers(bot, `Started ${n}.`),
    backgroundWorkReports(bot, `Started ${n}.`, `CHECK_${n} finished`),
    Story.turnReached(bot, new RegExp(`CHECK_${n}`)),
  ],
  "a delegated task": (bot, n, late) => {
    const child = Thread.ref(`${bot}-child-${n}`);
    return [
      Story.when(Thread.delegate(bot, `Task ${n}`, { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      late,
      answers(bot, `Started ${n}.`),
      answers(child, `RESULT_${n}`),
      Story.turnReached(bot, new RegExp(`RESULT_${n}`)),
    ];
  },
  "another Bot's closing text": (bot, n, late) => {
    const peer = Thread.ref(`${bot}-peer-${n}`);
    return [
      createsBots(peer),
      messagesBot(bot, peer, `Question ${n}`, QUEUE),
      Story.turnStarts(peer),
      late,
      answers(bot, `Started ${n}.`),
      answers(peer, `ANSWER_${n}`),
      Story.turnReached(bot, new RegExp(`ANSWER_${n}`)),
    ];
  },
  "another Bot's own message": (bot, n, late) => {
    const peer = Thread.ref(`${bot}-peer-${n}`);
    return [
      createsBots(peer),
      messagesBot(bot, peer, `Question ${n}`, QUEUE),
      Story.turnStarts(peer),
      late,
      answers(bot, `Started ${n}.`),
      messagesBot(peer, bot, `ANSWER_${n}`, QUEUE),
      Story.turnReached(bot, new RegExp(`ANSWER_${n}`)),
    ];
  },
};
const sentBackToItsSender = "another Bot's own message";
const pairs = [
  ...Object.keys(channels).flatMap((one) =>
    Object.keys(channels).map((two) => [one, two] as const),
  ),
  ["a workflow", "a workflow"],
  ["a workflow", "another Bot's closing text"],
  ["another Bot's closing text", "a workflow"],
] as const;
const everyChannel: Record<string, Channel> = {
  ...channels,
  "a workflow": (bot, n, late) => [
    late,
    answers(bot, `Started ${n}.`),
    workflowEnds(bot, `Started ${n}.`, `WORKFLOW_${n}`),
    Story.turnReached(bot, new RegExp(`WORKFLOW_${n}`)),
  ],
};

const owners = [
  { owner: "started turn 1", joins: 0, late: 0, sees: "yes yes yes" },
  { owner: "joined turn 1", joins: 1, late: 0, sees: "yes yes yes" },
  { owner: "joined turn 1 after it asked", joins: 0, late: 1, sees: "yes yes yes" },
  { owner: "joined turn 2", joins: 2, late: 0, sees: "no yes yes" },
  { owner: "joined turn 2 after it asked", joins: 0, late: 2, sees: "no yes yes" },
  { owner: "joined turn 3", joins: 3, late: 0, sees: "no no yes" },
  { owner: "never came in", joins: 0, late: 0, sees: "no no no" },
] as const;

// Regression for #256
describe("a turn started by a result follows the turn that launched the work", () => {
  it.effect.each(pairs)("#256 %s, then %s", ([one, two]) => {
    const seen = new Map<string, string>();
    return story(
      "two-links",
      owners.map(({ owner, joins, late }, index): Nested => {
        const bot = Thread.ref(`bot-${index}`);
        const comes = (turn: number, at: number) =>
          at === turn ? ownerJoins(bot, `And part ${turn}?`) : [];
        const starts = owner === "started turn 1" ? ownerStarts : routineStarts;
        return [
          createsBots(bot),
          starts(bot, "Plan the opening week"),
          comes(1, joins),
          everyChannel[one]!(bot, 1, comes(1, late)),
          comes(2, joins),
          everyChannel[two]!(bot, 2, comes(2, late)),
          comes(3, joins),
          answers(bot, "All done."),
          Story.perform(
            `what an owner who ${owner} sees`,
            Effect.forEach(["Started 1.", "Started 2.", "All done."], (reply) =>
              shown(bot, reply),
            ).pipe(Effect.map((places) => void seen.set(owner, places.join(" ")))),
          ),
        ];
      }),
      Story.perform(
        "every text the owner should see, and no other",
        Effect.sync(() => {
          const wrong = owners.flatMap(({ owner, joins, late, sees }) => {
            const expected = sees
              .split(" ")
              .map((shows, index) =>
                [undefined, one, two][index] === sentBackToItsSender &&
                joins !== index + 1 &&
                late !== index + 1
                  ? "no"
                  : shows,
              )
              .join(" ");
            return seen.get(owner) === expected
              ? []
              : [`${owner}: ${seen.get(owner)}, not ${expected}`];
          });
          assert.strictEqual(wrong.length, 0, wrong.join("; "));
        }),
      ),
    );
  });
});

// Regression for #256
it.effect(
  "#256 shows an answer that waited in the queue while the owner joined the turn that asked",
  () =>
    story(
      "joined-behind-the-answer",
      createsBots(guide, studio),
      routineStarts(guide, "Plan the opening week"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      ownerJoins(guide, "Any news?"),
      answers(studio, "Friday works."),
      Story.runs(guide, ["running", "queued"]),
      answers(guide, "I asked the studio."),
      Story.turnStarts(guide, /Friday works/),
      answers(guide, "The opening is on Friday."),
      assertOwnerSees(guide, "The opening is on Friday."),
    ),
);

const assertNeverGets = (bot: ThreadId, text: string) =>
  Story.projection(bot, ({ messages }) =>
    assert.isFalse(messages.some((message) => message.text.includes(text))),
  );

// Regression for #256
describe("what a Bot writes to the owner goes to no other Bot", () => {
  it.effect("#256 after a delegated task, when the owner joined a turn another Bot waits for", () =>
    story(
      "delegates-while-asked",
      createsBots(guide, studio),
      routineStarts(guide, "Plan the opening week"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      answers(guide, "I asked the studio."),
      ownerJoins(studio, "And what does it cost?"),
      channels["a delegated task"]!(studio, 1, []),
      answers(studio, "It costs 40."),
      assertOwnerSees(studio, "It costs 40."),
      assertNeverGets(guide, "It costs 40."),
    ),
  );

  it.effect("#256 after a delegated task, when another Bot's own message started the work", () =>
    story(
      "delegates-after-own-message",
      createsBots(guide, studio),
      ownerStarts(guide, "Plan the opening week"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      answers(guide, "I asked the studio."),
      messagesBot(studio, guide, "Friday works.", QUEUE),
      Story.turnStarts(guide, /Friday works/),
      channels["a delegated task"]!(guide, 1, []),
      answers(guide, "The opening is on Friday."),
      assertOwnerSees(guide, "The opening is on Friday."),
      assertNeverGets(studio, "The opening is on Friday."),
    ),
  );
});

// Regression for #256
describe("a Bot that asks a third Bot", () => {
  const hall = Thread.ref("bot-hall");
  const untilTheHallAnswers = [
    createsBots(guide, studio, hall),
    routineStarts(guide, "Plan the opening week"),
    ownerJoins(guide, "Which day?"),
    messagesBot(guide, studio, "Which day works?", QUEUE),
    Story.turnStarts(studio),
    answers(guide, "I asked the studio."),
    messagesBot(studio, hall, "Is Friday free?", QUEUE),
    Story.turnStarts(hall),
    answers(studio, "I asked the hall."),
    Story.turnStarts(guide, /I asked the hall/),
    answers(guide, "The studio is checking."),
    answers(hall, "Friday is free."),
    Story.turnStarts(studio, /Friday is free/),
  ];
  const timesTold = (text: string, times: number) =>
    Story.projection(guide, ({ messages }) =>
      assert.lengthOf(
        messages.filter((message) => message.role === "user" && message.text.includes(text)),
        times,
      ),
    );

  it.effect(
    "#256 sends what comes of it to the Bot that waits, and the owner sees that one's answer",
    () =>
      story(
        "three-bots",
        untilTheHallAnswers,
        answers(studio, "Take Friday."),
        Story.turnStarts(guide, /Take Friday/),
        answers(guide, "The opening is on Friday."),
        timesTold("Take Friday.", 1),
        assertOwnerSees(guide, "The studio is checking."),
        assertOwnerSees(guide, "The opening is on Friday."),
        assertStaysPrivate(studio, "I asked the hall."),
        assertStaysPrivate(studio, "Take Friday."),
      ),
  );

  it.effect("#256 keeps what it wrote to the owner from the Bot that waits", () =>
    story(
      "three-bots-owner-joins",
      untilTheHallAnswers,
      ownerJoins(studio, "And what does it cost?"),
      answers(studio, "It costs 40."),
      Story.turnStarts(studio, /Your answer was not sent/),
      assertNeverGets(guide, "It costs 40."),
    ),
  );

  it.effect("#256 does not send its closing text after its own message", () =>
    story(
      "three-bots-own-message",
      untilTheHallAnswers,
      Story.advance("1 second"),
      Story.emit(
        Provider.toolCompleted(studio, {
          toolName: "mcp__t3-code__t3_bot_message",
          input: { bot: "guide", message: "Take Friday." },
          output: { threadId: guide, messageId: "sent" },
        }),
      ),
      messagesBot(studio, guide, "Take Friday.", QUEUE),
      Story.turnStarts(guide, /Take Friday/),
      answers(studio, "I told the guide."),
      answers(guide, "The opening is on Friday."),
      timesTold("I told the guide.", 0),
      assertStaysPrivate(guide, "The opening is on Friday."),
    ),
  );
});

// Regression for #256
it.effect(
  "#256 sends nobody what a Bot writes in the turn that tells it an answer was not sent",
  () =>
    story(
      "unsent-note",
      createsBots(guide, studio),
      ownerStarts(guide, "Plan the opening week"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      answers(guide, "I asked the studio."),
      ownerJoins(studio, "What else is planned?"),
      answers(studio, "Friday works, and the hall is booked."),
      Story.turnStarts(studio, /Your answer was not sent/),
      answers(studio, "Leaving it at that."),
      Story.projection(guide, ({ messages }) =>
        assert.isFalse(messages.some((message) => message.text.includes("Leaving it at that."))),
      ),
    ),
);

// Regression for #256
it.effect(
  "#256 keeps a turn shown when another writer saves the copy it read before the owner joined",
  () => {
    let before: OrchestrationV2Run | undefined;
    return story(
      "stale-copy",
      createsBots(guide),
      routineStarts(guide, "Check the prices"),
      Story.projection(guide, ({ runs }) => {
        before = runs[0];
      }),
      ownerJoins(guide, "Which one is cheaper?"),
      Story.perform(
        "a writer saves its older copy",
        Effect.gen(function* () {
          const run = before!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("stale-copy"),
                type: "run.updated",
                threadId: guide,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: run,
              },
            ],
          });
        }),
      ),
      answers(guide, "The Palm is cheaper."),
      assertOwnerSees(guide, "The Palm is cheaper."),
    );
  },
);

// Regression for #256
it.effect("#256 shows one wake about a turn the owner waits for and a private one", () =>
  story(
    "waiting-and-private",
    createsBots(guide, studio),
    ownerStarts(guide, "Plan the opening week"),
    messagesBot(guide, studio, "Which day works?", QUEUE),
    Story.turnStarts(studio),
    answers(guide, "I asked the studio."),
    messagesBot(studio, guide, "Friday works.", QUEUE),
    Story.turnStarts(guide, /Friday works/),
    answers(guide, "Checking the hall."),
    routineStarts(guide, "Check the prices"),
    answers(guide, "Checking the prices."),
    backgroundWorkReports(guide, ["Checking the prices.", "Checking the hall."], "Both ended"),
    Story.turnStarts(guide, /Both ended/),
    Story.emit(Provider.assistantMessage(guide, "No price changed.")),
    answers(guide, "The opening is on Friday."),
    assertOwnerSees(guide, "The opening is on Friday."),
    assertSearchMisses(guide, "No price changed."),
    assertNeverGets(studio, "The opening is on Friday."),
    assertNeverGets(studio, "No price changed."),
  ),
);

// Regression for #256
it.effect("#256 keeps the owner's turn shown when a Bot joins it during the update", () =>
  story(
    "joined-during-update",
    createsBots(guide, studio),
    ownerStarts(guide, "Plan the opening week"),
    savedBeforeTheUpdate(guide),
    routineStarts(studio, "Check the calendar"),
    messagesBot(studio, guide, "Is the hall free on Friday?", SEND_NOW),
    Story.call(Provider.steerTurn, { threadId: guide }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.steerUpdated(guide, { status: "completed" })),
    Story.projection(guide, ({ runs }) => assert.strictEqual(runs[0]?.nukoVisibility, "owner")),
  ),
);

// Regression for #256
it.effect("#256 gives no authority to a turn or a question because the owner sees it", () =>
  story(
    "no-authority",
    createsBots(guide, studio),
    routineStarts(guide, "Plan the opening week"),
    ownerJoins(guide, "Which day?"),
    messagesBot(guide, studio, "Which day works?", QUEUE),
    Story.turnStarts(studio),
    Story.projection(studio, ({ messages }) => {
      const [question] = messages;
      assert.isNotEmpty(question?.nukoAskingRuns);
      assert.deepEqual(question?.nukoBotTurn, { bot: guide });
    }),
    answers(guide, "I asked the studio."),
    Story.perform("the asked Bot's turn is not the owner's", assertNoOwnerAuthority(studio)),
    answers(studio, "Friday works."),
    Story.turnStarts(guide, /Friday works/),
    Story.perform("nor is the turn its answer starts", assertNoOwnerAuthority(guide)),
    answers(guide, "The opening is on Friday."),
    assertOwnerSees(guide, "The opening is on Friday."),
  ),
);

// Regression for #55
it.effect.each([
  ["at once", Story.when(Thread.steer(guide, "Which day is the opening?"))],
  [
    "from the queue",
    [
      Story.when(Thread.queue(guide, "Which day is the opening?")),
      Story.when(Thread.promoteQueued(guide)),
    ],
  ],
] as const)(
  "#55 shows and announces the answer when the owner's message waits for a private turn to end, sent %s",
  ([how, sends]) =>
    Story.make({
      name: `owner-waits-${how.replaceAll(" ", "-")}`,
      openEnded: true,
      providers: {
        codex: {
          capabilities: {
            turns: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: true },
          },
        },
      },
    })(
      ...flat([
        createsBots(guide, studio),
        ownerStarts(studio, "Order the flowers"),
        messagesBot(studio, guide, "Did the invoice go through?", QUEUE),
        Story.turnStarts(guide, /invoice/),
        Story.emit(Provider.assistantMessage(guide, "The card was declined again.")),
        sends,
        Story.emit(Provider.turnCompleted(guide)),
        Story.turnStarts(guide, /Which day is the opening/),
        answers(guide, "The opening is on Friday."),
        assertOwnerSees(guide, "The opening is on Friday."),
        assertSearchMisses(guide, "The card was declined again."),
      ]),
    ),
);

// Regression for #55
it.effect("#55 tells the apps what a turn wrote while it was private", () =>
  story(
    "private-until-joined",
    createsBots(guide),
    routineStarts(guide, "Check the prices"),
    Story.emit(Provider.assistantMessage(guide, "The card was declined again.")),
    ownerJoins(guide, "Any news?"),
    Story.emit(Provider.turnCompleted(guide)),
    Story.perform(
      "the apps get the turn as private until the owner joined",
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { projection } = yield* store.getThreadSnapshotWindow(guide, { rowLimit: 200 });
        const turn = projection.runs[0]!.id;
        assert.sameMembers(
          [...(projection.nukoFinalAnswerOnlyRunIds ?? [])],
          [turn, nukoPrivateUntilJoined(turn)],
        );
      }),
    ),
  ),
);

// Regression for #256
describe("turns that stay private", () => {
  it.effect("#256 a progress update of the owner's background work", () =>
    story(
      "progress",
      createsBots(guide),
      ownerStarts(guide, "Watch the build"),
      answers(guide, "Watching."),
      backgroundWorkReports(guide, "Watching.", "New output", "updated"),
      Story.turnStarts(guide),
      answers(guide, "Still building."),
      assertStaysPrivate(guide, "Still building."),
    ),
  );

  it.effect("#256 what comes of a group message, also from the Bot that posted it", () =>
    story(
      "group",
      createsBots(guide, studio),
      ownerStarts(guide, "Tell the others"),
      postsToGroup(guide, studio, "Friday it is."),
      Story.turnStarts(studio, /Friday it is/),
      answers(guide, "I told them."),
      answers(studio, "Checking the hall."),
      backgroundWorkReports(studio, "Checking the hall.", "HALL_CHECKED"),
      Story.turnStarts(studio, /HALL_CHECKED/),
      answers(studio, "The hall is free."),
      assertStaysPrivate(studio, "The hall is free."),
      Story.projection(guide, ({ messages }) =>
        assert.isFalse(messages.some((message) => message.text.includes("The hall is free."))),
      ),
    ),
  );

  it.effect("#256 the end of a linked worker's turn", () =>
    story(
      "linked-worker",
      createsBots(guide),
      ownerStarts(guide, "Have the worker build it"),
      answers(guide, "It is building."),
      linkedTurnEnds(guide, "WORKER_DONE", Thread.ref("linked-worker")),
      Story.turnStarts(guide, /WORKER_DONE/),
      answers(guide, "Nothing to add."),
      assertStaysPrivate(guide, "Nothing to add."),
    ),
  );

  it.effect(
    "#256 a routine, a watch update and another Bot's own question after an owner's turn",
    () =>
      story(
        "unasked",
        createsBots(guide, studio),
        ownerStarts(guide, "Good morning"),
        answers(guide, "Good morning."),
        routineStarts(guide, "Check the prices"),
        answers(guide, "No price changed."),
        Story.when(
          Thread.queue(guide, "Watch update: the worker finished.", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "system" },
              outcome: "completed",
              summary: "The worker finished its turn",
            },
          }),
        ),
        Story.turnStarts(guide),
        answers(guide, "Nothing to add."),
        routineStarts(studio, "Check the calendar"),
        messagesBot(studio, guide, "Is the hall free?", QUEUE),
        Story.turnStarts(guide),
        answers(guide, "It is free."),
        assertStaysPrivate(guide, "No price changed."),
        assertStaysPrivate(guide, "Nothing to add."),
        assertStaysPrivate(guide, "It is free."),
      ),
  );
});
