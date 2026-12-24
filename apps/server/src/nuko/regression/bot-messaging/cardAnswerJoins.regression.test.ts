import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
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
const story = (name: string, reportsSteerAcceptance: boolean, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    providers: { codex: { driver: "codex", reportsSteerAcceptance } },
  })(...flat(createsBots(asks, follows)), ...flat(steps));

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
const assertRuns = (bot: ThreadId, ...expected: ReadonlyArray<string>) =>
  Story.projection(bot, ({ runs }) =>
    assert.deepEqual(
      runs.map((run) => run.status),
      [...expected],
    ),
  );
const bothWork = [
  linkedTurnEnds(asks, "WORKER_DONE"),
  Story.turnStarts(asks, /WORKER_DONE/),
  messagesBot(asks, follows, "Is it ready?", QUEUE),
  Story.turnStarts(follows, /Is it ready/),
];

// Regression for #271
describe("the owner's answer to a card two Bots share", () => {
  it.effect("#271 joins the running turn of both, whatever started it", () =>
    story(
      "shared-card",
      true,
      bothWork,
      ownerAnswersTheSharedCard,
      reads(asks),
      reads(follows),
      assertRuns(asks, "running"),
      assertRuns(follows, "running"),
      answers(follows, "Merging it."),
    ),
  );

  it.effect("#271 joins although another message has waited in the queue for long", () =>
    story(
      "behind-a-queue",
      true,
      bothWork,
      messagesBot(asks, follows, "And the tests?", QUEUE),
      Story.advance("10 minutes"),
      ownerAnswersTheSharedCard,
      reads(asks),
      reads(follows),
      assertRuns(follows, "running", "queued"),
    ),
  );

  it.effect("#271 waits for the next turn when the agent does not report what it read", () =>
    story(
      "no-receipts",
      false,
      bothWork,
      ownerAnswersTheSharedCard,
      assertRuns(asks, "running", "queued"),
      answers(asks, "Done."),
      Story.turnStarts(asks, /Merge it\?.*Yes/su),
    ),
  );

  it.effect("#271 is not taken for read when the turn ends between two looks at it", () =>
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const { questionId } = yield* chat.ask({
        botThreadId: asks,
        question: "Merge it?",
        options: [{ label: "Yes" }, { label: "No" }],
        runId: null,
      });
      const oldTurn = RunId.make("run-old");
      const nextTurn = RunId.make("run-next");
      let sent = false;
      let looks = 0;
      const delivery = yield* makeNukoQuestionDelivery({
        chat,
        projections: {
          findThread: () =>
            Effect.succeed({ id: asks, archivedAt: null, deletedAt: null } as never),
          getMessagesById: (_thread, ids) =>
            Effect.sync(
              () =>
                new Map(
                  sent ? ids.map((id) => [id, { runId: looks++ === 0 ? oldTurn : nextTurn }]) : [],
                ) as never,
            ),
          getRun: (_thread, id) =>
            Effect.succeed({ id, status: id === oldTurn ? "completed" : "queued" } as never),
          findFirstManualContinuation: () => Effect.succeed(undefined as never),
          getThreadRecords: () =>
            Effect.succeed({ runs: [], turnItems: [], providerTurns: [], attempts: [] } as never),
          hasRunInterruptRequest: () => Effect.succeed(false),
        },
        dispatch: () =>
          Effect.sync(() => {
            sent = true;
            return { sequence: 1 } as never;
          }),
        continuationPending: () => Effect.succeed(false),
        stopRequestedSince: () => Effect.succeed(false),
      });
      yield* delivery.answer({ threadId: asks, questionId, answer: { option: 0 }, client: "web" });
      yield* delivery.reconcile;
      assert.strictEqual((yield* chat.questionState(questionId))?.delivery, "sent");
    }).pipe(Effect.provide(layerCards.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))),
  );
});
