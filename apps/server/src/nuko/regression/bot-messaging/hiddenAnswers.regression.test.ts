import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { type HiddenAnswer, hiddenAnswers } from "../../../../../../scripts/nuko/hidden-answers.ts";
import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import {
  answers,
  backgroundWorkReports,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerJoins,
  ownerStarts,
  QUEUE,
  routineStarts,
  SEND_NOW,
  workflowEnds,
} from "./ownerChat.testkit.ts";

const guide = Thread.ref("bot-guide");
const studio = Thread.ref("bot-studio");
const hall = Thread.ref("bot-hall");
const worker = Thread.ref("worker");

const later = Story.advance("1 second");
const sendsNote = Story.emit(
  Provider.toolCompleted(guide, {
    toolName: "mcp__t3-code__send_to_user",
    input: { message: "Almost done." },
    output: { nukoChat: { kind: "message", text: "Almost done." } },
  }),
);
const writesInto = (bot: typeof guide, to: typeof guide, message: string) => [
  messagesBot(bot, to, message, SEND_NOW),
  Story.call(Provider.steerTurn, { threadId: to }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(to, { status: "completed" })),
  later,
];
const ownersTurns = [
  routineStarts(guide, "Plan the opening week"),
  ownerJoins(guide, "Which day?"),
  messagesBot(guide, studio, "Which day works?", QUEUE),
  Story.turnStarts(studio),
  answers(guide, "I asked the studio."),
  later,
  answers(studio, "Friday works."),
  later,
  Story.turnStarts(guide, /Friday works/),
  answers(guide, "Checking the price."),
  later,
  backgroundWorkReports(guide, "Checking the price.", "PRICE_READ"),
  Story.turnStarts(guide, /PRICE_READ/),
  messagesBot(guide, studio, "Is the hall booked?", QUEUE),
  Story.turnStarts(studio),
  answers(guide, "The opening is on Friday."),
  later,
  workflowEnds(guide, "The opening is on Friday.", "BOOKING"),
  Story.turnStarts(guide, /BOOKING/),
  sendsNote,
  answers(guide, "The booking is done."),
  later,
];
const thanksInAnswerToABot = [
  messagesBot(studio, guide, "The hall is booked.", QUEUE),
  Story.turnStarts(guide, /The hall is booked/),
  answers(guide, "Thanks, noted."),
  later,
];
const privateTurns = [
  routineStarts(guide, "Check the prices"),
  answers(guide, "No price changed."),
  later,
  linkedTurnEnds(guide, "WORKER_DONE", Thread.ref("linked-worker")),
  Story.turnStarts(guide, /WORKER_DONE/),
  answers(guide, "Nothing to add."),
  later,
  ownerStarts(guide, "Have the worker build it"),
  Story.when(
    Thread.create(worker),
    Thread.send(worker, "Build it", {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: guide,
    }),
  ),
  Story.turnStarts(worker),
  answers(guide, "It is building."),
  later,
  Story.when(
    Thread.queue(guide, "Halfway there.", {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: worker,
    }),
  ),
  Story.turnStarts(guide, /Halfway there/),
  answers(guide, "Good to know."),
  later,
];

const deliversReplies = Story.perform(
  "the replies are delivered",
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`UPDATE nuko_user_delivery_outbox SET thread_delivered_at = occurred_at`,
  ),
);
type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(createsBots(guide, studio, hall)), ...flat(steps));

const hides = (reply: string) =>
  Story.perform(
    `"${reply}" is hidden`,
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.nukoVisibility', 'private')
        WHERE run_id IN (
          SELECT run_id FROM orchestration_v2_projection_messages
          WHERE role = 'assistant' AND json_extract(payload_json, '$.text') = ${reply}
        )
      `,
    ),
  );
const losesDelivery = (reply: string) =>
  Story.perform(
    `"${reply}" is not delivered`,
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        UPDATE nuko_user_delivery_outbox SET thread_delivered_at = NULL
        WHERE run_id IN (
          SELECT run_id FROM orchestration_v2_projection_messages
          WHERE role = 'assistant' AND json_extract(payload_json, '$.text') = ${reply}
        )
      `,
    ),
  );

