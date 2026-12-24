import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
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

// Regression for #320
describe("a Bot whose answer cannot be delivered", () => {
  it.effect("#320 hears it once when every try to send it failed", () =>
    asksAndHears(
      "send-fails",
      Story.perform(
        "the database takes no answer for the Bot that asked",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            CREATE TRIGGER no_answer_gets_in
            BEFORE INSERT ON orchestration_v2_projection_messages
            WHEN NEW.message_id LIKE 'nuko-bot-reply:%'
            BEGIN SELECT RAISE(ABORT, 'no room'); END
          `,
        ),
      ),
      answers(reader, "Friday works."),
      triesAll,
      assertHears(/not delivered: sending it failed several times.*bot-guide.*t3_thread_send/su),
    ),
  );

  it.effect("#320 hears nothing when the answer arrives", () =>
    asksAndHears("send-works", answers(reader, "Friday works."), triesAll, assertHears()),
  );

  it.effect.each([
    { why: "is refused", failure: refused, wait: 0, refusal: refused.message },
    {
      why: "gets no answer for a day",
      failure: offline,
      wait: LINKED_REPLY_GIVE_UP_MS,
      refusal: undefined,
    },
  ])("#320 hears it once when a linked machine $why", ({ failure, wait, refusal }) =>
    Effect.gen(function* () {
      const told: Array<unknown> = [];
      let canTell = false;
      const outbox = yield* makeLinkedReplyOutbox(
        undefined,
        () => Effect.fail(failure),
        (answer, why) =>
          Effect.sync(() => {
            if (canTell) told.push([answer.requestId, why]);
            return canTell;
          }),
      );
      const key = yield* outbox.send(reply);
      yield* TestClock.adjust(wait);
      yield* outbox.attempt(key);
      assert.lengthOf(outbox.pending(), 1);
      canTell = true;
      yield* TestClock.adjust("15 minutes");
      yield* outbox.retryDue();
      yield* outbox.retryDue();
      assert.deepEqual(told, [[reply.requestId, refusal]]);
      assert.deepEqual(outbox.pending(), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
