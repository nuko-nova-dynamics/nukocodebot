import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import { EnvironmentId, RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { Story, type Steps } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";

const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-chief-answer-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

export const withCards = <E>(
  bot: ThreadId,
  label: string,
  use: (
    cards: Effect.Success<ReturnType<typeof makeNukoQuestionDelivery>>,
    chat: NukoBotChat.NukoBotChat["Service"],
    projection: OrchestrationV2ThreadProjection,
  ) => Effect.Effect<void, E, SqlClient.SqlClient>,
  readsLate = false,
): Steps =>
  Story.perform(
    label,
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* orchestrator.getThreadProjection(bot);
      let late = readsLate;
      const cards = yield* makeNukoQuestionDelivery({
        chat,
        projections: {
          ...store,
          getMessagesById: (threadId, ids) =>
            store.getMessagesById(threadId, ids).pipe(
              Effect.map((found) => {
                if (!late) return found;
                late = false;
                return new Map(
                  [...found].map(([id, message]) => [
                    id,
                    { ...message, runId: projection.runs[0]!.id },
                  ]),
                );
              }),
            ),
        },
        dispatch: orchestrator.dispatch,
        continuationPending: () => Effect.succeed(false),
        stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
      });
      yield* use(cards, chat, projection);
    }).pipe(Effect.provide(layerCards), Effect.scoped),
  );

export const postsCard = (bot: ThreadId, question: string, worker?: ThreadId): Steps =>
  withCards(bot, `${bot} asks on a card: ${question}`, (_, chat, { runs }) =>
    chat
      .ask({
        botThreadId: bot,
        question,
        options: [{ label: "Yes" }, { label: "No" }],
        runId: runs.find(({ status }) => status === "running")!.id,
        ...(worker === undefined
          ? {}
          : {
              source: {
                environmentId: EnvironmentId.make("env:linked-mac"),
                threadId: worker,
                requestId: RuntimeRequestId.make(`request:${worker}`),
                title: null,
                questions: [],
              },
            }),
      })
      .pipe(Effect.asVoid),
  );

const cardOf = Effect.fnUntraced(function* (bot: ThreadId, question: string) {
  const sql = yield* SqlClient.SqlClient;
  const [card] = yield* sql<{ readonly id: string }>`
    SELECT question_id AS id FROM nuko_bot_questions
    WHERE bot_thread_id = ${bot} AND question = ${question}
  `;
  return card!.id;
});

export const chiefAnswersCard = (bot: ThreadId, chief: ThreadId, question: string): Steps =>
  withCards(bot, `the chief answers: ${question}`, (cards, chat) =>
    Effect.gen(function* () {
      const questionId = yield* cardOf(bot, question);
      const answeredBy = { botThreadId: chief, name: "Studio" };
      yield* cards.answerAsBot({ threadId: bot, questionId, answer: { option: 0 }, answeredBy });
      yield* cards.reconcile;
      assert.deepEqual((yield* chat.delivery.find(questionId))?.answeredBy, answeredBy);
    }),
  );

export const ownerAnswersCard = (bot: ThreadId, question: string): Steps =>
  withCards(bot, `the owner answers: ${question}`, (cards) =>
    Effect.gen(function* () {
      const questionId = yield* cardOf(bot, question);
      yield* cards.answer({ threadId: bot, questionId, answer: { option: 0 }, client: "web" });
    }),
  );