const assertFinds = (
  ...expected: ReadonlyArray<readonly [text: string, why: HiddenAnswer["why"]]>
) =>
  Story.perform(
    "the script reads a copy",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "copy.sqlite");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${file}`;
      const now = (yield* Clock.currentTimeMillis) + 3 * 60_000;
      const found = hiddenAnswers(file, "1960-01-01T00:00:00.000Z", now);
      const said = yield* sql<{ readonly run: string; readonly text: string }>`
        SELECT run_id AS run, json_extract(payload_json, '$.text') AS text
        FROM orchestration_v2_projection_messages WHERE role = 'assistant'
      `;
      assert.deepEqual(
        found.map(({ runId, why }) => [said.find(({ run }) => run === runId)?.text, why]),
        expected.map((answer) => [...answer]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

// Regression for #264
describe("the script that finds answers the owner never saw", () => {
  it.effect("#264 finds none when every answer showed, and leaves private turns out", () =>
    story("none", ownersTurns, thanksInAnswerToABot, privateTurns, deliversReplies, assertFinds()),
  );

  it.effect("#264 finds hidden and undelivered ones, whatever started the turn", () =>
    story(
      "some",
      ownersTurns,
      privateTurns,
      deliversReplies,
      hides("Checking the price."),
      hides("The opening is on Friday."),
      hides("No price changed."),
      losesDelivery("The booking is done."),
      assertFinds(
        ["Checking the price.", "stored as private"],
        ["The opening is on Friday.", "stored as private"],
        ["The booking is done.", "never delivered"],
      ),
    ),
  );

  it.effect("#264 follows an answer through a third Bot", () =>
    story(
      "third-bot",
      routineStarts(guide, "Plan the opening week"),
      ownerJoins(guide, "Which day?"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      answers(guide, "I asked the studio."),
      later,
      messagesBot(studio, hall, "Is Friday free?", QUEUE),
      Story.turnStarts(hall),
      answers(studio, "I asked the hall."),
      Story.turnStarts(guide, /I asked the hall/),
      answers(guide, "The studio is checking."),
      later,
      answers(hall, "Friday is free."),
      Story.turnStarts(studio, /Friday is free/),
      answers(studio, "Take Friday."),
      Story.turnStarts(guide, /Take Friday/),
      sendsNote,
      answers(guide, "The opening is on Friday."),
      later,
      deliversReplies,
      hides("The opening is on Friday."),
      assertFinds(["The opening is on Friday.", "stored as private"]),
    ),
  );

  it.effect("#264 follows an answer a Bot sent after a notice that it had not gone out", () =>
    story(
      "after-notice",
      routineStarts(guide, "Plan the opening week"),
      ownerJoins(guide, "Which day?"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      answers(guide, "I asked the studio."),
      later,
      ownerJoins(studio, "And the colour?"),
      answers(studio, "Blue, on Friday."),
      later,
      Story.turnStarts(studio, /was not sent to a thread that asked you/),
      Story.turnStarts(guide, /finished the turn your message started/),
      answers(guide, "The studio will write."),
      messagesBot(studio, guide, "Friday works.", QUEUE),
      later,
      answers(studio, "Sent it."),
      Story.turnStarts(guide, /Friday works/),
      answers(guide, "Checking the price."),
      later,
      backgroundWorkReports(guide, "Checking the price.", "PRICE_READ"),
      Story.turnStarts(guide, /PRICE_READ/),
      answers(guide, "It costs 40."),
      later,
      deliversReplies,
      hides("It costs 40."),
      assertFinds(["It costs 40.", "stored as private"]),
    ),
  );

  it.effect.each(["asked first", "asked last"])(
    "#264 finds the owner's question behind two Bots that write into each other's turns, %s",
    (order) => {
      const routineEnds = [answers(guide, "No price changed."), later];
      const ownersEnds = [answers(studio, "It costs 40."), later];
      return story(
        "each-other",
        ownerStarts(studio, "Plan the opening week"),
        messagesBot(studio, guide, "Which day works?", QUEUE),
        Story.turnStarts(guide),
        writesInto(guide, studio, "Is the hall free?"),
        answers(studio, "The hall is free."),
        later,
        Story.turnStarts(studio, /was not sent to a thread that asked you/),
        Story.call(Provider.steerTurn, { threadId: guide }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(guide, { status: "completed" })),
        answers(guide, "Friday works."),
        later,
        routineStarts(guide, "Check the prices"),
        writesInto(studio, guide, "The hall is free."),
        writesInto(guide, studio, "What does it cost?"),
        order === "asked first" ? [ownersEnds, routineEnds] : [routineEnds, ownersEnds],
        deliversReplies,
        hides("No price changed."),
        hides("It costs 40."),
        assertFinds(["It costs 40.", "stored as private"]),
      );
    },
  );
});
