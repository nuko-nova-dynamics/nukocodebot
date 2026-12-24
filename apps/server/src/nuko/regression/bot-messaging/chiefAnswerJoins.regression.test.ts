import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";
import {
  answers,
  assertNoOwnerAuthority,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  QUEUE,
} from "./ownerChat.testkit.ts";

const asks = Thread.ref("bot-guide");
const chief = Thread.ref("bot-studio");
const answered = /> Merge it\?.*> A\. Yes/su;

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    providers: { codex: { reportsSteerAcceptance: true } },
  })(
    ...flat([
      createsBots(asks, chief),
      linkedTurnEnds(asks, "WORKER_DONE"),
      Story.turnStarts(asks, /WORKER_DONE/),
      steps,
    ]),
  );

const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-chief-answer-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const chiefAnswers = (delivery: "sent" | "delivered") =>
  Story.perform(
    "the chief answers the Bot's card",
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const { questionId } = yield* chat.ask({
        botThreadId: asks,
        question: "Merge it?",
        options: [{ label: "Yes" }, { label: "No" }],
        runId: null,
      });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const cards = yield* makeNukoQuestionDelivery({
        chat,
        projections: yield* ProjectionStore.ProjectionStoreV2,
        dispatch: orchestrator.dispatch,
        continuationPending: () => Effect.succeed(false),
        stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
      });
      yield* cards.answerAsBot({
        threadId: asks,
        questionId,
        answer: { option: 0 },
        answeredBy: { botThreadId: chief, name: "Studio" },
      });
      yield* cards.reconcile;
      assert.equal((yield* chat.delivery.find(questionId))?.delivery, delivery);
    }).pipe(Effect.provide(layerCards), Effect.scoped),
  );

// Regression for #285
describe("the chief's answer to a Bot's card", () => {
  it.effect("#285 joins the turn that runs, ahead of what waits, without the owner's say", () =>
    story(
      "joins",
      linkedTurnEnds(chief, "OTHER_DONE"),
      Story.turnStarts(chief, /OTHER_DONE/),
      messagesBot(chief, asks, "ONE", QUEUE),
      chiefAnswers("sent"),
      Story.call(Provider.steerTurn, { threadId: asks, text: answered }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(asks, { status: "completed" })),
      Story.perform("no owner authority", assertNoOwnerAuthority(asks)),
      Story.projection(asks, ({ runs, messages }) => {
        assert.deepEqual(
          runs.map((run) => run.status),
          ["running", "queued"],
        );
        const answer = messages.find((message) => answered.test(message.text));
        assert.deepInclude(answer, { createdBy: "agent", senderThreadId: chief });
      }),
      answers(asks, "Merged."),
      Story.turnStarts(asks, /ONE/),
    ),
  );

  it.effect("#285 waits when the turn waits for the owner", () =>
    story(
      "owner-first",
      Story.emit(Provider.approvalRequest(asks, { id: "request:may-i" })),
      chiefAnswers("sent"),
      Story.projection(asks, ({ runs, runtimeRequests }) => {
        assert.deepEqual(
          runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.equal(runtimeRequests[0]?.status, "pending");
      }),
    ),
  );
});
