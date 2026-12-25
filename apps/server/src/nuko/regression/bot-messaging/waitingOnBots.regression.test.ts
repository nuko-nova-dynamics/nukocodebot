import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { nukoWaitingOnBots } from "../../botChat/waitingOnBots.ts";
import {
  answers,
  backgroundWorkReports,
  createsBots,
  messagesBot,
  ownerStarts,
  postsToGroup,
  QUEUE,
} from "./ownerChat.testkit.ts";

const guide = Thread.ref("bot-guide");
const studio = Thread.ref("bot-studio");
const hall = Thread.ref("bot-hall");
const later = Story.advance("1 second");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(steps));

const assertWaitsOn = (bot: typeof guide, ...names: ReadonlyArray<string>): Steps =>
  Story.perform(
    `${bot} waits on ${names.join(", ") || "nobody"}`,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [waiting] = yield* nukoWaitingOnBots(sql, Stream.empty, bot).pipe(Stream.runCollect);
      assert.deepStrictEqual(
        waiting!.map(({ name }) => name),
        names,
      );
    }),
  );

// Regression for #56
describe("the Bots a Bot waits on", () => {
  it.effect("#56 lists each Bot until it answered, also after the asking turn ended", () =>
    story(
      "two-answers",
      createsBots(guide, studio, hall),
      ownerStarts(guide, "Which day works for the opening?"),
      assertWaitsOn(guide),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      Story.turnStarts(studio),
      messagesBot(guide, hall, "Is Friday free?", QUEUE),
      Story.turnStarts(hall),
      answers(guide, "I asked both."),
      later,
      assertWaitsOn(guide, studio, hall),
      assertWaitsOn(studio),
      answers(studio, "Friday works."),
      later,
      assertWaitsOn(guide, hall),
      answers(hall, "Friday is free."),
      later,
      assertWaitsOn(guide),
    ),
  );

  it.effect("#56 lists a busy Bot whose queue holds the question, but no group chat member", () =>
    story(
      "busy-and-group",
      createsBots(guide, studio, hall),
      ownerStarts(studio, "Paint the sign"),
      ownerStarts(guide, "Which day works for the opening?"),
      messagesBot(guide, studio, "Which day works?", QUEUE),
      postsToGroup(guide, hall, "Who is in?"),
      Story.turnStarts(hall),
      assertWaitsOn(guide, studio),
    ),
  );

  it.effect(
    "#56 lists a Bot that a Bot on a linked machine asked, also while its turn goes on",
    () =>
      story(
        "linked",
        createsBots(studio),
        Story.when(
          Thread.send(studio, "Which day works?", {
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender: {
              environmentId: EnvironmentId.make("env:linked-mac"),
              threadId: guide,
              title: "Guide",
              nukoBot: {},
            },
          }),
        ),
        Story.turnStarts(studio),
        assertWaitsOn(guide, studio),
        answers(studio, "I am asking the printer."),
        later,
        assertWaitsOn(guide),
        backgroundWorkReports(studio, "Which day works?", "PRINTER_CALLED"),
        Story.turnStarts(studio, /PRINTER_CALLED/),
        assertWaitsOn(guide, studio),
        answers(studio, "Friday works."),
        later,
        assertWaitsOn(guide),
      ),
  );
});
