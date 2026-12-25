import { assert, beforeEach, describe, it } from "@effect/vitest";
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { steerTaken, type StoryServices } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { scrubModelPromptText } from "../../alreadyHandled/modelFallback.ts";
import { privateMessagesOf } from "../../constitution/mergeHold.ts";
import { makePrivateThreads } from "../../dayReview/privateThreads.ts";
import type { ForgetResult, MemoryEngine } from "../engines.ts";
import {
  attachMemoryControlStore,
  hourOffTheRecordCovers,
  isIncognitoActiveForTurn,
  isOffTheRecord,
  resetMemoryControlStoreForTest,
} from "../controlRules.ts";
import { readDreamExchanges } from "../dream.ts";
import { searchBotHistory } from "../HistorySearchService.ts";
import { nukoDecideOffTheRecord } from "./handler.ts";
import { holdUntilDecided } from "./held.ts";
import { swapLearners } from "./learners.ts";
import { noteOffTheRecordOffered, resetOffTheRecordOffersForTest } from "./offered.ts";
import { offTheRecordForPeer } from "./toldToPeers.ts";
import type { OffTheRecordResult } from "./tool.ts";
import { TEST_OWNER } from "../../testOwner.ts";
import { swapNukoOwner } from "../../owner.ts";

const bot = Thread.ref("bot-guide");
const NOON = "2027-01-10T17:00:00.000Z";
const CABIN = "Off the record: I'm thinking of selling the cabin.";
const PRICE = "The neighbor would pay about ninety thousand.";
const TUNER = "Which day is better for the piano tuner?";
const onClaude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-test" };
const ORDINARY = "Which plan is cheaper for the workshop?";

let learned: Array<string> = [];
let unlearned: Array<string> = [];
let whatStays: ForgetResult = { removed: true };

const notebook: MemoryEngine = {
  name: "graphiti",
  recall: () => Effect.succeed({ groups: [], unavailable: [], down: false }),
  observe: (_bot, lines) =>
    Effect.sync(() => void learned.push(...lines.map(({ author, text }) => `${author}: ${text}`))),
  unlearn: (_bot, ids) =>
    Effect.sync(() => {
      unlearned.push(...ids);
      return whatStays;
    }),
};

beforeEach(() => {
  learned = [];
  unlearned = [];
  whatStays = { removed: true };
  resetMemoryControlStoreForTest();
  resetOffTheRecordOffersForTest();
  const putBack = [
    swapNukoOwner({ ...TEST_OWNER, timeZone: "America/New_York" }),
    swapLearners({ settings: {}, engines: () => [notebook] }),
  ];
  return () => {
    for (const restore of putBack) restore();
    resetMemoryControlStoreForTest();
  };
});

const providers = {
  codex: { driver: "codex", reportsSteerAcceptance: true },
  claude: { driver: "claudeAgent" },
} as const;
const { codex, claude } = Story.make({ name: "providers", providers }).providers;
let nukoCoreDecidesBotTurns = true;
const story = (name: string) =>
  Story.make({
    name,
    settings: { nukoCoreDecidesBotTurns },
    continueThreadsAfterServerUpdate: true,
    providers,
  });
const does = <A, E>(what: string, effect: Effect.Effect<A, E, StoryServices>) =>
  Story.perform(what, effect);
const checks = (what: string, check: () => void) => does(what, Effect.sync(check));

const createsBot = [
  does(
    "the server starts",
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOON));
      yield* attachMemoryControlStore(yield* SqlClient.SqlClient);
    }),
  ),
  Story.when(Thread.create(bot, { title: "Guide", bot: true })),
];
const starts = (text: string): Steps => [
  Story.when(Thread.send(bot, text)),
  ...Story.turnStarts(bot),
];
const joins = (text: string): Steps => [Story.when(Thread.steer(bot, text)), ...steerTaken(bot)];
const joinsTooLate = (text: string): Steps => [
  Story.when(Thread.send(bot, text, { deliveryIntent: "auto" })),
  Story.call(Provider.steerTurn, { threadId: bot }),
];
const answers = (text: string): Steps => [
  Story.emit(Provider.assistantMessage(bot, text, { phase: "final_answer" })),
  Story.emit(Provider.turnCompleted(bot)),
];
const decides = (
  covers: "hour" | "message",
  quotes: ReadonlyArray<string>,
  check: (result: OffTheRecordResult) => void = () => {},
) =>
  does(
    `the Bot calls the tool: ${covers} ${quotes.join(", ")}`,
    nukoDecideOffTheRecord(bot, quotes, covers).pipe(
      Effect.tap((result) => Effect.sync(() => check(result))),
    ),
  );
