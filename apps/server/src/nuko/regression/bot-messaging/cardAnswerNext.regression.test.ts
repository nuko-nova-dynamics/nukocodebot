import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { deriveThreadQueueWorkflowState } from "../../../../../../packages/client-runtime/src/state/threadWorkflows.ts";
import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import {
  isAutomaticCompletionRun,
  queuedRunsInDeliveryOrder,
} from "../../../orchestration-v2/QueuedRunOrder.ts";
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
const answerIsNext = (bot: ThreadId) => Story.turnStarts(bot, /> Merge it\?.*> A\. Yes/su);
const starts = (bot: ThreadId, text: string) => [
  linkedTurnEnds(bot, text),
  Story.turnStarts(bot, new RegExp(text, "u")),
];

// Regression for #271
describe("the owner's answer to a card", () => {
  it.effect("#271 is the next turn of both Bots that share the card", () =>
    story(
      "shared-card",
      starts(asks, "WORKER_DONE"),
      starts(follows, "OTHER_DONE"),
      ["ONE", "TWO", "THREE"].map((text) => messagesBot(follows, asks, text, QUEUE)),
      messagesBot(asks, follows, "FOUR", QUEUE),
      linkedTurnEnds(asks, "SECOND_WORKER_DONE"),
      ownerAnswersTheSharedCard,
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
      answers(follows, "Finishing too."),
      answerIsNext(follows),
      answers(follows, "Good."),
      Story.turnStarts(follows, /FOUR/),
    ),
  );

  const later = Story.advance("1 second");
  const answered = /> Merge it\?.*> A\. Yes/su;
  const fromBots = (...texts: ReadonlyArray<string>) =>
    texts.map((text) => messagesBot(follows, asks, text, QUEUE));
  const assertAppsShowTheOrder = Story.projection(asks, (projection) =>
    assert.deepEqual(
      deriveThreadQueueWorkflowState(projection).queuedRuns.map(({ run }) => run.id),
      queuedRunsInDeliveryOrder(projection)
        .filter((run) => !isAutomaticCompletionRun(projection, run))
        .map((run) => run.id),
    ),
  );
  const assertOrder = (
    name: string,
    { before, after = [] }: { readonly before: Nested; readonly after?: Nested },
    ...expected: ReadonlyArray<RegExp>
  ) =>
    story(
      name,
      starts(asks, "WORKER_DONE"),
      starts(follows, "OTHER_DONE"),
      before,
      later,
      ownerAnswersTheSharedCard,
      later,
      after,
      assertAppsShowTheOrder,
      answers(asks, "Finishing."),
      ...expected.map((text) => [Story.turnStarts(asks, text), answers(asks, "Done.")]),
      Story.projection(asks, ({ runs, messages }) => {
        const turns = new Map(runs.map((run) => [run.id as string | null, run.status]));
        for (const { role, runId, text } of messages)
          if (role === "user") assert.strictEqual(turns.get(runId), "completed", text);
      }),
    );

  it.effect("#271 waits only for what the owner wrote before the first Bot", () =>
    assertOrder(
      "after-the-owner",
      {
        before: [Story.when(Thread.queue(asks, "Look at the tests first")), fromBots("ONE")],
        after: Story.when(Thread.queue(asks, "And then rest")),
      },
      /Look at the tests first/,
      answered,
      /And then rest/,
      /ONE/,
    ),
  );

  it.effect("#271 waits for a message that someone moves in front of it later", () =>
    assertOrder(
      "moved-in-front",
      { before: fromBots("ONE", "TWO"), after: Story.when(Thread.reorderQueued(asks, 2, 0)) },
      /TWO/,
      answered,
      /ONE/,
    ),
  );

  it.effect("#271 goes before a message that someone had moved to the end", () =>
    assertOrder(
      "moved-to-the-end",
      {
        before: [
          fromBots("ONE", "TWO", "THREE"),
          Story.perform(
            "ONE moves to the end",
            Effect.gen(function* () {
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const { runs } = yield* orchestrator.getThreadProjection(asks);
              yield* orchestrator.dispatch({
                type: "queued-run.reorder",
                commandId: CommandId.make("command:one-to-the-end"),
                threadId: asks,
                runId: runs.find((run) => run.status === "queued")!.id,
                beforeRunId: null,
              });
            }),
          ),
        ],
      },
      answered,
      /ONE.*TWO.*THREE/su,
    ),
  );

  it.effect("#271 comes right before a later message the owner stopped the turn for", () =>
    Story.make({
      name: "owner-restarts",
      openEnded: true,
      providers: {
        codex: { capabilities: { turns: { supportsSteeringByInterruptRestart: false } } },
      },
    })(
      ...flat([
        createsBots(asks, follows),
        starts(asks, "WORKER_DONE"),
        starts(follows, "OTHER_DONE"),
        fromBots("ONE"),
        later,
        ownerAnswersTheSharedCard,
        later,
        Story.when(Thread.restart(asks, "Do the header now")),
        assertAppsShowTheOrder,
        Story.turnInterrupts(asks),
        answerIsNext(asks),
        Story.call(Provider.steerTurn, { threadId: asks, text: /Do the header now/ }),
        Story.succeed(Provider.steerTurn),
        answers(asks, "Merged."),
        Story.turnStarts(asks, /ONE/),
        Story.projection(asks, ({ runs }) =>
          assert.isFalse(runs.some((run) => run.status === "queued")),
        ),
      ]),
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
