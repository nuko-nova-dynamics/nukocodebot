import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import {
  answers,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerStarts,
  QUEUE,
  workflowEnds,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");
const worker = (name: string) => Thread.ref(`worker-${name}`);
const ends = (name: string, options: Parameters<typeof linkedTurnEnds>[3] = {}) =>
  linkedTurnEnds(bot, name, worker(name), options);

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(
    ...flat([
      createsBots(bot, other),
      Story.when(Thread.send(bot, "Check the deploy")),
      Story.turnStarts(bot, /Check the deploy/),
      steps,
    ]),
  );
const waiting = ({ runs, messages }: OrchestrationV2ThreadProjection) =>
  runs
    .filter(({ status }) => status === "queued")
    .map((run) => messages.find(({ id }) => id === run.userMessageId)!);
const assertOneWaits = (...order: ReadonlyArray<string>) =>
  Story.projection(bot, (projection) => {
    const [message, ...more] = waiting(projection);
    assert.lengthOf(more, 0);
    const places = order.map((text) => message!.text.indexOf(text));
    assert.isTrue(
      places.every((place, at) => place > (places[at - 1] ?? -1)),
      message!.text,
    );
  });

type Threads = Parameters<
  NonNullable<NonNullable<Parameters<typeof linkedTurnEnds>[3]>["seen"]>
>[0];
const stops = Effect.die("the server stops");
const stillSeesItWaiting = (threads: Threads): Threads => ({
  ...threads,
  getThreadRecords: (threadId, fields, filter) =>
    threads.getThreadRecords(
      threadId,
      fields,
      filter?.runStatuses?.includes("queued") ? { runStatuses: ["running"] } : filter,
    ),
});
const cannotSend =
  (name: string) =>
  (threads: Threads): Threads => ({
    ...threads,
    sendToThread: (input) => (input.text.includes(name) ? stops : threads.sendToThread(input)),
  });
const cannotJoin = (threads: Threads): Threads => ({
  ...threads,
  dispatch: (command) => (command.type === "queued-run.edit" ? stops : threads.dispatch(command)),
});
const cannotReadBack = (threads: Threads): Threads => ({
  ...threads,
  sendToThread: (input) => threads.sendToThread(input).pipe(Effect.andThen(stops)),
});
const assertEachWaitsOnce = (...updates: ReadonlyArray<string>) =>
  Story.projection(bot, (projection) => {
    const texts = waiting(projection).map(({ text }) => text);
    for (const update of updates) assert.lengthOf(texts.join().split(update), 2, update);
  });

// Regression for #300
describe("watch updates that arrive while a Bot works", () => {
  it.effect("#300 wait as one message, in the place of the first, with failures on top", () =>
    story(
      "one-turn",
      ends("ONE"),
      Story.when(Thread.queue(bot, "Then the menu")),
      ends("TWO"),
      ends("THREE", { outcome: "failed" }),
      Story.projection(bot, (projection) => {
        const [update, message, ...more] = waiting(projection);
        assert.lengthOf(more, 0);
        assert.equal(message!.text, "Then the menu");
        assert.match(
          update!.text,
          /^3 updates arrived together.*first one failed.*THREE failed.*ONE completed.*TWO completed/su,
        );
      }),
      answers(bot, "Deployed."),
      Story.turnStarts(bot, /Then the menu/),
      answers(bot, "Menu done."),
      Story.turnStarts(bot, /3 updates arrived together/),
    ),
  );

  it.effect("#300 get a message of their own when the waiting one starts at that moment", () =>
    story(
      "starts-meanwhile",
      ends("ONE"),
      answers(bot, "Deployed."),
      Story.turnStarts(bot, /ONE completed/),
      ends("TWO", {
        seen: stillSeesItWaiting,
      }),
      assertOneWaits("TWO completed"),
    ),
  );

  it.effect("#300 arrive once when the server stops right after they joined", () =>
    story(
      "crash",
      ends("ONE"),
      ends("TWO"),
      Story.perform(
        "the server stops before it noted that TWO was sent",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE nuko_bot_wakes SET sent_at = NULL, batch_id = wake_key, join_to = batch_id
            WHERE wake_key LIKE '%run:TWO%'
          `;
          yield* sql`
            INSERT INTO nuko_bot_wakes (wake_key, bot_thread_id, text, notification_json, queued_at)
            SELECT 'older', bot_thread_id, 'OLDER completed', notification_json, -1
            FROM nuko_bot_wakes WHERE wake_key LIKE '%run:ONE%'
          `;
        }),
      ),
      ends("THREE"),
      Story.projection(bot, (projection) => {
        const [update, ...more] = waiting(projection);
        assert.lengthOf(more, 0);
        for (const text of ["OLDER completed", "ONE completed", "THREE completed"])
          assert.include(update!.text, text);
        assert.lengthOf(update!.text.split("TWO completed"), 2);
        assert.deepInclude(update!.notification, { detail: update!.text });
      }),
    ),
  );

  it.effect("#300 go out on their own when a refused join was cut off by a stop", () =>
    story(
      "refused-then-stopped",
      ends("ONE"),
      answers(bot, "Deployed."),
      Story.turnStarts(bot, /ONE completed/),
      ends("TWO", {
        seen: (threads) => ({ ...stillSeesItWaiting(threads), sendToThread: () => stops }),
      }),
      ends("THREE", { seen: cannotSend("TWO") }),
      ends("FOUR"),
      assertEachWaitsOnce("TWO completed", "THREE completed", "FOUR completed"),
    ),
  );

  it.effect("#300 go out one by one when joining keeps failing", () =>
    story(
      "join-keeps-failing",
      ends("ONE"),
      ends("TWO", { seen: cannotJoin }),
      ends("THREE", { seen: cannotJoin }),
      Story.perform(
        "TWO and THREE were one message",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            UPDATE nuko_bot_wakes SET batch_id = 'pair'
            WHERE wake_key LIKE '%run:TWO%' OR wake_key LIKE '%run:THREE%'
          `,
        ),
      ),
      ends("FOUR", { seen: cannotJoin }),
      assertEachWaitsOnce("ONE completed", "TWO completed", "THREE completed"),
    ),
  );

  it.effect("#300 arrive once when a sent message could not be read back", () =>
    story(
      "sent-but-not-read-back",
      ends("ONE", { seen: cannotReadBack }),
      answers(bot, "Deployed."),
      Story.turnStarts(bot, /ONE completed/),
      ends("TWO", { seen: cannotReadBack }),
      ends("THREE"),
      assertOneWaits("2 updates", "TWO completed", "THREE completed"),
      Story.projection(bot, (projection) => {
        assert.notInclude(waiting(projection)[0]!.text, "ONE completed");
      }),
    ),
  );

  it.effect("#300 arrive once when a sent batch could not be read back", () =>
    story(
      "batch-not-read-back",
      ends("ONE", { seen: cannotSend("ONE") }),
      ends("TWO", { seen: cannotSend("completed") }),
      Story.perform(
        "ONE and TWO were one message",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`UPDATE nuko_bot_wakes SET batch_id = 'pair'`,
        ),
      ),
      ends("THREE", { seen: cannotReadBack }),
      assertEachWaitsOnce("ONE completed", "TWO completed", "THREE completed"),
    ),
  );

  it.effect("#300 leave a waiting message of another Bot alone", () =>
    story(
      "other-messages",
      linkedTurnEnds(other, "OTHER"),
      Story.turnStarts(other, /OTHER/),
      messagesBot(other, bot, "How is the deploy?", QUEUE),
      ends("ONE"),
      ends("TWO"),
      Story.projection(bot, (projection) => {
        const texts = waiting(projection).map(({ text }) => text);
        assert.lengthOf(texts, 2);
        assert.lengthOf(
          texts.filter((text) => text.includes("How is the deploy?") && !text.includes("ONE")),
          1,
        );
        assert.lengthOf(
          texts.filter((text) => /ONE completed.*TWO completed/su.test(text)),
          1,
        );
      }),
    ),
  );

  it.effect("#300 stay out of a waiting turn whose answer the owner sees", () =>
    story(
      "owner-work",
      answers(bot, "On it."),
      ownerStarts(bot, "And the menu"),
      workflowEnds(bot, "On it.", "deploy"),
      ends("ONE"),
      Story.projection(bot, (projection) => {
        const [owners, update, ...more] = waiting(projection);
        assert.lengthOf(more, 0);
        assert.notInclude(owners!.text, "ONE completed");
        assert.include(update!.text, "ONE completed");
      }),
    ),
  );

  it.effect("#300 put a finished worker's question first", () =>
    story(
      "question",
      ends("ONE"),
      ends("ASKS", { asks: true }),
      ends("TWO"),
      assertOneWaits("The first one failed or needs you.", "ASKS", "ONE", "TWO"),
    ),
  );

  it.effect("#300 put the end of a worker first whose earlier question is still unread", () =>
    story(
      "earlier-question",
      ends("ONE"),
      ends("ASKED", { askedEarlier: true }),
      assertOneWaits("The first one failed or needs you.", "ASKED", "Earlier reply", "ONE"),
    ),
  );

  it.effect("#300 arrive once when the join worked but the server heard an error", () =>
    story(
      "error-after-join",
      ends("ONE"),
      ends("TWO", {
        seen: (threads) => ({
          ...threads,
          dispatch: (command) =>
            command.type === "queued-run.edit"
              ? threads.dispatch(command).pipe(Effect.andThen(Effect.die("connection lost")))
              : threads.dispatch(command),
        }),
      }),
      ends("THREE"),
      assertOneWaits("3 updates", "ONE completed", "TWO completed", "THREE completed"),
    ),
  );

  it.effect("#300 say so when all of them failed", () =>
    story(
      "all-failed",
      ends("ONE", { outcome: "failed" }),
      ends("TWO", { outcome: "failed" }),
      assertOneWaits("All of them failed or need you.", "ONE failed", "TWO failed"),
    ),
  );

  it.effect("#300 start a new message when the joined one would pass 100,000 characters", () =>
    story(
      "limit",
      ends("ONE", { text: "ONE" }),
      ends("LONG", { text: "x".repeat(99_997) }),
      ends("TWO"),
      ends("THREE"),
      Story.projection(bot, (projection) => {
        const [one, long, rest, ...more] = waiting(projection).map(({ text }) => text);
        assert.lengthOf(more, 0);
        assert.equal(one, "ONE");
        assert.lengthOf(long!, 99_997);
        assert.match(rest!, /TWO completed.*THREE completed/su);
      }),
    ),
  );
});
