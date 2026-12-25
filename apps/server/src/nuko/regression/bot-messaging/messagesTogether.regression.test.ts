import { beforeEach, assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotTurn } from "@t3tools/contracts/nuko/botTurnNote";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoAttestedTurn } from "../../botTurnNote.ts";
import { orderBehindMessages } from "../../constitution/carriedOrder.ts";
import { ensureOpenWorkTable } from "../../openWork/openWorkStore.ts";
import { answers, createsBots, linkedTurnEnds, messagesBot, QUEUE } from "./ownerChat.testkit.ts";
import { swapBotDecidesOffTheRecord } from "../../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");
const worker = Thread.ref("worker-one");
const second = Thread.ref("worker-two");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const busy = (restartsInTheTurn: boolean, name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    continueThreadsAfterServerUpdate: true,
    providers: {
      codex: {
        reportsSteerAcceptance: true,
        capabilities: { turns: { supportsSteeringByInterruptRestart: restartsInTheTurn } },
      },
      claude: { driver: "claudeAgent" },
    },
  })(
    ...flat([
      Story.perform(
        "the server knows the Bot's open work",
        Effect.flatMap(SqlClient.SqlClient, ensureOpenWorkTable),
      ),
      createsBots(bot, other),
      Story.when(Thread.create(worker), Thread.create(second)),
      linkedTurnEnds(other, "OTHER_DONE"),
      Story.turnStarts(other, /OTHER_DONE/),
      Story.when(Thread.send(bot, "Check the deploy")),
      starts(/Check the deploy/),
      steps,
    ]),
  );

const busyBot = (name: string, ...steps: ReadonlyArray<Nested>) => busy(false, name, ...steps);

const later = Story.advance("1 minute");
const starts = (text: RegExp) => Story.turnStarts(bot, text);
const finishes = answers(bot, "Checked.");
const handsOverUnread = (text: RegExp) => [
  Story.call(Provider.steerTurn, { threadId: bot, text }),
  Story.succeed(Provider.steerTurn),
];
const joinEachByItself = (...texts: ReadonlyArray<RegExp>) =>
  texts.map((text) => [
    handsOverUnread(text),
    Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
  ]);
const from = (sender: ThreadId, text: string, nukoBotTurn?: NukoBotTurn) => [
  Story.when(
    Thread.queue(bot, text, {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: sender,
      ...(nukoBotTurn === undefined ? {} : { nukoBotTurn }),
    }),
  ),
  later,
];
const without = (text: string, wanted: string) => new RegExp(`^(?!.*(?:${text})).*${wanted}`, "su");
const turnOf = ({ messages, runs }: OrchestrationV2ThreadProjection, text: string) => {
  const message = messages.find((candidate) => candidate.text === text);
  const run = runs.find(({ id }) => id === message?.runId);
  return `${run?.status}${run?.queueHeld === true ? ":held" : ""}`;
};
const assertTurns = (expected: Readonly<Record<string, string>>) =>
  Story.projection(bot, (projection) =>
    assert.deepEqual(
      Object.fromEntries(Object.keys(expected).map((text) => [text, turnOf(projection, text)])),
      expected,
    ),
  );
const assertHears = (thread: ThreadId, text: string, times: number) =>
  Story.projection(thread, ({ messages }) =>
    assert.lengthOf(
      messages.filter((message) => message.role === "user" && message.text.includes(text)),
      times,
    ),
  );
const assertTurnsStarted = (count: number) =>
  Story.projection(bot, ({ runs }) =>
    assert.lengthOf(
      runs.filter(({ status }) => status !== "queued" && status !== "cancelled"),
      count,
    ),
  );
const ordered = (thread: ThreadId, job: string) =>
  Story.perform(
    `the owner ordered job ${job} of ${thread}`,
    Effect.flatMap(SqlClient.SqlClient, (sql) => {
      const grant = JSON.stringify({
        grantedBy: "owner",
        originBotThreadId: bot,
        originRunId: job,
        grantedAtMs: 1,
        mergeWithheld: false,
        allowedBaseBranches: [],
      });
      return sql`
        INSERT INTO nuko_open_work (id, bot_thread_id, thread_id, title, by_owner, merge_grant_json,
          state, started_at, changed_at, last_activity_at)
        VALUES (${thread}, ${bot}, ${thread}, 'A job', 1, ${grant}, 'working', '', '', '')
      `;
    }),
  );
