import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { steerTaken } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import {
  isIncognitoActiveForTurn,
  resetMemoryControlStoreForTest,
} from "../../memory/controlRules.ts";
import { swapNukoOwner } from "../../owner.ts";
import { swapBotDecidesOffTheRecord } from "../../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const bot = Thread.ref("bot-guide");
const ASKS = "Off the record: which gift should I buy?";
const JOINS = "Also, do not log\nthis: the ring is silver.";
const ORDINARY = "Which plan is cheaper?";

const story = (name: string) => Story.make({ name, continueThreadsAfterServerUpdate: true });
const at = (iso: string) =>
  Story.perform(`the clock reads ${iso}`, TestClock.setTime(Date.parse(iso)));
const FIVE_PM = "2026-07-01T21:00:00.000Z";
const createsBot = [at(FIVE_PM), Story.when(Thread.create(bot, { title: "Guide", bot: true }))];
const starts = (text: string): Steps => [
  Story.when(Thread.send(bot, text)),
  ...Story.turnStarts(bot),
];
const joins = (text: string): Steps => [Story.when(Thread.steer(bot, text)), ...steerTaken(bot)];
const crashes = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.advance("5 seconds"),
];
const answers = [
  Story.emit(Provider.assistantMessage(bot, "The blue one.", { phase: "final_answer" })),
  Story.emit(Provider.turnCompleted(bot)),
];
const chatFromTopToBottom = ({ turnItems }: OrchestrationV2ThreadProjection) =>
  turnItems
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .flatMap((item) =>
      item.type === "user_message"
        ? [item.text]
        : item.type === "assistant_message"
          ? [item.text]
          : item.type === "system_notice" && item.nukoBotTool === true
            ? [item.message]
            : [],
    );
const line = (until: string, words: string) =>
  `Off the record until ${until}. No new memories from here. You wrote "${words}".`;
const lineIsUnderItsMessage = Story.projection(bot, (projection) => {
  const chat = chatFromTopToBottom(projection);
  assert.strictEqual(chat[chat.indexOf(JOINS) + 1], line("6:00 PM", "do not log this"));
});

beforeEach(() => swapNukoOwner({ name: "Sam", pronouns: "they", timeZone: "America/New_York" }));
afterEach(resetMemoryControlStoreForTest);

