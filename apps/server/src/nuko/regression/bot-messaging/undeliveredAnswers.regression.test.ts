import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoRetryFailedReplies } from "../../undeliveredAnswer.ts";
import { LINKED_REPLY_GIVE_UP_MS, makeLinkedReplyOutbox } from "../../botChat/linkedReplyOutbox.ts";
import { offline, refused, reply } from "../../botChat/linkedReplyOutbox.testkit.ts";
import { answers, createsBots, messagesBot, QUEUE, routineStarts } from "./ownerChat.testkit.ts";

const sender = Thread.ref("bot-guide");
const reader = Thread.ref("bot-studio");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

const asksAndHears = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(
    ...flat([
      createsBots(sender, reader),
      routineStarts(sender, "Tell the others the news"),
      messagesBot(sender, reader, "Which day works?", QUEUE),
      Story.turnStarts(reader, /Which day works/),
      steps,
    ]),
  );
const triesAll = Array.from({ length: 6 }, () => Story.advance("2 seconds"));
const assertHears = (...expected: ReadonlyArray<RegExp>) =>
  Story.projection(reader, ({ messages }) => {
    const told = messages.filter(({ id }) => id.startsWith("nuko-undelivered:"));
    assert.lengthOf(told, expected.length);
    expected.forEach((text, at) => assert.match(told[at]!.text, text));
  });

const sql = (what: string, run: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError>) =>
  Story.perform(what, Effect.flatMap(SqlClient.SqlClient, run));
const takesNoMessage = (prefix: string) =>
  sql(
    `the database takes no ${prefix} message`,
    (sql) => sql`
      CREATE TRIGGER ${sql(`no ${prefix}`)}
      BEFORE INSERT ON orchestration_v2_projection_messages
      WHEN NEW.message_id LIKE ${sql.literal(`'${prefix}%'`)}
      BEGIN SELECT RAISE(ABORT, 'no room'); END
    `,
  );
const looksForLostAnswers = Story.perform(
  "the server looks for lost answers",
  Effect.gen(function* () {
    yield* nukoRetryFailedReplies(
      yield* SqlClient.SqlClient,
      yield* ThreadManagementService.ThreadManagementService,
    );
  }),
);
const quarterOfAnHour = Story.advance("16 minutes");
const works = (prefix: string) =>
  sql(`the database takes ${prefix} again`, (sql) => sql`DROP TRIGGER ${sql(`no ${prefix}`)}`);
const assertAnswered = (count: number) =>
  Story.projection(sender, ({ messages }) =>
    assert.lengthOf(
      messages.filter(({ id }) => id.startsWith("nuko-bot-reply:")),
      count,
    ),
  );
const effectState = (check: (state: { status: string; last_error: string | null }) => void) =>
  sql("the saved send", (sql) =>
    Effect.map(
      sql<{ status: string; last_error: string | null }>`
        SELECT status, last_error FROM orchestration_v2_effect_outbox
        WHERE effect_type = 'nuko.bot-reply' AND thread_id = ${reader}
      `,
      (rows) => check(rows[0]!),
    ),
  );
const lost =
  /may not have arrived: .*your run .* to thread:bot-guide failed for 15 minutes.*t3_thread_read/su;