const readsTurn = <A>(
  read: (turn: NonNullable<Effect.Success<ReturnType<typeof nukoAttestedTurn>>>) => A,
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(bot);
    const turn = yield* nukoAttestedTurn(threads, bot, {
      id: shell!.activeRunId!,
      enteredAt: Number.MAX_SAFE_INTEGER,
    });
    return read(turn!);
  });
const assertOrderBehindTheTurn = (job: string | undefined) =>
  Story.perform(
    `the order behind the turn is ${job}`,
    Effect.gen(function* () {
      const messages = yield* readsTurn((turn) => turn.messages);
      const order = yield* orderBehindMessages(yield* SqlClient.SqlClient, bot, messages);
      assert.strictEqual(order?.originRunId, job);
    }),
  );
const threeUpdates = [
  from(worker, "The change is open"),
  from(worker, "Its browser check failed, I run it again"),
  from(worker, "The change is green"),
];
const allThree =
  /3 messages from one thread.*1 of 3 from this thread\.\].*The change is open.*2 of 3 from this thread\.\].*Its browser check failed, I run it again.*3 of 3 from this thread, its newest\.\].*The change is green/su;

const namedAgain =
  /Continue where you left off.*The change is open.*Its browser check failed.*The change is green.*check what took effect/su;

// Regression for 1a8901abe
describe("what workers and other Bots sent while a Bot was busy", () => {
  it.effect("1a8901abe arrives in one turn, in order, and gets one answer", () =>
    busyBot(
      "three-updates",
      threeUpdates,
      finishes,
      starts(allThree),
      assertTurnsStarted(2),
      answers(bot, "Good, merge it."),
      later,
      assertTurns({
        "The change is open": "completed",
        "Its browser check failed, I run it again": "completed",
        "The change is green": "completed",
      }),
      assertHears(worker, "Good, merge it.", 1),
    ),
  );

  it.effect("1a8901abe stands together by sender, and each hears only what is meant for it", () =>
    busyBot(
      "three-senders",
      from(worker, "ALPHA one?"),
      from(second, "BRAVO one?"),
      messagesBot(other, bot, "CHARLIE one?", QUEUE),
      from(worker, "ALPHA two?"),
      from(second, "BRAVO two?"),
      finishes,
      starts(
        /5 messages from 3 threads.*Answer it with t3_thread_send \(threadId "thread:worker-one".*ALPHA one.*ALPHA two.*Answer it with t3_thread_send \(threadId "thread:worker-two".*BRAVO one.*BRAVO two.*CHARLIE one/su,
      ),
      [worker, second, other].map((threadId) =>
        Story.emit(
          Provider.toolCompleted(bot, {
            toolName: "t3_thread_send",
            input: { threadId, message: "Yes.", needsAnswer: false },
            output: { threadId },
          }),
        ),
      ),
      answers(bot, "All three have their answer."),
      later,
      [worker, second, other].map((thread) =>
        assertHears(thread, "All three have their answer.", 0),
      ),
      assertHears(bot, "Your answer was not sent", 0),
      assertTurnsStarted(2),
    ),
  );

  it.effect("1a8901abe lets the owner's message go first and alone", () =>
    busyBot(
      "owner-between",
      from(worker, "ALPHA"),
      Story.when(Thread.send(bot, "And the poster?", { deliveryIntent: "auto" })),
      Story.call(Provider.steerTurn, { threadId: bot, text: /And the poster/ }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      later,
      from(second, "BRAVO"),
      finishes,
      starts(without("ALPHA|BRAVO", "And the poster")),
      answers(bot, "Poster done."),
      starts(/ALPHA.*BRAVO/su),
      assertTurnsStarted(3),
    ),
  );

  it.effect("1a8901abe never passes a command that waits between", () =>
    busyBot(
      "command-between",
      from(worker, "ALPHA"),
      from(worker, "/compact"),
      from(worker, "BRAVO"),
      finishes,
      starts(without("BRAVO", "ALPHA")),
      assertTurns({ BRAVO: "queued" }),
    ),
  );

  it.effect("1a8901abe keeps what was said off the record in a turn of its own", () =>
    busyBot(
      "off-the-record",
      from(worker, "ALPHA"),
      from(second, "Off the record: BRAVO"),
      from(worker, "CHARLIE"),
      finishes,
      starts(without("BRAVO|CHARLIE", "ALPHA")),
      answers(bot, "Read."),
      starts(without("ALPHA|CHARLIE", "BRAVO")),
      answers(bot, "Read."),
      starts(without("ALPHA|BRAVO", "CHARLIE")),
      assertTurnsStarted(4),
    ),
  );

  it.effect("1a8901abe is exactly as before when only one message waits", () =>
    busyBot(
      "one-message",
      from(worker, "ALPHA"),
      finishes,
      starts(
        /^\[T3 Code: the agent in T3 thread "thread:worker-one" sent this message, not the user\.\]\n\nALPHA/u,
      ),
      assertTurnsStarted(2),
    ),
  );

  it.effect("1a8901abe keeps a message with the owner's order apart from one without", () =>
    busyBot(
      "order-and-none",
      ordered(worker, "job-one"),
      from(worker, "ALPHA"),
      from(second, "BRAVO"),
      from(worker, "CHARLIE"),
      finishes,
      starts(without("BRAVO|CHARLIE", "ALPHA")),
      assertOrderBehindTheTurn("job-one"),
      answers(bot, "Read."),
      starts(without("ALPHA|CHARLIE", "BRAVO")),
      assertOrderBehindTheTurn(undefined),
    ),
  );

  it.effect("1a8901abe keeps what a Bot sent for the owner apart, and it stays that Bot's", () => {
    const forTheOwner = (run: string): NukoBotTurn => ({
      bot: "Studio",
      personRunId: RunId.make(run),
      personOnly: true,
    });
    const assertSender = (sender: ThreadId | null) =>
      Story.perform(
        `the owner's turn behind it is ${sender}`,
        readsTurn((turn) => assert.strictEqual(turn.attestedBotSender, sender)),
      );
    return busyBot(
      "attested",
      from(other, "ALPHA", forTheOwner("run-a")),
      from(worker, "BRAVO"),
      from(other, "CHARLIE", forTheOwner("run-a")),
      finishes,
      starts(without("BRAVO|CHARLIE", "ALPHA")),
      assertSender(other),
      answers(bot, "Read."),
      starts(without("ALPHA|CHARLIE", "BRAVO")),
      assertSender(null),
    );
  });

  it.effect("1a8901abe waits in the queue again when its turn fails before the Bot read it", () =>
    busyBot(
      "fails-to-start",
      threeUpdates,
      finishes,
      Story.call(Provider.startTurn, { threadId: bot, text: allThree }),
      Story.fail(Provider.startTurn, Provider.startError("The agent did not start")),
      Story.advance("5 seconds"),
      assertTurns({
        "The change is open": "queued",
        "Its browser check failed, I run it again": "queued",
        "The change is green": "queued",
      }),
      Story.projection(bot, ({ messages }) => {
        const [first, , third] = messages.filter(({ text }) =>
          /The change|Its browser/u.test(text),
        );
        assert.strictEqual(
          third!.createdAt.epochMilliseconds - first!.createdAt.epochMilliseconds,
          120_000,
        );
      }),
      later,
      starts(without("check failed|is green", "is open")),
      joinEachByItself(/check failed/, /is green/),
      assertTurns({
        "The change is open": "running",
        "Its browser check failed, I run it again": "running",
        "The change is green": "running",
      }),
    ),
  );

  it.effect(
    "1a8901abe waits in the queue when the owner stops the turn before the Bot read it",
    () =>
      busyBot(
        "stopped-before",
        threeUpdates,
        finishes,
        Story.call(Provider.startTurn, { threadId: bot, text: allThree }),
        Story.when(Thread.stop(bot)),
        later,
        assertTurns({
          "Its browser check failed, I run it again": "queued:held",
          "The change is green": "queued:held",
        }),
        assertHears(worker, "Steer delivery not confirmed", 0),
      ),
  );

  it.effect("1a8901abe comes along once with the next turn when the agent dropped the prompt", () =>
    busyBot(
      "dropped-prompt",
      threeUpdates,
      finishes,
      starts(allThree),
      Story.emit(
        Provider.turnFailed(bot, {
          message: "Timed out",
          class: "transport_error",
          promptDropped: true,
        }),
      ),
      later,
      from(second, "BRAVO"),
      starts(
        /^(?!.*(?:is open.*is open|check failed.*check failed|is green.*is green)).*is open.*check failed.*is green.*BRAVO/su,
      ),
      assertTurns({ "The change is open": "failed", BRAVO: "running" }),
    ),
  );

  it.effect("1a8901abe is read once when its turn fails after the Bot read it", () =>
    busyBot(
      "fails-midway",
      threeUpdates,
      finishes,
      starts(allThree),
      Story.emit(Provider.turnFailed(bot, { message: "Broken", class: "provider_error" })),
      Story.advance("1 hour"),
      assertTurns({
        "The change is open": "failed",
        "Its browser check failed, I run it again": "failed",
        "The change is green": "failed",
      }),
      assertTurnsStarted(2),
    ),
  );

  it.effect("1a8901abe arrives in one turn, each by itself, when a restart cut the start", () =>
    busyBot(
      "restart-before",
      threeUpdates,
      finishes,
      Story.call(Provider.startTurn, { threadId: bot, text: allThree }),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      starts(without("check failed|is green", "is open")),
      joinEachByItself(/check failed/, /is green/),
      answers(bot, "Good, merge it."),
      later,
      assertHears(worker, "Good, merge it.", 1),
      assertTurnsStarted(2),
    ),
  );

  it.effect("1a8901abe is not sent again when a restart cut the turn that read it", () =>
    busyBot(
      "restart-after",
      threeUpdates,
      finishes,
      starts(allThree),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      starts(namedAgain),
      answers(bot, "Good, merge it."),
      later,
      assertHears(worker, "Good, merge it.", 1),
      Story.projection(bot, ({ runs }) =>
        assert.isFalse(runs.some(({ status }) => status === "queued")),
      ),
    ),
  );

  it.effect("1a8901abe follows the message with which the owner replaced its unread turn", () =>
    busyBot(
      "replaced-before",
      threeUpdates,
      finishes,
      Story.call(Provider.startTurn, { threadId: bot, text: allThree }),
      Story.when(Thread.restart(bot, "Do the header first")),
      later,
      starts(without("check failed|is green", "Do the header first")),
      joinEachByItself(/is open/, /check failed/, /is green/),
      answers(bot, "Header done."),
      assertTurns({ "Do the header first": "completed", "The change is green": "completed" }),
    ),
  );

  const unread = `
    SET status = 'pending', payload_json = json_set(payload_json, '$.status', 'pending')
    WHERE json_extract(payload_json, '$.inputIntent') = 'promoted_queued_to_steer'
  `;
  const missed = `UPDATE orchestration_v2_projection_turn_items ${unread}`;
  const neverMarked = `
    CREATE TRIGGER never_marked AFTER UPDATE ON orchestration_v2_projection_turn_items
    BEGIN ${missed} AND turn_item_id = NEW.turn_item_id; END
  `;
  const fails = Story.emit(
    Provider.turnFailed(bot, { message: "Broken", class: "provider_error" }),
  );
  const restarts = [
    Story.reconcile("startup", { abortInFlightCalls: true }),
    Story.advance("5 seconds"),
    starts(namedAgain),
    answers(bot, "Good, merge it."),
  ];
  it.effect.each([
    { mark: "missed", ends: "the turn fails", changes: [missed], steps: fails },
    { mark: "missed", ends: "a restart cuts it", changes: [missed], steps: restarts },
    {
      mark: "could never save",
      ends: "the turn fails",
      changes: [neverMarked, missed],
      steps: fails,
    },
    {
      mark: "could never save",
      ends: "a restart cuts it",
      changes: [neverMarked, missed],
      steps: restarts,
    },
  ])(
    "1a8901abe is not sent again when the server $mark that it was read and $ends",
    ({ mark, ends, changes, steps }) =>
      busyBot(
        `${mark}-${ends}`,
        threeUpdates,
        finishes,
        starts(allThree),
        Story.perform(
          `the server ${mark} that the Bot read them`,
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            Effect.forEach(changes, (change) => sql.unsafe(change), { discard: true }),
          ),
        ),
        steps,
        Story.advance("1 hour"),
        Story.projection(bot, ({ runs, turnItems }) => {
          assert.isFalse(runs.some(({ status }) => status === "queued"));
          assert.strictEqual(
            turnItems.some(({ status }) => status === "pending"),
            mark === "could never save",
          );
        }),
        assertTurnsStarted(2),
      ),
  );

  // Regression for 541c7b1caf3
  it.effect("541c7b1caf3 still says after a restart which of two senders wrote what", () =>
    busyBot(
      "two-senders-cut",
      from(worker, "ALPHA?"),
      from(second, "BRAVO?"),
      finishes,
      starts(/2 messages from 2 threads.*ALPHA.*BRAVO/su),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("5 seconds"),
      starts(
        /you followed:.*T3 thread "thread:worker-one" sent this message, not the user\.\] "ALPHA\?".*T3 thread "thread:worker-two" sent this message, not the user\.\] "BRAVO\?"/su,
      ),
      assertTurnsStarted(2),
    ),
  );

  // Regression for 541c7b1caf3
  it.effect(
    "541c7b1caf3 is named after a restart when the owner had replaced a turn that was never marked",
    () =>
      busy(
        true,
        "replaced-then-cut",
        threeUpdates,
        finishes,
        starts(allThree),
        Story.perform(
          "the server could never save that the Bot read them",
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            Effect.forEach([neverMarked, missed], (change) => sql.unsafe(change), {
              discard: true,
            }),
          ),
        ),
        Story.when(Thread.restart(bot, "Do the header first")),
        Story.turnInterrupts(bot),
        starts(without("check failed|is green", "Do the header first")),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.advance("5 seconds"),
        starts(namedAgain),
        Story.projection(bot, ({ runs }) =>
          assert.isFalse(runs.some(({ status }) => status === "queued")),
        ),
      ),
  );

  it.effect(
    "1a8901abe is not sent again when the owner restarts a turn that was never marked",
    () =>
      busy(
        true,
        "restarted-after",
        threeUpdates,
        finishes,
        starts(allThree),
        Story.perform(
          "the server could never save that the Bot read them",
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            Effect.forEach([neverMarked, missed], (change) => sql.unsafe(change), {
              discard: true,
            }),
          ),
        ),
        Story.when(Thread.restart(bot, "Do the header first")),
        Story.turnInterrupts(bot),
        starts(without("check failed|is green", "Do the header first")),
        answers(bot, "Header done."),
        Story.advance("1 hour"),
        assertTurns({
          "The change is open": "interrupted",
          "Its browser check failed, I run it again": "interrupted",
          "The change is green": "interrupted",
          "Do the header first": "completed",
        }),
      ),
  );

  it.effect("1a8901abe reaches the Bot once when the owner changes provider while it waits", () =>
    busy(
      true,
      "restarted-elsewhere",
      threeUpdates,
      finishes,
      Story.call(Provider.startTurn, { threadId: bot, text: allThree }),
      Story.fail(Provider.startTurn, Provider.startError("The agent did not start")),
      Story.advance("5 seconds"),
      Story.when(Thread.send(bot, "Look at the header")),
      starts(without("is open|check failed|is green", "Look at the header")),
      [/is open/, /check failed/, /is green/].map(handsOverUnread),
      Story.when(
        Thread.restart(bot, "Do the header first", {
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude"),
            model: "claude-sonnet-4-6",
          },
        }),
      ),
      Story.turnInterrupts(bot),
      Story.call(Provider.unloadThread, { threadId: bot }),
      Story.succeed(Provider.unloadThread),
      starts(without("check failed|is green", "Look at the header.*Do the header first")),
      joinEachByItself(/is open/, /check failed/, /is green/),
      answers(bot, "Header done."),
      later,
      assertTurns({
        "Do the header first": "completed",
        "Its browser check failed, I run it again": "completed",
        "The change is green": "completed",
      }),
    ),
  );
});