// Regression for 6c1cce9906
describe("the chat says when a message turns saving off", () => {
  it.effect("6c1cce9906 one line under the message that starts a turn, and none for others", () =>
    story("off-the-record-start")(
      ...createsBot,
      starts(ORDINARY),
      ...answers,
      starts(ASKS),
      ...answers,
      starts(ORDINARY),
      ...answers,
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [
          ORDINARY,
          "The blue one.",
          ASKS,
          line("6:00 PM", "Off the record"),
          "The blue one.",
          ORDINARY,
          "The blue one.",
        ]),
      ),
    ),
  );

  it.effect("6c1cce9906 one line under a message that joins a running turn", () =>
    story("off-the-record-joins")(
      ...createsBot,
      starts(ORDINARY),
      joins(JOINS),
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [
          ORDINARY,
          JOINS,
          line("6:00 PM", "do not log this"),
        ]),
      ),
    ),
  );

  it.effect("6c1cce9906 the line stays under its message when another one is right behind it", () =>
    story("off-the-record-two-join")(
      ...createsBot,
      starts(ORDINARY),
      Story.when(Thread.steer(bot, JOINS), Thread.steer(bot, "And is it in stock?")),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [
          ORDINARY,
          JOINS,
          line("6:00 PM", "do not log this"),
          "And is it in stock?",
        ]),
      ),
    ),
  );

  it.effect("6c1cce9906 the line follows a joined message that the Bot reads later", () =>
    Story.make({
      name: "off-the-record-follows",
      providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
    })(
      ...createsBot,
      starts(ORDINARY),
      Story.when(Thread.steer(bot, JOINS)),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.assistantMessage(bot, "Still looking.")),
      Story.emit(Provider.steerUpdated(bot, { status: "completed", atPromptStart: true })),
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [
          ORDINARY,
          "Still looking.",
          JOINS,
          line("6:00 PM", "do not log this"),
        ]),
      ),
    ),
  );

  it.effect("6c1cce9906 the line stays under a message that waits for the next turn", () =>
    Story.make({
      name: "off-the-record-waits",
      providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
    })(
      ...createsBot,
      starts(ORDINARY),
      Story.when(Thread.steer(bot, "And is it in stock?")),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.steer(bot, JOINS)),
      Story.call(Provider.steerTurn, { threadId: bot }),
      Story.succeed(Provider.steerTurn),
      ...answers,
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [
          ORDINARY,
          JOINS,
          line("6:00 PM", "do not log this"),
          "The blue one.",
          "And is it in stock?",
        ]),
      ),
      Story.call(Provider.startTurn, { threadId: bot, text: /in stock/ }),
      lineIsUnderItsMessage,
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(bot)),
      Story.call(Provider.steerTurn, { threadId: bot, text: /ring is silver/ }),
      lineIsUnderItsMessage,
      Story.succeed(Provider.steerTurn),
      lineIsUnderItsMessage,
      Story.emit(Provider.steerUpdated(bot, { status: "completed", atPromptStart: true })),
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [
          ORDINARY,
          "The blue one.",
          "And is it in stock?",
          JOINS,
          line("6:00 PM", "do not log this"),
        ]),
      ),
    ),
  );

  it.effect("6c1cce9906 a second such message gets its own line with the later end", () =>
    story("off-the-record-extends")(
      ...createsBot,
      starts(ASKS),
      ...answers,
      Story.advance("20 minutes"),
      starts(JOINS),
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [
          ASKS,
          line("6:00 PM", "Off the record"),
          "The blue one.",
          JOINS,
          line("6:20 PM", "do not log this"),
        ]),
      ),
    ),
  );

  it.effect("6c1cce9906 a restart while the turn starts leaves one line, with the true end", () =>
    story("off-the-record-restart")(
      ...createsBot,
      Story.when(Thread.send(bot, ASKS)),
      Story.call(Provider.startTurn, { threadId: bot }),
      Story.advance("10 minutes"),
      ...crashes,
      ...Story.turnStarts(bot, /which gift/),
      Story.projection(bot, (projection) => {
        const lines = chatFromTopToBottom(projection).filter((text) =>
          text.startsWith("Off the record until"),
        );
        assert.deepEqual(lines, [line("6:10 PM", "Off the record")]);
      }),
    ),
  );

  it.effect("6c1cce9906 a thread that is no Bot's chat gets no line", () =>
    story("off-the-record-worker")(
      at(FIVE_PM),
      Story.when(Thread.create(bot, { title: "Worker" })),
      starts(ORDINARY),
      joins(JOINS),
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [ORDINARY, JOINS]),
      ),
    ),
  );

  it.effect("6c1cce9906 a line that cannot be written stops neither the turn nor the hour", () =>
    story("off-the-record-unwritable")(
      ...createsBot,
      Story.perform(
        "the database refuses the line",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`CREATE TRIGGER refuse_line BEFORE INSERT ON orchestration_v2_turn_item_positions
            WHEN NEW.turn_item_id LIKE 'turn-item:nuko-off-the-record:%' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
        }),
      ),
      starts(ASKS),
      Story.perform(
        "saving is off",
        Effect.sync(() =>
          assert.isTrue(isIncognitoActiveForTurn(bot, "", Date.parse(FIVE_PM) + 59 * 60_000)),
        ),
      ),
      ...answers,
      Story.projection(bot, (projection) =>
        assert.deepEqual(chatFromTopToBottom(projection), [ASKS, "The blue one."]),
      ),
    ),
  );
});
