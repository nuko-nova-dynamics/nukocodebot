import { describe, it } from "@effect/vitest";

import { Provider, Story, Thread } from "../../../../testkit/story/Story.ts";
import {
  answers,
  linkedTurnEnds,
  messagesBot,
  SEND_NOW,
  workflowEnds,
} from "../bot-messaging/ownerChat.testkit.ts";
import {
  assertAllRead,
  assertToldInChat,
  assertWaits,
  bot,
  crashes,
  done,
  joins,
  joinsUnread,
  other,
  othersTurnRuns,
  ownerStory,
  ownerWorks,
  ownerWrites,
  reaches,
  resumes,
  starts,
  story,
  updates,
} from "./coreOwner.testkit.ts";

const DEPLOY = "Check the deploy";
const POSTER = "And the poster?";
const poster = /And the poster/;
const isOpening = (text: RegExp) => Story.call(Provider.startTurn, { threadId: bot, text });
const workerEnd = /worker-1 completed/;
const launched = [ownerWrites(DEPLOY), starts(/Check the deploy/), answers(bot, "Launched.")];

// Regression for c596b6fa5e3
describe.each([
  { what: "a worker's end", text: workerEnd, sends: linkedTurnEnds(bot, "worker-1") },
  { what: "a workflow's end", text: /audit/, sends: workflowEnds(bot, "Launched.", "audit") },
])("$what, whose turn was opening when the server restarted", ({ what, text, sends }) => {
  it.effect("c596b6fa5e3 reaches the Bot", () =>
    ownerStory(
      what,
      {},
      launched,
      sends,
      isOpening(text),
      crashes,
      reaches(text),
      assertAllRead(DEPLOY),
    ),
  );
});

// Regression for c596b6fa5e3
describe("a message whose turn was opening when the server restarted", () => {
  it.effect("c596b6fa5e3 the end of a worker reaches the Bot after a planned update", () =>
    ownerStory(
      "planned-update",
      {},
      launched,
      linkedTurnEnds(bot, "worker-1"),
      isOpening(workerEnd),
      updates,
      reaches(workerEnd),
      assertAllRead(DEPLOY),
    ),
  );

  it.effect("c596b6fa5e3 the owner's reaches the Bot", () =>
    ownerStory(
      "owners",
      {},
      launched,
      ownerWrites(POSTER),
      isOpening(poster),
      crashes,
      reaches(poster),
      assertAllRead(DEPLOY, POSTER),
    ),
  );

  it.effect("c596b6fa5e3 another Bot's answer reaches the Bot that asked", () =>
    story(
      "answer",
      {},
      answers(other, "Read."),
      ownerWorks,
      messagesBot(bot, other, "What is the total?", SEND_NOW, true),
      Story.turnStarts(other, /What is the total/),
      done,
      answers(other, "The total is 42."),
      isOpening(/The total is 42/),
      crashes,
      reaches(/The total is 42/),
      assertAllRead(DEPLOY),
    ),
  );

  it.effect(
    "c596b6fa5e3 the owner's stays in line after four restarts, and the chat says so once",
    () =>
      ownerStory(
        "four-restarts",
        {},
        ownerWrites(POSTER),
        isOpening(poster),
        crashes,
        isOpening(poster),
        crashes,
        isOpening(poster),
        crashes,
        Story.advance("1 hour"),
        assertWaits(POSTER),
        assertToldInChat(1),
        crashes,
        assertWaits(POSTER),
        assertToldInChat(1),
        ownerWrites("Are you there?"),
        starts(poster),
        joins(/Are you there/),
        done,
        assertAllRead(POSTER, "Are you there?"),
      ),
  );
});

// Regression for c596b6fa5e3
describe.each([
  { agent: "with read receipts", receipts: true, handedOver: joinsUnread(poster) },
  {
    agent: "without read receipts",
    receipts: false,
    handedOver: [Story.call(Provider.steerTurn, { threadId: bot, text: poster })],
  },
])("what the owner wrote to an agent $agent", ({ agent, receipts, handedOver }) => {
  it.effect("c596b6fa5e3 reaches it when a restart cut the turn it was joining", () =>
    ownerStory(
      agent,
      { provider: { reportsSteerAcceptance: receipts } },
      ownerWorks,
      ownerWrites(POSTER),
      handedOver,
      crashes,
      reaches(poster),
      assertAllRead(DEPLOY, POSTER),
    ),
  );
});

// Regression for c596b6fa5e3
describe("what the owner wrote into a turn that a restart cut", () => {
  it.effect("c596b6fa5e3 reaches the Bot when another Bot had started that turn", () =>
    story(
      "others-turn",
      {},
      othersTurnRuns,
      answers(other, "Sent."),
      ownerWrites(POSTER),
      joinsUnread(poster),
      crashes,
      reaches(poster),
      assertAllRead(POSTER),
    ),
  );

  it.effect("c596b6fa5e3 reaches the Bot when it was to replace that turn", () =>
    ownerStory(
      "correction",
      {},
      ownerWorks,
      Story.when(Thread.restart(bot, "No, the blue one", { deliveryIntent: "restart" })),
      Story.call(Provider.interruptTurn, { threadId: bot }),
      crashes,
      reaches(/No, the blue one/),
      assertAllRead(DEPLOY, "No, the blue one"),
    ),
  );

  it.effect("c596b6fa5e3 reaches the Bot once when a second restart cuts the resumed turn", () =>
    ownerStory(
      "second-restart",
      {},
      ownerWorks,
      ownerWrites(POSTER),
      joinsUnread(poster),
      crashes,
      resumes,
      joinsUnread(poster),
      crashes,
      reaches(poster),
      crashes,
      assertAllRead(DEPLOY, POSTER),
    ),
  );

  it.effect("c596b6fa5e3 is not sent again when it was answered before the restart", () =>
    ownerStory("answered", {}, ownerWorks, done, crashes, assertAllRead(DEPLOY)),
  );
});
