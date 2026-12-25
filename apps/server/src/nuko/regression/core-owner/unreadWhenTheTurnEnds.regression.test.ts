import { assert, describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import { messagesBot, QUEUE } from "../bot-messaging/ownerChat.testkit.ts";
import {
  assertAllRead,
  assertToldInChat,
  assertWaits,
  bot,
  crashes,
  done,
  fails,
  joins,
  joinsUnread,
  later,
  other,
  otherBotStops,
  othersTurnRuns,
  ownerStops,
  ownerStory,
  ownerWorks,
  ownerWrites,
  starts,
  story,
  theTurnStops,
} from "./coreOwner.testkit.ts";

const DEPLOY = "Check the deploy";
const POSTER = "And the poster?";
const poster = /And the poster/;
const hitsTheLimit = Story.emit(
  Provider.turnFailed(bot, {
    message: "Usage limit reached",
    class: "usage_limit",
    resetInMs: 60 * 60_000,
  }),
);
const doesNotOpen = [
  Story.call(Provider.startTurn, { threadId: bot, text: poster }),
  Story.fail(Provider.startTurn, Provider.startError("connection refused")),
];

// Regression for c596b6fa5e3
describe.each([
  { how: "completes", end: done },
  { how: "fails", end: fails },
  { how: "is stopped by that Bot", end: [otherBotStops, theTurnStops] },
])("the owner's unread message, when the turn of another Bot $how", ({ how, end }) => {
  it.effect("c596b6fa5e3 is the next turn, before what other Bots queued", () =>
    story(
      how,
      {},
      othersTurnRuns,
      messagesBot(other, bot, "TWO", QUEUE, false),
      ownerWrites(POSTER),
      joinsUnread(poster),
      end,
      Story.advance("5 seconds"),
      starts(poster),
      done,
      starts(/TWO/),
      done,
      assertAllRead(POSTER),
    ),
  );
});

// Regression for c596b6fa5e3
describe("the owner's unread message, when the turn of another Bot hits the usage limit", () => {
  it.effect("c596b6fa5e3 runs once the limit resets", () =>
    story(
      "limit",
      {},
      othersTurnRuns,
      ownerWrites(POSTER),
      joinsUnread(poster),
      hitsTheLimit,
      Story.advance("59 minutes"),
      assertWaits(POSTER),
      Story.advance("2 minutes"),
      starts(poster),
      done,
      assertAllRead(POSTER),
    ),
  );
});

// Regression for c596b6fa5e3
describe("the owner's message", () => {
  it.effect("c596b6fa5e3 to an idle Bot at its usage limit runs once, after the reset", () =>
    ownerStory(
      "idle-at-the-limit",
      {},
      ownerWorks,
      hitsTheLimit,
      ownerWrites(POSTER),
      assertWaits(POSTER),
      Story.advance("61 minutes"),
      starts(poster),
      done,
    ),
  );

  it.effect("c596b6fa5e3 goes first when his 'stop and send' ends the turn it had joined", () =>
    ownerStory(
      "owner-replaces",
      { provider: { capabilities: { turns: { supportsSteeringByInterruptRestart: false } } } },
      ownerWorks,
      ownerWrites(POSTER),
      joinsUnread(poster),
      later,
      Story.when(Thread.restart(bot, "Do the header first", { deliveryIntent: "restart" })),
      theTurnStops,
      starts(poster),
      joins(/Do the header first/),
      Story.projection(bot, ({ runs, messages }) =>
        assert.deepEqual(
          messages.flatMap(({ role, runId, text }) =>
            role === "user" && runId === runs.at(-1)!.id ? [text] : [],
          ),
          [POSTER, "Do the header first"],
        ),
      ),
      done,
      assertAllRead(DEPLOY, POSTER, "Do the header first"),
    ),
  );

  it.effect(
    "c596b6fa5e3 stays in line after his own Stop, over a restart too, until his next word",
    () =>
      ownerStory(
        "owner-stops",
        {},
        ownerWorks,
        ownerWrites(POSTER),
        joinsUnread(poster),
        ownerStops,
        theTurnStops,
        crashes,
        Story.advance("1 hour"),
        assertWaits(POSTER),
        ownerWrites("Go on"),
        starts(poster),
        joins(/Go on/),
        done,
        assertAllRead(DEPLOY, POSTER, "Go on"),
      ),
  );

  it.effect("c596b6fa5e3 runs next when an agent without read receipts could not take it", () =>
    ownerStory(
      "handover-fails",
      { openEnded: true, provider: { reportsSteerAcceptance: false } },
      ownerWorks,
      ownerWrites(POSTER),
      Array.from({ length: 5 }, () => [
        Story.call(Provider.steerTurn, { threadId: bot, text: poster }),
        Story.fail(Provider.steerTurn, Provider.steerError("socket closed")),
        Story.advance("1 minute"),
      ]),
      done,
      starts(poster),
      done,
      assertAllRead(DEPLOY, POSTER),
    ),
  );

  it.effect(
    "c596b6fa5e3 that never opens a turn is tried 3 times, told once, and tried on his next word",
    () =>
      ownerStory(
        "never-opens",
        { openEnded: true },
        ownerWrites(POSTER),
        doesNotOpen,
        Story.advance("2 minutes"),
        doesNotOpen,
        Story.advance("2 minutes"),
        doesNotOpen,
        Story.advance("1 hour"),
        assertWaits(POSTER),
        assertToldInChat(1),
        ownerWrites("Try again"),
        starts(poster),
        joins(/Try again/),
        done,
        assertAllRead(POSTER, "Try again"),
      ),
  );
});

// Regression for c596b6fa5e3
describe("a turn that another Bot stops after it read the owner's message", () => {
  it.effect(
    "c596b6fa5e3 answers both messages, in order, instead of saying that there is no answer",
    () =>
      story(
        "read-then-stopped",
        {},
        ownerWorks,
        ownerWrites(POSTER),
        joinsUnread(poster),
        otherBotStops,
        theTurnStops,
        starts(/Check the deploy/),
        joins(poster),
        done,
        assertAllRead(DEPLOY, POSTER),
        assertToldInChat(0),
        crashes,
        assertToldInChat(0),
      ),
  );
});