// Regression for #320
describe("a Bot whose answer cannot be delivered", () => {
  it.effect("#320 hears it once when every try to send it failed", () =>
    asksAndHears(
      "send-fails",
      takesNoMessage("nuko-bot-reply:"),
      answers(reader, "Friday works."),
      looksForLostAnswers,
      assertHears(),
      triesAll,
      looksForLostAnswers,
      assertHears(),
      effectState(({ status, last_error }) => {
        assert.equal(status, "failed");
        assert.match(last_error!, /did not reach thread:bot-guide \(.*no room\)/u);
        assert.notInclude(last_error!, "Friday works");
      }),
      quarterOfAnHour,
      looksForLostAnswers,
      looksForLostAnswers,
      assertHears(lost),
    ),
  );

  it.effect("#320 hears it later when the notice could not be saved either", () =>
    asksAndHears(
      "outage",
      takesNoMessage("nuko-bot-reply:"),
      takesNoMessage("nuko-undelivered:"),
      answers(reader, "Friday works."),
      triesAll,
      quarterOfAnHour,
      looksForLostAnswers,
      assertHears(),
      works("nuko-undelivered:"),
      looksForLostAnswers,
      assertHears(lost),
    ),
  );

  it.effect.each([
    { hold: "Stop", marks: "{}" },
    { hold: "a restart", marks: '{"nukoHeldByRestart":true}' },
  ])("#320 hears it only after its own queue goes on, held by $hold", ({ hold, marks }) =>
    asksAndHears(
      hold,
      takesNoMessage("nuko-bot-reply:"),
      answers(reader, "Friday works."),
      triesAll,
      quarterOfAnHour,
      routineStarts(reader, "Check the invoices"),
      messagesBot(sender, reader, "Another job", QUEUE),
      Story.when(Thread.interrupt(reader, { holdQueue: true })),
      Story.call(Provider.interruptTurn, { threadId: reader }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(reader)),
      Story.advance("1 second"),
      sql(
        `the message is held by ${hold}`,
        (sql) => sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_patch(payload_json, ${marks}) WHERE status = 'queued'
        `,
      ),
      looksForLostAnswers,
      Story.advance("1 second"),
      assertHears(),
      Story.projection(reader, ({ runs }) =>
        assert.deepInclude(runs.at(-1), { status: "queued", queueHeld: true }),
      ),
      Story.when(Thread.resumeQueue(reader)),
      Story.turnStarts(reader, /Another job/),
      looksForLostAnswers,
      assertHears(lost),
    ),
  );

  it.effect("#320 hears nothing when the answer arrives", () =>
    asksAndHears(
      "send-works",
      answers(reader, "Friday works."),
      triesAll,
      looksForLostAnswers,
      assertHears(),
    ),
  );

  // Regression for #325
  it.effect("#325 is still delivered, once, when sending works again within 15 minutes", () =>
    asksAndHears(
      "sends-later",
      takesNoMessage("nuko-bot-reply:"),
      answers(reader, "Friday works."),
      triesAll,
      looksForLostAnswers,
      assertAnswered(0),
      works("nuko-bot-reply:"),
      Story.advance("5 minutes"),
      looksForLostAnswers,
      assertAnswered(1),
      effectState(({ status, last_error }) =>
        assert.deepEqual([status, last_error], ["succeeded", null]),
      ),
      quarterOfAnHour,
      looksForLostAnswers,
      assertAnswered(1),
      assertHears(),
    ),
  );

  const answerArrives = Effect.flatMap(Orchestrator.OrchestratorV2, ({ dispatch }) =>
    dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("nuko-bot-reply:run:bot-guide"),
      messageId: MessageId.make("nuko-bot-reply:run:bot-guide"),
      threadId: sender,
      text: "Friday works.",
      attachments: [],
      nukoAutoBotReply: true,
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    }),
  );
  // Regression for #325
  it.effect.each([
    { why: "more than 15 minutes have passed", since: [quarterOfAnHour] },
    {
      why: "the Bot has written to that thread itself since",
      since: [
        routineStarts(reader, "Check the invoices"),
        messagesBot(reader, sender, "Friday, as I said", QUEUE),
      ],
    },
  ])("#325 is not sent late when $why, and the Bot hears it", ({ why, since }) =>
    asksAndHears(
      why.split(" ")[0]!,
      takesNoMessage("nuko-bot-reply:"),
      answers(reader, "Friday works."),
      triesAll,
      since,
      works("nuko-bot-reply:"),
      looksForLostAnswers,
      quarterOfAnHour,
      looksForLostAnswers,
      assertAnswered(0),
      assertHears(lost),
    ),
  );

  // Regression for #325
  it.effect("#325 is not refused for good by one refusal", () =>
    Story.make({ name: "refused-once", openEnded: true })(
      ...flat([
        createsBots(sender),
        Story.when(Thread.settle(sender)),
        Story.perform("the answer is refused", Effect.flip(answerArrives)),
        assertAnswered(0),
        Story.when(Thread.unsettle(sender)),
        Story.perform("the same answer comes again", answerArrives),
        assertAnswered(1),
      ]),
    ),
  );

  it.effect.each([
    { why: "refuses it", failure: refused, wait: 0, gaveUp: "refused" },
    {
      why: "is away for a day",
      failure: offline,
      wait: LINKED_REPLY_GIVE_UP_MS,
      gaveUp: "unreachable",
    },
  ])(
    "#320 hears it once when a linked machine $why, and it is not sent after that",
    ({ failure, wait, gaveUp }) =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const told: Array<unknown> = [];
        const before = yield* makeLinkedReplyOutbox(
          dir,
          () => Effect.fail(failure),
          () => Effect.succeed(false),
        );
        const key = yield* before.send(reply);
        yield* TestClock.adjust(wait);
        yield* before.attempt(key);
        assert.lengthOf(before.pending(), 1);
        const restarted = yield* makeLinkedReplyOutbox(
          dir,
          () => Effect.sync(() => told.push("sent")),
          (answer, why) =>
            Effect.sync(() => {
              told.push([answer.requestId, why]);
              return true;
            }),
        );
        yield* TestClock.adjust("15 minutes");
        yield* restarted.retryDue();
        yield* restarted.retryDue();
        yield* restarted.attempt(yield* restarted.send(reply));
        assert.deepEqual(told, [[reply.requestId, gaveUp]]);
        assert.deepEqual(restarted.pending(), []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("#320 sends nothing while it tells the Bot", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const outbox = yield* makeLinkedReplyOutbox(
        undefined,
        () => Effect.suspend(() => (sent.push("tried"), Effect.fail(refused))),
        () => Effect.as(Effect.sleep("1 minute"), true),
      );
      const key = yield* outbox.send(reply);
      const first = yield* Effect.forkChild(outbox.attempt(key));
      yield* TestClock.adjust("30 seconds");
      yield* outbox.retryDue();
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(first);
      assert.deepEqual(sent, ["tried"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const skipped =
    "Skipped automatic Bot reply: thread film is already settled or owned by this Bot.";
  it.effect.each([
    { code: "thread_not_found", message: "No.", needsAnswer: false },
    { code: "runtime_mode_escalation_denied", message: "No.", needsAnswer: false },
    { code: "interaction_mode_escalation_denied", message: "No.", needsAnswer: false },
    { code: "thread_not_sendable", message: skipped, needsAnswer: false },
    { code: "thread_not_sendable", message: "Its worktree is gone.", needsAnswer: true },
  ] as const)(
    "#320 hears of a refusal only when the linked thread needs the answer ($code, $needsAnswer)",
    ({ code, message, needsAnswer }) =>
      Effect.gen(function* () {
        let told = false;
        const outbox = yield* makeLinkedReplyOutbox(
          undefined,
          () => Effect.fail(new OrchestratorMcpFailure({ code, message })),
          () => Effect.sync(() => (told = true)),
        );
        yield* outbox.attempt(yield* outbox.send(reply));
        assert.equal(told, needsAnswer);
        assert.deepEqual(outbox.pending(), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
