import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { nukoSubjectKey } from "../../botChat/askSource.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";
import { answers, createsBots, linkedTurnEnds, messagesBot, QUEUE } from "./ownerChat.testkit.ts";

const asks = Thread.ref("bot-guide");
const follows = Thread.ref("bot-studio");
const pullRequest = nukoSubjectKey("https://github.com/acme/site/pull/7")!;

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(createsBots(asks, follows)), ...flat(steps));

const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-card-joins-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const ownerAnswersTheSharedCard = Story.perform(
  "the owner answers one card that both Bots asked for",
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const { questionId } = yield* chat.ask({
      botThreadId: asks,
      question: "Merge it?",
      options: [{ label: "Yes" }, { label: "No" }],
      runId: null,
      subject: pullRequest,
    });
    yield* chat.subjects.follow(follows, pullRequest, { questionId, owner: "Guide" });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const delivery = yield* makeNukoQuestionDelivery({
      chat,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      dispatch: orchestrator.dispatch,
      continuationPending: () => Effect.succeed(false),
      stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
    });
    yield* delivery.answer({ threadId: asks, questionId, answer: { option: 0 }, client: "web" });
    yield* delivery.reconcile;
  }).pipe(Effect.provide(layerCards), Effect.scoped),
);
const reads = (bot: ThreadId) => [
  Story.call(Provider.steerTurn, { threadId: bot, text: /Merge it\?.*Yes/su }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
];
const assertNothingWaits = (bot: ThreadId) =>
  Story.projection(bot, ({ runs }) =>
    assert.deepEqual(
      runs.map((run) => run.status),
      ["running"],
    ),
  );

// Regression for #271
describe("the owner's answer to a card two Bots share", () => {
  it.effect("#271 joins the running turn of both, whatever started it", () =>
    story(
      "shared-card",
      linkedTurnEnds(asks, "WORKER_DONE"),
      Story.turnStarts(asks, /WORKER_DONE/),
      messagesBot(asks, follows, "Is it ready?", QUEUE),
      Story.turnStarts(follows, /Is it ready/),
      ownerAnswersTheSharedCard,
      reads(asks),
      reads(follows),
      assertNothingWaits(asks),
      assertNothingWaits(follows),
      answers(follows, "Merging it."),
    ),
  );
});
