import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { answers, createsBots, linkedTurnEnds, messagesBot, QUEUE } from "./ownerChat.testkit.ts";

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
      Story.turnStarts(bot, /3 updates arrived together/),
      answers(bot, "Read."),
      Story.turnStarts(bot, /Then the menu/),
    ),
  );

  it.effect("#300 get a message of their own when the waiting one starts at that moment", () =>
    story(
      "starts-meanwhile",
      ends("ONE"),
      answers(bot, "Deployed."),
      Story.turnStarts(bot, /ONE completed/),
      ends("TWO", {
        seen: (threads) => ({
          ...threads,
          getThreadRecords: (threadId, fields, filter) =>
            threads.getThreadRecords(
              threadId,
              fields,
              filter?.runStatuses?.includes("queued") ? { runStatuses: ["running"] } : filter,
            ),
        }),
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
            UPDATE nuko_bot_wakes SET sent_at = NULL, batch_id = wake_key
            WHERE wake_key LIKE '%run:TWO%'
          `;
        }),
      ),
      ends("THREE"),
      assertOneWaits("ONE completed", "TWO completed", "THREE completed"),
      Story.projection(bot, (projection) => {
        const [update] = waiting(projection);
        assert.lengthOf(update!.text.split("TWO completed"), 2);
        assert.deepInclude(update!.notification, { detail: update!.text });
      }),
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
      }),
    ),
  );
});
