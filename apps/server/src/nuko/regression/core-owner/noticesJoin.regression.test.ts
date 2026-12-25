import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { Provider, Story } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { deliverLaunchNotice } from "../../autoSettle/launchClaims.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";
import {
  assertWaits,
  bot,
  joins,
  later,
  ownerStory,
  ownerWrites,
  story,
  threadSend,
} from "./coreOwner.testkit.ts";

const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-notices-join-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const ownerAnswersACard = Story.perform(
  "the owner answers a card",
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const { questionId } = yield* chat.ask({
      botThreadId: bot,
      question: "Merge it?",
      options: [{ label: "Yes" }, { label: "No" }],
      runId: null,
    });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const delivery = yield* makeNukoQuestionDelivery({
      chat,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      dispatch: orchestrator.dispatch,
      continuationPending: () => Effect.succeed(false),
      stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
    });
    yield* delivery.answer({ threadId: bot, questionId, answer: { option: 0 }, client: "web" });
    yield* delivery.reconcile;
  }).pipe(Effect.provide(layerCards), Effect.scoped),
);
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
