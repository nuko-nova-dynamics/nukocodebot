import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { nukoIsChiefQuestionWake } from "../../botChat/answerMessage.ts";
import {
  listNoticesNoLongerInReview,
  type NukoQueuedChiefNotice,
} from "../../botChat/chiefNotice.ts";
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
const notice = /posted a decision card.*Merge it\?/su;

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];

const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({
    name,
    openEnded: true,
    providers: { codex: { reportsSteerAcceptance: true, supportsResumeTurn: true } },
  })(
    ...flat([
      createsBots(asks),
      Story.when(Thread.create(chief, { title: chief, bot: "chief" })),
      linkedTurnEnds(asks, "WORKER_DONE"),
      Story.turnStarts(asks, /WORKER_DONE/),
      linkedTurnEnds(chief, "OTHER_DONE"),
      Story.turnStarts(chief, /OTHER_DONE/),
      steps,
    ]),
  );

const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-chief-sees-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
type Cards = Effect.Success<ReturnType<typeof makeNukoQuestionDelivery>>;
type Chat = NukoBotChat.NukoBotChat["Service"];
const withCards = <E>(
  label: string,
  use: (
    cards: Cards,
    chat: Chat,
    questionId: string,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<void, E>,
  readsEarlierTurn = false,
) =>
  Story.perform(
    label,
    Effect.gen(function* () {
      const chat = yield* NukoBotChat.NukoBotChat;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const { runs } = yield* orchestrator.getThreadProjection(chief);
      const cards = yield* makeNukoQuestionDelivery({
        chat,
        projections: {
          ...store,
          getMessagesById: (threadId, ids) =>
            store
              .getMessagesById(threadId, ids)
              .pipe(
                Effect.map((found) =>
                  readsEarlierTurn
                    ? new Map(
                        [...found].map(([id, message]) => [id, { ...message, runId: runs[0]!.id }]),
                      )
                    : found,
                ),
              ),
        },
        dispatch: orchestrator.dispatch,
        continuationPending: () => Effect.succeed(false),
        stopRequestedSince: nukoStopRequestedSince(sql),
      });
      const [card] = yield* sql<{ id: string }>`SELECT question_id AS id FROM nuko_bot_questions`;
      yield* use(cards, chat, card?.id ?? "", sql);
    }).pipe(Effect.provide(layerCards), Effect.scoped),
  );

const postsCard = withCards("a Bot posts a card for the chief", (cards, chat) =>
  Effect.gen(function* () {
    yield* chat.ask({
      botThreadId: asks,
      question: "Merge it?",
      options: [{ label: "Yes" }, { label: "No" }],
      runId: null,
      chiefReviewBotId: chief,
    });
    yield* cards.reconcile;
  }),
);
const cardIsWith = (whom: "chief" | "owner", readsEarlierTurn = false) =>
  withCards(
    `the card is with the ${whom}`,
    Effect.fnUntraced(function* (cards, chat, questionId) {
      yield* cards.reconcile;
      const card = yield* chat.delivery.find(questionId);
      assert.equal(card?.status, "open");
      assert.equal(card?.chiefReviewBotId === null ? "owner" : "chief", whom);
    }),
    readsEarlierTurn,
  );
const chiefAnswers = (cards: Cards, questionId: string) =>
  cards.answerAsBot({
    threadId: asks,
    questionId,
    answer: { option: 0 },
    answeredBy: { botThreadId: chief, name: "Studio" },
  });
const ownerAnswers = (cards: Cards, questionId: string) =>
  cards.answer({ threadId: asks, questionId, answer: { option: 1 }, client: "web" });

const noticeJoins = [
  postsCard,
  Story.call(Provider.steerTurn, { threadId: chief, text: notice }),
  Story.succeed(Provider.steerTurn),
];
const chiefWaitsForOwner = Story.emit(Provider.approvalRequest(chief, { id: "request:may-i" }));
const chiefQueue = (assertQueue: (texts: ReadonlyArray<string>) => void) =>
  Story.projection(chief, (projection) =>
    assertQueue(
      queuedRunsInDeliveryOrder(projection).map(
        (run) => projection.messages.find(({ id }) => id === run.userMessageId)?.text ?? "",
      ),
    ),
  );

// Regression for #410
describe("a card for a chief whose turn runs long", () => {
  it.effect("#410 joins that turn, and its 15 minutes start when the chief reads it", () =>
    story(
      "joins",
      messagesBot(asks, chief, "ONE", QUEUE),
      noticeJoins,
      Story.advance("20 minutes"),
      cardIsWith("chief"),
      Story.emit(Provider.steerUpdated(chief, { status: "completed" })),
      cardIsWith("chief"),
      Story.perform("no owner authority", assertNoOwnerAuthority(chief)),
      Story.advance("14 minutes"),
      cardIsWith("chief"),
      Story.advance("2 minutes"),
      cardIsWith("owner"),
      Story.projection(chief, ({ runs }) =>
        assert.deepEqual(
          runs.map((run) => run.status),
          ["running", "queued"],
        ),
      ),
    ),
  );

  it.effect("#410 gets a turn of its own when that turn ends before the chief read it", () =>
    story(
      "turn-ends",
      noticeJoins,
      answers(chief, "Finishing."),
      Story.call(Provider.startTurn, { threadId: chief, text: notice }),
      cardIsWith("chief"),
      cardIsWith("chief", true),
      Story.projection(chief, ({ messages }) =>
        assert.lengthOf(
          messages.filter(({ id }) => nukoIsChiefQuestionWake(id)),
          1,
        ),
      ),
    ),
  );

  it.effect("#410 has its 15 minutes when a resumed turn is the one that read it", () =>
    story(
      "resumed",
      answers(chief, "Done."),
      postsCard,
      Story.turnStarts(chief, notice),
      cardIsWith("chief"),
      Story.emit(Provider.turnInterrupted(chief, { promptDropped: true })),
      Story.when(Thread.continue(chief)),
      Story.advance("55 minutes"),
      cardIsWith("chief"),
      Story.turnStarts(chief, notice),
      cardIsWith("chief"),
      Story.advance("14 minutes"),
      cardIsWith("chief"),
      Story.advance("2 minutes"),
      cardIsWith("owner"),
      Story.projection(chief, ({ runs }) =>
        assert.deepEqual(
          runs.map((run) => run.status),
          ["completed", "interrupted", "running"],
        ),
      ),
    ),
  );

  it.effect("#410 starts the 15 minutes again when another turn turns out to be the reader", () =>
    story(
      "other-reader",
      answers(chief, "Done."),
      postsCard,
      Story.turnStarts(chief, notice),
      cardIsWith("chief"),
      Story.advance("14 minutes"),
      Story.emit(Provider.turnInterrupted(chief, { promptDropped: true })),
      Story.when(Thread.continue(chief)),
      Story.turnStarts(chief, notice),
      Story.advance("50 minutes"),
      cardIsWith("chief"),
      Story.advance("16 minutes"),
      cardIsWith("owner"),
      Story.projection(chief, ({ runs }) => assert.lengthOf(runs, 3)),
    ),
  );

  it.effect("#410 counts a resumed turn that read it and was cut off in its turn", () =>
    story(
      "resumed-twice",
      answers(chief, "Done."),
      postsCard,
      Story.turnStarts(chief, notice),
      Story.emit(Provider.turnInterrupted(chief, { promptDropped: true })),
      Story.when(Thread.continue(chief)),
      Story.advance("59 minutes"),
      Story.turnStarts(chief, notice),
      Story.emit(Provider.turnInterrupted(chief)),
      Story.when(Thread.continue(chief)),
      Story.call(Provider.resumeTurn, { threadId: chief }),
      Story.advance("2 minutes"),
      cardIsWith("chief"),
      Story.projection(chief, ({ runs }) => assert.lengthOf(runs, 4)),
    ),
  );

  it.effect("#410 stays with a chief who read it just before the 60 minutes ran out", () =>
    story(
      "read-late",
      noticeJoins,
      Story.advance("59 minutes"),
      Story.emit(Provider.steerUpdated(chief, { status: "completed" })),
      Story.advance("2 minutes"),
      cardIsWith("chief"),
      Story.advance("16 minutes"),
      cardIsWith("owner"),
      Story.projection(chief, ({ runs }) => assert.lengthOf(runs, 1)),
    ),
  );

  it.effect(
    "#410 goes to the owner after 60 minutes unread, and the chief can still take it back",
    () =>
      story(
        "unread",
        noticeJoins,
        Story.advance("59 minutes"),
        cardIsWith("chief"),
        Story.advance("2 minutes"),
        cardIsWith("owner"),
        withCards(
          "the chief answers it",
          Effect.fnUntraced(function* (cards, chat, questionId) {
            assert.isTrue((yield* chiefAnswers(cards, questionId)).accepted);
            assert.equal((yield* chat.delivery.find(questionId))?.answeredBy?.name, "Studio");
          }),
        ),
      ),
  );

  it.effect("#410 cannot be taken back once the owner answered it", () =>
    story(
      "owner-first",
      noticeJoins,
      Story.advance("61 minutes"),
      cardIsWith("owner"),
      withCards(
        "the owner answers before the chief",
        Effect.fnUntraced(function* (cards, chat, questionId) {
          yield* ownerAnswers(cards, questionId);
          assert.isFalse((yield* chiefAnswers(cards, questionId)).accepted);
          const card = yield* chat.delivery.find(questionId);
          assert.isNull(card?.answeredBy);
          assert.deepEqual(card?.answer, { option: 1 });
        }),
      ),
    ),
  );

  it.effect("#410 stays the owner's when the chief passed it on", () =>
    story(
      "passed-on",
      noticeJoins,
      withCards(
        "the chief passes it on, then answers",
        Effect.fnUntraced(function* (cards, chat, questionId) {
          yield* chat.escalateToOwner(questionId);
          const refused = yield* Effect.flip(chiefAnswers(cards, questionId));
          assert.match(refused.message, /^Only .* can answer this card\.$/u);
        }),
      ),
    ),
  );

  it.effect("#410 stays the owner's when the chief passes it on after the time ran out", () =>
    story(
      "passed-on-late",
      noticeJoins,
      Story.advance("61 minutes"),
      cardIsWith("owner"),
      withCards(
        "the chief passes it on, then answers",
        Effect.fnUntraced(function* (cards, chat, questionId) {
          assert.isFalse(yield* chat.escalateToOwner(questionId));
          const refused = yield* Effect.flip(chiefAnswers(cards, questionId));
          assert.match(refused.message, /^Only .* can answer this card\.$/u);
        }),
      ),
    ),
  );

  it.effect("#410 keeps 60 minutes for a card posted before the longer limit", () =>
    story(
      "older-card",
      noticeJoins,
      Story.perform(
        "the card has the old limit",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE nuko_bot_questions SET chief_review_until = created_at`;
          assert.lengthOf(yield* sql`SELECT 1 FROM nuko_bot_questions`, 1);
        }),
      ),
      Story.advance("59 minutes"),
      cardIsWith("chief"),
      Story.advance("2 minutes"),
      cardIsWith("owner"),
    ),
  );

  it.effect("#410 waits right behind the owner's message when the turn takes no messages", () =>
    story(
      "waits",
      messagesBot(asks, chief, "ONE", QUEUE),
      linkedTurnEnds(chief, "TWO_DONE"),
      chiefWaitsForOwner,
      Story.when(Thread.queue(chief, "THREE")),
      messagesBot(asks, chief, "FOUR", QUEUE),
      postsCard,
      chiefQueue((texts) => {
        assert.lengthOf(texts, 5);
        assert.equal(texts[0], "THREE");
        assert.match(texts[1]!, notice);
      }),
    ),
  );

  it.effect.each([
    {
      how: "went on to the owner",
      settles: [Story.advance("61 minutes"), cardIsWith("owner")],
    },
    {
      how: "was answered",
      settles: [
        withCards("the owner answers", (cards, _chat, questionId) =>
          ownerAnswers(cards, questionId).pipe(Effect.andThen(cards.reconcile)),
        ),
      ],
    },
    {
      how: "was closed",
      settles: [
        withCards("the owner dismisses it", (cards, _chat, questionId) =>
          cards.dismiss({ threadId: asks, questionId }).pipe(Effect.andThen(cards.reconcile)),
        ),
      ],
    },
  ])("#410 leaves the chief's queue once it $how", ({ how, settles }) =>
    story(
      how,
      messagesBot(asks, chief, "ONE", QUEUE),
      chiefWaitsForOwner,
      postsCard,
      chiefQueue((texts) => assert.lengthOf(texts, 2)),
      settles,
      Story.projection(chief, ({ runs }) => {
        const waiting = runs.filter((run) => run.status === "queued");
        assert.lengthOf(waiting, 1);
        assert.isFalse(nukoIsChiefQuestionWake(waiting[0]!.userMessageId));
      }),
      chiefQueue((texts) => assert.include(texts[0], "ONE")),
    ),
  );

  it.effect("#410 finds a leftover notice by its message, as reading every run does", () =>
    story(
      "by-index",
      chiefWaitsForOwner,
      postsCard,
      withCards(
        "both ways find it",
        Effect.fnUntraced(function* (_cards, chat, questionId, sql) {
          const byEveryRun = sql<NukoQueuedChiefNotice>`
            SELECT run.thread_id AS "chiefId", run.run_id AS "runId"
            FROM orchestration_v2_projection_runs AS run
            JOIN orchestration_v2_projection_messages AS message ON message.run_id = run.run_id
            WHERE run.status = 'queued' AND message.message_id LIKE 'nuko-chief-question:%'
              AND NOT EXISTS (
                SELECT 1 FROM nuko_bot_questions AS card
                WHERE card.question_id = substr(message.message_id, length('nuko-chief-question:') + 1)
                  AND card.status = 'open' AND card.chief_review_bot_id IS NOT NULL
              )
          `;
          const byMessage = listNoticesNoLongerInReview(sql);
          assert.deepEqual([yield* byEveryRun, yield* byMessage], [[], []]);
          yield* chat.escalateToOwner(questionId, "time");
          assert.lengthOf(yield* byMessage, 1);
          assert.deepEqual(yield* byMessage, yield* byEveryRun);
        }),
      ),
    ),
  );
});

const LATER = "Then the menu";
const ownerQueues = Story.when(Thread.queue(chief, LATER));
const ownerSendsForAnotherModel = Story.when(
  Thread.send(chief, "And the poster?", {
    creationSource: "mobile",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "other" },
  }),
);
const starts = (text: RegExp) => Story.turnStarts(chief, text);
const assertWaiting = (...texts: ReadonlyArray<RegExp>) =>
  chiefQueue((waiting) => {
    assert.lengthOf(waiting, texts.length);
    for (const text of texts) assert.isTrue(waiting.some((candidate) => text.test(candidate)));
  });

// Regression for c596b6fa5e3
describe("a card for the chief beside other messages that wait", () => {
  it.effect("c596b6fa5e3 joins a long turn although the owner queued a message for later", () =>
    story(
      "queued-for-later",
      ownerQueues,
      noticeJoins,
      Story.emit(Provider.steerUpdated(chief, { status: "completed" })),
      cardIsWith("chief"),
      assertWaiting(/Then the menu/),
      answers(chief, "Passed on."),
      starts(/Then the menu/),
    ),
  );

  it.effect("c596b6fa5e3 waits when a message the owner sent normally could not join", () =>
    story(
      "queued-and-sent",
      ownerQueues,
      ownerSendsForAnotherModel,
      postsCard,
      assertWaiting(/Then the menu/, /And the poster/, notice),
      answers(chief, "Finishing."),
      starts(/Then the menu/),
      cardIsWith("chief"),
    ),
  );

  it.effect("c596b6fa5e3 is the next turn before what another Bot sent earlier", () =>
    story(
      "before-others",
      messagesBot(asks, chief, "ONE", QUEUE),
      chiefWaitsForOwner,
      postsCard,
      assertWaiting(/ONE/, notice),
      answers(chief, "Finishing."),
      starts(notice),
      assertWaiting(/ONE/),
    ),
  );

  it.effect("c596b6fa5e3 gets its own turn after the owner's Stop, which holds the rest", () =>
    story(
      "after-a-stop",
      messagesBot(asks, chief, "ONE", QUEUE),
      chiefWaitsForOwner,
      postsCard,
      assertWaiting(/ONE/, notice),
      Story.when(Thread.interrupt(chief, { holdQueue: true })),
      Story.turnInterrupts(chief),
      Story.call(Provider.startTurn, { threadId: chief, text: notice }),
      cardIsWith("chief"),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(chief)),
      cardIsWith("chief"),
      answers(chief, "Passed on."),
      Story.advance("1 hour"),
      assertWaiting(/ONE/),
    ),
  );
});
