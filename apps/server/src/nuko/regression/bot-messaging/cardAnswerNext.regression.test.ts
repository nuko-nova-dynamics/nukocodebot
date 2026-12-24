import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoSubjectKey } from "../../botChat/askSource.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";
import { nukoDeriveBotTurnTaskGrant } from "../../constitution/propagate.ts";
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
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-card-next-" })),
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
const hearsOfIt = (bot: ThreadId) => [
  Story.call(Provider.steerTurn, {
    threadId: bot,
    text: /answered your card "Merge it\?": "Yes"\..*next turn/su,
  }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
];
const answerIsNext = (bot: ThreadId) => Story.turnStarts(bot, /> Merge it\?.*> A\. Yes/su);
const starts = (bot: ThreadId, text: string) => [
  linkedTurnEnds(bot, text),
  Story.turnStarts(bot, new RegExp(text, "u")),
];

// Regression for #271
describe("the owner's answer to a card", () => {
  it.effect(
    "#271 is the next turn of both Bots that share the card, and both hear of it at once",
    () =>
      story(
        "shared-card",
        starts(asks, "WORKER_DONE"),
        messagesBot(asks, follows, "Is it ready?", QUEUE),
        Story.turnStarts(follows, /Is it ready/),
        ["ONE", "TWO", "THREE"].map((text) => messagesBot(follows, asks, text, QUEUE)),
        linkedTurnEnds(asks, "SECOND_WORKER_DONE"),
        ownerAnswersTheSharedCard,
        hearsOfIt(asks),
        hearsOfIt(follows),
        answers(asks, "Finishing."),
        answerIsNext(asks),
        Story.perform(
          "the turn with the answer carries the owner's approval",
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const shell = yield* threads.getThreadShell(asks);
            const derived = yield* nukoDeriveBotTurnTaskGrant(asks, {
              callerRun: { id: shell!.activeRunId!, enteredAt: Number.MAX_SAFE_INTEGER },
              threads,
            });
            assert.include(derived?.ownerText, "A. Yes");
          }),
        ),
        answers(asks, "Merged."),
        Story.turnStarts(asks, /ONE/),
      ),
  );

  it.effect("#271 waits only for what the owner wrote before it", () =>
    story(
      "after-the-owner",
      starts(asks, "WORKER_DONE"),
      starts(follows, "OTHER_DONE"),
      messagesBot(follows, asks, "ONE", QUEUE),
      Story.advance("1 second"),
      Story.when(Thread.queue(asks, "Look at the tests first")),
      Story.advance("1 second"),
      ownerAnswersTheSharedCard,
      hearsOfIt(asks),
      hearsOfIt(follows),
      Story.advance("1 second"),
      Story.when(Thread.queue(asks, "And then rest")),
      Story.projection(asks, ({ runs }) => assert.lengthOf(runs, 5)),
      answers(asks, "Finishing."),
      Story.turnStarts(asks, /Look at the tests first/),
      answers(asks, "Looked."),
      answerIsNext(asks),
      answers(asks, "Merged."),
      Story.turnStarts(asks, /ONE/),
    ),
  );

  it.effect("#271 does not keep another Bot's answer from it", () =>
    story(
      "asked-meanwhile",
      starts(asks, "WORKER_DONE"),
      messagesBot(asks, follows, "Is it ready?", QUEUE),
      Story.turnStarts(follows, /Is it ready/),
      ownerAnswersTheSharedCard,
      hearsOfIt(follows),
      answers(follows, "It is ready."),
      Story.projection(asks, ({ messages }) =>
        assert.isTrue(messages.some((message) => message.text.includes("It is ready."))),
      ),
    ),
  );

  it.effect("#271 leaves no note behind for a turn that ended meanwhile", () =>
    story(
      "note-too-late",
      starts(asks, "WORKER_DONE"),
      answers(asks, "Done."),
      Story.perform(
        "a note for the turn that ended is refused",
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { runs } = yield* orchestrator.getThreadProjection(asks);
          const refused = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("late-note"),
              threadId: asks,
              messageId: MessageId.make("nuko-list-only:card-answered:q-1:0"),
              text: "The owner answered your card.",
              attachments: [],
              notification: {
                source: { kind: "system" },
                outcome: "updated",
                summary: "The owner answered your card",
              },
              dispatchMode: { type: "steer_active", targetRunId: runs[0]!.id },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(Effect.isFailure);
          assert.isTrue(refused);
        }),
      ),
      Story.projection(asks, ({ runs }) => assert.lengthOf(runs, 1)),
    ),
  );

  it("#271 cannot come from a client under the card's own id", () => {
    const sent = ThreadManagementService.withCreationProvenance(
      {
        type: "message.dispatch",
        commandId: CommandId.make("command:client"),
        threadId: asks,
        messageId: MessageId.make("nuko-question-answer:q-1"),
        text: "Yes",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      },
      { createdBy: "user", creationSource: "web" },
    );
    assert.include(sent, { messageId: MessageId.make("client:nuko-question-answer:q-1") });
  });
});