const crashes = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];

const noticesOf = ({ turnItems }: OrchestrationV2ThreadProjection) =>
  turnItems.flatMap((item) =>
    item.type === "system_notice" && item.nukoBotTool === true ? [item.message] : [],
  );

const nightReads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { ownerMessages } = yield* readDreamExchanges(sql, bot, {
    since: "2027-01-10T00:00:00.000Z",
    until: "2027-01-11T00:00:00.000Z",
  });
  return ownerMessages;
});
const nightReadsAnswers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { exchanges } = yield* readDreamExchanges(sql, bot, {
    since: "2027-01-10T00:00:00.000Z",
    until: "2027-01-11T00:00:00.000Z",
  });
  return exchanges.flatMap(({ role, text }) => (role === "bot" ? [text] : []));
});
const searchFinds = (query: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { hits } = yield* searchBotHistory(sql, { botThreadId: bot, query });
    return hits.length;
  });

const mergeCheckReads = (text: string, itsWords = true) =>
  does(
    `the merge check ${itsWords ? "reads" : "does not read"} "${text}"`,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{ readonly id: string }>`
        SELECT message_id AS id FROM orchestration_v2_projection_messages
        WHERE json_extract(payload_json, '$.text') = ${text}
      `;
      const isPrivate = yield* privateMessagesOf(sql, bot);
      assert.equal(isPrivate({ id: MessageId.make(row!.id), text }), !itsWords);
    }),
  );

