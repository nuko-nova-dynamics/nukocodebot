import { describe, it } from "@effect/vitest";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import { Provider, Story } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import { deliverLaunchNotice } from "../../autoSettle/launchClaims.ts";
import {
  assertWaits,
  bot,
  joins,
  later,
  ownerAnswersACard,
  ownerStory,
  ownerWrites,
  story,
  threadSend,
} from "./coreOwner.testkit.ts";

const card = /Merge it/;
const opening = [
  ownerWrites("Check the deploy"),
  Story.call(Provider.startTurn, { threadId: bot, text: /Check the deploy/ }),
  later,
];
const runs = [Story.succeed(Provider.startTurn), Story.emit(Provider.turnRunning(bot))];
const answerNotDelivered = [
  Story.perform(
    "the server says that an answer was not delivered",
    Effect.gen(function* () {
      const { dispatch } = yield* Orchestrator.OrchestratorV2;
      yield* dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("nuko-undelivered:one"),
        threadId: bot,
        messageId: MessageId.make("nuko-undelivered:one"),
        text: "Your answer may not have arrived: ONE",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "system" }, outcome: "updated", summary: "ONE" },
        dispatchMode: { type: "queue_after_active" },
      });
    }),
  ),
  later,
];
const launchedThreadEnds = [
  Story.perform(
    "a launched thread ended",
    Effect.gen(function* () {
      yield* deliverLaunchNotice(
        yield* Orchestrator.OrchestratorV2,
        bot,
        ThreadId.make("thread:launched"),
        RunId.make("run:launched"),
        "completed",
      );
    }),
  ),
  later,
];

// Regression for c596b6fa5e3
describe.each([
  {
    what: "that an answer was not delivered",
    notice: answerNotDelivered,
    text: /may not have arrived/,
  },
  {
    what: "that a launched thread ended",
    notice: launchedThreadEnds,
    text: /The thread you launched/,
  },
])("the server's notice $what", ({ what, notice, text }) => {
  it.effect("c596b6fa5e3 joins the owner's turn once it runs", () =>
    ownerStory(
      `${what} alone`,
      { openEnded: true },
      opening,
      notice,
      runs,
      joins(text),
      assertWaits(),
    ),
  );

  it.effect("c596b6fa5e3 joins a running turn that holds the owner's card answer", () =>
    ownerStory(
      `${what} after a card`,
      { openEnded: true },
      opening,
      ownerAnswersACard,
      later,
      runs,
      joins(card),
      later,
      notice,
      joins(text),
      assertWaits(),
    ),
  );

  it.effect("c596b6fa5e3 joins right after a card answer that waited with it", () =>
    ownerStory(
      `${what} behind a card`,
      { openEnded: true },
      opening,
      ownerAnswersACard,
      later,
      notice,
      runs,
      joins(card),
      later,
      joins(text),
      assertWaits(),
    ),
  );
});

// Regression for c596b6fa5e3
describe("an agent's message and a turn that holds the owner's card answer", () => {
  it.effect("c596b6fa5e3 waits when the card answer opened the turn", () =>
    story(
      "card-opens",
      {},
      ownerAnswersACard,
      Story.call(Provider.startTurn, { threadId: bot, text: card }),
      threadSend("FROM_AGENT", "steer"),
      later,
      runs,
      later,
      assertWaits("FROM_AGENT"),
    ),
  );

  it.effect("c596b6fa5e3 waits when the card answer joined the turn as it began", () =>
    story(
      "card-joins",
      {},
      opening,
      ownerAnswersACard,
      threadSend("FROM_AGENT", "steer"),
      later,
      runs,
      joins(card),
      later,
      assertWaits("FROM_AGENT"),
    ),
  );
});
