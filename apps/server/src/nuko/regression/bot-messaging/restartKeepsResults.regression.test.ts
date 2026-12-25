import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import { answers, backgroundWorkReports, createsBots, ownerStarts } from "./ownerChat.testkit.ts";

const bot = Thread.ref("guide");
const story = (name: string) => Story.make({ name, continueThreadsAfterServerUpdate: true });
const crashes: ReadonlyArray<Steps> = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];

// Regression for 2ae2225fdb
describe("what a Bot still had to hear when the server restarted", () => {
  it.effect("2ae2225fdb the result of its own background command reaches the Bot", () =>
    story("command")(
      ...createsBots(bot),
      ...ownerStarts(bot, "Build the site"),
      ...answers(bot, "Building, I will tell you."),
      ...ownerStarts(bot, "What time is it?"),
      backgroundWorkReports(bot, "Build the site", "The build has 3 errors"),
      ...crashes,
      ...Story.turnStarts(bot, /Continue where you left off/),
      Story.call(Provider.steerTurn, {
        threadId: bot,
        text: /server restarted before you read the result.*3 errors/su,
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(bot)),
      Story.projection(bot, ({ runs }) => assert.equal(runs.at(-1)?.status, "completed")),
    ),
  );

  it.effect(
    "2ae2225fdb the owner's message waits, and says so, when every restart cut its start",
    () =>
      story("four")(
        ...createsBots(bot),
        Story.when(Thread.send(bot, "Call the hotel")),
        ...[1, 2, 3].flatMap(() => [
          Story.call(Provider.startTurn, { threadId: bot, text: /Call the hotel/ }),
          ...crashes,
        ]),
        Story.runs(bot, ["queued:held"]),
        Story.projection(bot, ({ turnItems }) =>
          assert.deepEqual(
            turnItems.flatMap((item) =>
              item.type === "system_notice" && item.nukoBotTool === true ? [item.title] : [],
            ),
            ["Not sent yet"],
          ),
        ),
        Story.when(Thread.send(bot, "Are you there?")),
        Story.turnReached(bot, /Call the hotel/),
        Story.call(Provider.steerTurn, { threadId: bot, text: /Are you there/ }),
        Story.succeed(Provider.steerTurn),
      ),
  );
});