describe.each([true, false])("with the core deciding a Bot's turns: %s", (coreDecides) => {
  beforeEach(() => void (nukoCoreDecidesBotTurns = coreDecides));

  describe("the Bot decides what is off the record", () => {
    it.effect("an ordinary message is learned with its answer, once its turn has ended", () =>
      story("learned-at-the-end")(
        ...createsBot,
        starts(ORDINARY),
        checks("nothing yet", () => assert.deepEqual(learned, [])),
        answers("The small one."),
        checks("both", () =>
          assert.deepEqual(learned, [`owner: ${ORDINARY}`, "bot: The small one."]),
        ),
        Story.projection(bot, (projection) => assert.deepEqual(noticesOf(projection), [])),
      ),
    );

    it.effect("a word that is only mentioned changes nothing", () =>
      story("only-mentioned")(
        ...createsBot,
        starts("The fare is lower in an incognito window. Don't save that file yet."),
        answers("That is normal."),
        checks("learned", () => assert.lengthOf(learned, 2)),
      ),
    );

    it.effect("a request keeps its message and everything of the next hour out", () =>
      story("the-hour")(
        ...createsBot,
        starts(CABIN),
        decides("hour", ["Off the record: I'm thinking"], ({ until }) =>
          assert.equal(until, "1:00 PM"),
        ),
        answers("Start with the papers."),
        Story.advance("20 minutes"),
        starts(PRICE),
        checks("the Bot may save nothing", () =>
          assert.isTrue(isIncognitoActiveForTurn(bot, "", Date.parse(NOON) + 20 * 60_000)),
        ),
        answers("That is a fair price."),
        checks("nothing was learned", () => assert.deepEqual(learned, [])),
        Story.projection(bot, (projection) =>
          assert.deepEqual(noticesOf(projection), [
            "Off the record until 1:00 PM. No new memories from here.",
          ]),
        ),
        Story.advance("45 minutes"),
        starts(ORDINARY),
        answers("The small one."),
        checks("learning goes on", () =>
          assert.deepEqual(learned, [`owner: ${ORDINARY}`, "bot: The small one."]),
        ),
      ),
    );

    it.effect("the hour from an older message says since when everything stays out", () =>
      story("the-hour-from-yesterday")(
        ...createsBot,
        starts(PRICE),
        answers("That is a fair price."),
        Story.advance("24 hours"),
        starts("What I wrote about the neighbor yesterday was off the record."),
        decides("hour", ["The neighbor would pay"]),
        Story.projection(bot, (projection) =>
          assert.deepEqual(noticesOf(projection), [
            "Everything since your message from Jan 10, 12:00 PM ET stays out of memory, until Jan 11, 1:00 PM ET.",
          ]),
        ),
        answers("Done."),
      ),
    );

    it.effect("a message queued past the hour stays out, by when it was sent", () =>
      story("queued-in-the-hour")(
        ...createsBot,
        starts(CABIN),
        decides("hour", ["Off the record"]),
        Story.when(Thread.queue(bot, PRICE)),
        Story.advance("70 minutes"),
        answers("Start with the papers."),
        ...Story.turnStarts(bot, /ninety thousand/),
        answers("That is a fair price."),
        checks("nothing was learned", () => assert.deepEqual(learned, [])),
      ),
    );

    it.effect("a message that joins a running turn is learned when that turn ends", () =>
      story("joins")(
        ...createsBot,
        starts(ORDINARY),
        joins(TUNER),
        checks("nothing yet", () => assert.deepEqual(learned, [])),
        answers("The small one, and Monday."),
        checks("both messages", () =>
          assert.deepEqual(learned, [
            `owner: ${ORDINARY}`,
            `owner: ${TUNER}`,
            "bot: The small one, and Monday.",
          ]),
        ),
      ),
    );

    it.effect("a message its turn never read is learned once, with the turn that reads it", () =>
      story("unread")(
        ...createsBot,
        starts(ORDINARY),
        joinsTooLate(TUNER),
        answers("The small one."),
        does(
          "only what was read and answered",
          Effect.gen(function* () {
            assert.deepEqual(learned, [`owner: ${ORDINARY}`, "bot: The small one."]);
            assert.deepEqual(yield* nightReads, [ORDINARY]);
            assert.deepEqual(yield* nightReadsAnswers, ["The small one."]);
            assert.equal(yield* searchFinds("piano tuner"), 0);
            assert.equal(yield* searchFinds("small one"), 1);
          }),
        ),
        Story.succeed(Provider.steerTurn),
        Story.advance("5 seconds"),
        ...Story.turnStarts(bot, /piano tuner/),
        answers("Monday."),
        checks("then the other, once", () =>
          assert.deepEqual(learned.slice(2), [`owner: ${TUNER}`, "bot: Monday."]),
        ),
        does(
          "the night reads both",
          Effect.map(nightReads, (said) => assert.deepEqual(said, [ORDINARY, TUNER])),
        ),
      ),
    );

    it.effect("a message its turn never read can be kept out by the turn that reads it", () =>
      story("unread-then-marked")(
        ...createsBot,
        starts(ORDINARY),
        joinsTooLate(CABIN),
        answers("The small one."),
        checks("nothing of it yet", () => assert.lengthOf(learned, 2)),
        Story.succeed(Provider.steerTurn),
        Story.advance("5 seconds"),
        ...Story.turnStarts(bot, /selling the cabin/),
        decides("message", ["Off the record: I'm"], ({ keptOut }) => assert.lengthOf(keptOut, 1)),
        answers("Start with the papers."),
        does(
          "nothing of it stays, and the first answer does",
          Effect.gen(function* () {
            assert.deepEqual(learned, [`owner: ${ORDINARY}`, "bot: The small one."]);
            assert.deepEqual(yield* nightReads, [ORDINARY]);
            assert.deepEqual(yield* nightReadsAnswers, ["The small one."]);
            assert.equal(yield* searchFinds("selling the cabin"), 0);
            assert.equal(yield* searchFinds("start with the papers"), 0);
          }),
        ),
      ),
    );

    it.effect("a message marked before its receipt keeps the answer out, now and later", () =>
      story("marked-before-its-receipt")(
        ...createsBot,
        Story.when(Thread.send(bot, ORDINARY, { modelSelection: onClaude })),
        ...Story.turnStarts(bot),
        Story.when(Thread.send(bot, CABIN, { deliveryIntent: "auto" })),
        Story.call(claude.steerTurn, { threadId: bot }),
        decides("message", ["Off the record: I'm"]),
        answers("The small one. And sell the cabin in spring."),
        checks("the ordinary one", () => assert.deepEqual(learned, [`owner: ${ORDINARY}`])),
        Story.succeed(claude.steerTurn),
        checks("nothing more, and nothing twice", () =>
          assert.deepEqual(learned, [`owner: ${ORDINARY}`]),
        ),
      ),
    );

    it.effect("a message whose receipt comes after the turn has ended is learned then", () =>
      story("read-late")(
        ...createsBot,
        Story.when(Thread.send(bot, ORDINARY, { modelSelection: onClaude })),
        ...Story.turnStarts(bot),
        Story.when(Thread.send(bot, TUNER, { deliveryIntent: "auto" })),
        Story.call(claude.steerTurn, { threadId: bot }),
        answers("The small one, and Monday."),
        checks("not yet", () => assert.notInclude(learned, `owner: ${TUNER}`)),
        Story.succeed(claude.steerTurn),
        checks("now, and the first one not again", () => {
          assert.include(learned, `owner: ${TUNER}`);
          assert.lengthOf(
            learned.filter((line) => line === `owner: ${ORDINARY}`),
            1,
          );
        }),
      ),
    );

    it.effect("of two messages in one turn only the named one stays out, and their answer", () =>
      story("two-outcomes")(
        ...createsBot,
        starts(TUNER),
        joins(CABIN),
        decides("message", ["Off the record: I'm"], ({ keptOut }) => assert.lengthOf(keptOut, 1)),
        answers("Monday. And start with the papers for the cabin."),
        checks("the ordinary one", () => assert.deepEqual(learned, [`owner: ${TUNER}`])),
        Story.projection(bot, (projection) =>
          assert.deepEqual(noticesOf(projection), [
            '"Off the record: I\'m thinking of selling the…" and its answer stay out of memory.',
          ]),
        ),
      ),
    );

    it.effect("an earlier message can be taken out afterwards, with its answer", () =>
      story("afterwards")(
        ...createsBot,
        starts(PRICE),
        answers("That is a fair price."),
        checks("it was learned", () => assert.lengthOf(learned, 2)),
        checks("one engine cannot delete", () => {
          whatStays = { removed: false, reason: "it cannot delete a single message" };
        }),
        starts("That last one was off the record."),
        decides("message", ["The neighbor would pay"], (result) => {
          assert.deepEqual(result.keptOut, ["The neighbor would pay about ninety thousand."]);
          assert.deepEqual(result.stillKnown, ["graphiti: it cannot delete a single message"]);
          assert.include(result.next, "could not be taken out");
        }),
        checks("message and answer", () => assert.lengthOf(unlearned, 2)),
        does(
          "history search no longer finds either",
          Effect.gen(function* () {
            assert.equal(yield* searchFinds("ninety thousand"), 0);
            assert.equal(yield* searchFinds("fair price"), 0);
          }),
        ),
      ),
    );

    it.effect("words that match no message keep this turn out until the Bot names it better", () =>
      story("not-found")(
        ...createsBot,
        starts(CABIN),
        decides("message", ["the boat house"], ({ notFound, keptOut }) => {
          assert.lengthOf(keptOut, 1);
          assert.deepEqual(notFound?.[0]?.didYouMean, [CABIN]);
        }),
        answers("Start with the papers."),
        checks("nothing was learned", () => assert.deepEqual(learned, [])),
      ),
    );
  });

  describe("a message whose turn has not ended well", () => {
    const stops = [Story.when(Thread.interrupt(bot)), ...Story.turnInterrupts(bot)];
    const compacts = Story.emit(
      Provider.turnItem(bot, {
        type: "compaction",
        id: "turn-item:compacted",
        status: "completed",
        driver: ProviderDriverKind.make("codex"),
      }),
    );
    const isIn = (...said: ReadonlyArray<string>) =>
      does(
        "memory and the readers have it",
        Effect.gen(function* () {
          for (const text of said) assert.include(learned, `owner: ${text}`);
          assert.includeMembers([...(yield* nightReads)], [...said]);
        }),
      );
    const staysOut = (text: string) =>
      does(
        "neither memory nor a reader has it",
        Effect.gen(function* () {
          assert.notInclude(learned.join(), text);
          assert.notInclude(yield* nightReads, text);
          assert.equal(yield* searchFinds("cheaper workshop"), 0);
        }),
      );

    it.effect("stays out while no later turn has completed", () =>
      story("stopped")(
        ...createsBot,
        starts(ORDINARY),
        stops,
        staysOut(ORDINARY),
        starts(TUNER),
        staysOut(ORDINARY),
        stops,
        staysOut(ORDINARY),
      ),
    );

    it.effect("is decided by the next completed turn, with every other stopped one, once", () =>
      story("stopped-then-completed")(
        ...createsBot,
        starts(ORDINARY),
        stops,
        starts(PRICE),
        stops,
        starts(TUNER),
        answers("Monday."),
        isIn(ORDINARY, PRICE, TUNER),
        starts("Thanks."),
        answers("You're welcome, call me before the tuner comes."),
        checks("once", () =>
          assert.lengthOf(
            learned.filter((line) => line === `owner: ${ORDINARY}`),
            1,
          ),
        ),
      ),
    );

    it.effect("is taken out afterwards with the answer of the turn that decided", () =>
      story("stopped-then-taken-out")(
        ...createsBot,
        starts(ORDINARY),
        stops,
        starts(TUNER),
        answers("The small one, and Monday."),
        isIn(ORDINARY, TUNER),
        does(
          "the search and the night have that answer",
          Effect.gen(function* () {
            assert.equal(yield* searchFinds("small Monday"), 1);
            assert.deepEqual(yield* nightReadsAnswers, ["The small one, and Monday."]);
          }),
        ),
        starts("What I asked about the plans was off the record."),
        decides("message", ["Which plan is cheaper"]),
        does(
          "neither has it any more",
          Effect.gen(function* () {
            assert.equal(yield* searchFinds("small Monday"), 0);
            assert.deepEqual(yield* nightReadsAnswers, []);
          }),
        ),
        does(
          "the message and that answer are taken out",
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ readonly text: string }>`
              SELECT json_extract(payload_json, '$.text') AS text
              FROM orchestration_v2_projection_messages
              WHERE ${sql.in("message_id", unlearned)}
            `;
            assert.sameMembers(
              rows.map(({ text }) => text),
              [ORDINARY, "The small one, and Monday."],
            );
          }),
        ),
      ),
    );

    it.effect("can still be kept out by the turn that decides", () =>
      story("stopped-then-marked")(
        ...createsBot,
        starts(ORDINARY),
        stops,
        starts(TUNER),
        decides("message", ["Which plan is cheaper"], ({ keptOut, notFound }) => {
          assert.lengthOf(keptOut, 1);
          assert.isUndefined(notFound);
        }),
        answers("Monday."),
        isIn(TUNER),
        staysOut(ORDINARY),
      ),
    );

    it.effect("stays out when the stopped turn had already marked it", () =>
      story("marked-then-stopped")(
        ...createsBot,
        starts(ORDINARY),
        decides("message", ["Which plan is cheaper"]),
        stops,
        starts(TUNER),
        answers("Monday."),
        isIn(TUNER),
        staysOut(ORDINARY),
      ),
    );

    it.effect("stays out when the next completed turn has a fresh session", () =>
      story("stopped-then-fresh")(
        ...createsBot,
        starts(ORDINARY),
        Story.emit(Provider.assistantMessage(bot, "The workshop plan begins at nine dollars.")),
        stops,
        Story.when(Thread.send(bot, TUNER, { freshContext: true })),
        ...Story.turnStarts(bot),
        answers("Monday."),
        isIn(TUNER),
        staysOut(ORDINARY),
        does(
          "the answer, which knew nothing of it, is there",
          Effect.map(nightReadsAnswers, (said) => assert.deepEqual(said, ["Monday."])),
        ),
        does(
          "what the stopped turn had begun to say is not found",
          Effect.gen(function* () {
            assert.equal(yield* searchFinds("workshop plan begins"), 0);
            assert.equal(yield* searchFinds("Monday"), 1);
          }),
        ),
        starts("Keep my question about the workshop plan off the record."),
        decides("message", ["Which plan is cheaper"]),
        checks(
          "it goes with what its own turn said; the answer that knew nothing of it stays",
          () => assert.lengthOf(unlearned, 2),
        ),
        answers("Done."),
        starts(PRICE),
        answers("That sounds fair."),
        staysOut(ORDINARY),
      ),
    );

    it.effect("stays out when the session is compacted before the deciding turn has ended", () =>
      story("stopped-then-compacted")(
        ...createsBot,
        starts(ORDINARY),
        stops,
        starts(TUNER),
        compacts,
        answers("Monday."),
        isIn(TUNER),
        staysOut(ORDINARY),
      ),
    );

    it.effect("is decided on another model that was handed the stopped turn", () =>
      story("stopped-then-switched")(
        ...createsBot,
        starts(ORDINARY),
        stops,
        Story.when(Thread.switchProvider(bot, onClaude)),
        Story.when(Thread.send(bot, TUNER)),
        Story.call(codex.unloadThread, { threadId: bot }),
        Story.succeed(codex.unloadThread),
        ...Story.turnStarts(bot, /cheaper for the workshop[\s\S]*piano tuner/, {
          provider: claude,
        }),
        answers("Monday."),
        isIn(ORDINARY, TUNER),
      ),
    );

    it.effect("stays out when it was taken back before its turn started", () =>
      story("never-started")(
        ...createsBot,
        starts(TUNER),
        Story.when(Thread.queue(bot, ORDINARY)),
        Story.when(Thread.cancelQueued(bot)),
        answers("Monday."),
        starts(PRICE),
        answers("That sounds fair."),
        isIn(TUNER, PRICE),
        staysOut(ORDINARY),
      ),
    );

    it.effect("is decided by the turn that goes on after a restart, and learned once", () =>
      story("restart")(
        ...createsBot,
        starts(ORDINARY),
        ...crashes,
        checks("not yet", () => assert.deepEqual(learned, [])),
        ...Story.turnStarts(bot, /Continue where you left off/),
        answers("The small one."),
        ...crashes,
        checks("once", () =>
          assert.deepEqual(learned, [`owner: ${ORDINARY}`, "bot: The small one."]),
        ),
        does(
          "the night reads it",
          Effect.map(nightReads, (said) => assert.deepEqual(said, [ORDINARY])),
        ),
      ),
    );

    it.effect("stays out of a nightly review that starts while its turn waits", () =>
      story("night-while-waiting")(
        ...createsBot,
        starts(ORDINARY),
        does(
          "the night starts",
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            assert.deepEqual(yield* nightReads, []);
            const review = yield* makePrivateThreads(sql, "2027-01-10T00:00:00.000Z");
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            const during = { createdAt: now, said: [], texts: ["Compare the plans"] };
            assert.equal(review.hiddenBy(during), "private_time");
          }),
        ),
        answers("The small one."),
        does(
          "a later night reads it",
          Effect.map(nightReads, (said) => assert.deepEqual(said, [ORDINARY])),
        ),
      ),
    );

    it.effect("hands on its recall test case without any memory engine, unless undecided", () => {
      let recorded = 0;
      const holds = does(
        "a recall missed",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ readonly id: MessageId }>`
            SELECT message_id AS id FROM orchestration_v2_projection_messages
            WHERE role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1
          `;
          holdUntilDecided(
            row!.id,
            Effect.sync(() => void (recorded += 1)),
          );
        }),
      );
      return story("held-without-engines")(
        ...createsBot,
        checks("no engine", () => void swapLearners({ settings: {}, engines: () => [] })),
        starts(ORDINARY),
        holds,
        answers("The small one."),
        checks("recorded once", () => assert.equal(recorded, 1)),
        starts(TUNER),
        holds,
        checks("the session lists no tools", resetOffTheRecordOffersForTest),
        answers("Monday."),
        checks("dropped", () => assert.equal(recorded, 1)),
      );
    });

    it.effect("stays out when the Bot never had the tool", () =>
      story("no-tool")(
        ...createsBot,
        starts(ORDINARY),
        checks("the session lists no tools", resetOffTheRecordOffersForTest),
        answers("The small one."),
        does(
          "it is kept out for good",
          Effect.gen(function* () {
            assert.deepEqual(learned, []);
            assert.deepEqual(yield* nightReads, []);
            assert.deepEqual(yield* nightReadsAnswers, []);
          }),
        ),
        checks("the next session lists them", () => noteOffTheRecordOffered(bot as ThreadId)),
        starts(TUNER),
        answers("Monday."),
        checks("and learns", () => assert.include(learned, `owner: ${TUNER}`)),
        does(
          "the night reads that answer only",
          Effect.map(nightReadsAnswers, (said) => assert.deepEqual(said, ["Monday."])),
        ),
      ),
    );
  });

  describe("an order or a no of the owner in the merge check", () => {
    const ORDER = "Merge the menu page when it is green.";
    const NO = "Wait with the prices, please.";
    const both = [mergeCheckReads(ORDER), mergeCheckReads(NO)];

    it.effect("counts while its turn runs, and after a stop that no turn could decide about", () =>
      story("order-undecided")(
        ...createsBot,
        starts(ORDER),
        joins(NO),
        both,
        Story.when(Thread.interrupt(bot)),
        ...Story.turnInterrupts(bot),
        both,
        Story.when(Thread.send(bot, TUNER, { freshContext: true })),
        ...Story.turnStarts(bot),
        both,
        answers("Monday."),
        both,
        does(
          "memory does not have them",
          Effect.gen(function* () {
            assert.deepEqual(learned, [`owner: ${TUNER}`, "bot: Monday."]);
            assert.deepEqual(yield* nightReads, [TUNER]);
          }),
        ),
      ),
    );

    it.effect("counts when the Bot never had the tool", () =>
      story("order-without-the-tool")(
        ...createsBot,
        starts(ORDER),
        checks("the session lists no tools", resetOffTheRecordOffersForTest),
        answers("I will."),
        mergeCheckReads(ORDER),
        checks("memory does not have it", () => assert.deepEqual(learned, [])),
      ),
    );

    it.effect("does not count once the Bot put it off the record", () =>
      story("order-off-the-record")(
        ...createsBot,
        starts(ORDER),
        joins(NO),
        decides("message", ["Merge the menu page"]),
        mergeCheckReads(ORDER, false),
        mergeCheckReads(NO),
        answers("Fine."),
        mergeCheckReads(ORDER, false),
      ),
    );
  });

  it.effect("in a thread without a Bot, where nobody can decide, the words still count", () => {
    const own = Thread.ref("own-thread");
    const asks = (text: string): Steps => [
      Story.when(Thread.send(own, text)),
      ...Story.turnStarts(own),
      checks("the session lists no tools", resetOffTheRecordOffersForTest),
      Story.emit(Provider.assistantMessage(own, "Done.", { phase: "final_answer" })),
      Story.emit(Provider.turnCompleted(own)),
    ];
    return story("no-bot")(
      ...createsBot,
      Story.when(Thread.create(own, { title: "Own thread" })),
      asks(ORDINARY),
      asks(CABIN),
      does(
        "only what was said in those words stays out",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.lengthOf(yield* sql`SELECT * FROM nuko_undecided_messages`, 0);
          const rows = yield* sql<{ readonly id: MessageId; readonly text: string }>`
            SELECT message_id AS id, json_extract(payload_json, '$.text') AS text
            FROM orchestration_v2_projection_messages WHERE thread_id = ${own} AND role = 'user'
          `;
          const told = yield* offTheRecordForPeer(
            sql,
            true,
            rows.map(({ id }) => id),
          );
          const review = yield* makePrivateThreads(sql, "2027-01-10T00:00:00.000Z");
          const hidden = (text: string) =>
            review.hiddenBy({
              createdAt: 0,
              said: [{ id: "one", text, at: 0, byOwner: true, fromAgent: false }],
              texts: [],
            });
          const id = (text: string) => rows.find((row) => row.text === text)!.id;
          assert.deepEqual(
            [ORDINARY, CABIN].map((text) => [told.get(id(text)), hidden(text)]),
            [
              [false, null],
              [true, "own_words"],
            ],
          );
          assert.equal(scrubModelPromptText(CABIN, 200), "[withheld: private]");
          assert.include(scrubModelPromptText(ORDINARY, 200), "workshop");
        }),
      ),
    );
  });

  describe("the marks", () => {
    it.effect("survive a restart of the server, and so does the hour", () =>
      story("marks-survive")(
        ...createsBot,
        starts(CABIN),
        decides("hour", ["Off the record"]),
        answers("Start with the papers."),
        does(
          "the server reads them again",
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            resetMemoryControlStoreForTest();
            yield* attachMemoryControlStore(sql);
            assert.isTrue(hourOffTheRecordCovers(bot, Date.parse(NOON) + 59 * 60_000));
            assert.isFalse(hourOffTheRecordCovers(bot, Date.parse(NOON) + 61 * 60_000));
            const [asked] = yield* sql<{ readonly id: string }>`
            SELECT message_id AS id FROM orchestration_v2_projection_messages WHERE role = 'user'
          `;
            assert.isTrue(isOffTheRecord(asked!.id));
          }),
        ),
      ),
    );
  });
});
