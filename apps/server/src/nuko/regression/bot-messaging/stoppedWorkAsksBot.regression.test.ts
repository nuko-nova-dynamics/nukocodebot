import { beforeEach, describe, it } from "@effect/vitest";
import { derive } from "@t3tools/provider-core/server/IdAllocator";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { resetMemoryControlStoreForTest } from "../../memory/controlRules.ts";
import { answers, createsBots, ownerStarts, routineStarts } from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const JOB = "price list export";
const ASKED = /start it again or tell .+ in one sentence with send_to_user[^]*no longer needed/;
const NOTE = /background work was cancelled before it finished/;
const LIST = /stopped these background commands before they finished/;

const assertAsked = (told = NOTE) =>
  Story.turnStarts(bot, new RegExp(`${told.source}[^]*${JOB}[^]*${ASKED.source}`));
const assertNotAsked = () =>
  Story.turnStarts(bot, new RegExp(`^(?![^]*${ASKED.source})[^]*${NOTE.source}[^]*${JOB}`));

type Nested = ReadonlyArray<Steps | ReadonlyArray<Steps>>;
const storyWhere =
  (continueThreadsAfterServerUpdate: boolean) =>
  (name: string, ...steps: Nested) =>
    Story.make({ name, openEnded: true, continueThreadsAfterServerUpdate })(...steps.flat());
const story = storyWhere(true);
const startsWork = (turn: number) =>
  Story.emit(
    Provider.backgroundTasks(bot, [
      {
        taskId: "job",
        kind: "command",
        description: JOB,
        awaited: true,
        runId: derive.run({ threadId: bot, ordinal: turn }),
      },
    ]),
  );
const restarts = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];

beforeEach(resetMemoryControlStoreForTest);

// Regression for e8d8d3fd00
describe("a Bot told that a restart stopped its background work", () => {
  it.effect("e8d8d3fd00 is asked to deal with it when the owner's turn was over", () =>
    story(
      "his-turn-was-over",
      createsBots(bot),
      ownerStarts(bot, "Export the price list"),
      startsWork(1),
      answers(bot, "It is running."),
      restarts,
      assertAsked(),
    ),
  );

  it.effect("e8d8d3fd00 is asked to deal with it when only a private turn goes on", () =>
    story(
      "private-turn-goes-on",
      createsBots(bot),
      ownerStarts(bot, "Export the price list"),
      startsWork(1),
      answers(bot, "It is running."),
      routineStarts(bot, "Check the calendar"),
      restarts,
      assertAsked(),
    ),
  );

  it.effect("e8d8d3fd00 is asked to deal with it when no turn is resumed", () =>
    storyWhere(false)(
      "no-turn-is-resumed",
      createsBots(bot),
      ownerStarts(bot, "Export the price list"),
      startsWork(1),
      answers(bot, "It is running."),
      restarts,
      assertAsked(LIST),
    ),
  );

  it.effect("e8d8d3fd00 is not asked when the owner's own turn goes on", () =>
    story(
      "his-turn-goes-on",
      createsBots(bot),
      ownerStarts(bot, "Export the price list"),
      startsWork(1),
      restarts,
      assertNotAsked(),
    ),
  );

  it.effect("e8d8d3fd00 is not asked about work the owner never saw", () =>
    story(
      "work-of-a-routine",
      createsBots(bot),
      routineStarts(bot, "Export the price list"),
      startsWork(1),
      restarts,
      assertNotAsked(),
    ),
  );
});
