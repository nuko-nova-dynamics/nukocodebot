import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ScheduledTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";
import { nukoDeriveBotTurnTaskGrant } from "../../constitution/propagate.ts";
import {
  answers,
  backgroundWorkReports,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  QUEUE,
} from "./ownerChat.testkit.ts";

const bot = Thread.ref("bot-guide");
const other = Thread.ref("bot-studio");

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
      createsBots(bot, other),
      linkedTurnEnds(other, "OTHER_DONE"),
      Story.turnStarts(other, /OTHER_DONE/),
      steps,
    ]),
  );

const ownerSends = (text: string) => Story.when(Thread.send(bot, text, { deliveryIntent: "auto" }));
const codex = (model: string) => ({ instanceId: ProviderInstanceId.make("codex"), model });
const phoneSends = (text: string) =>
  Story.when(Thread.send(bot, text, { creationSource: "mobile" }));
const ownerQueues = (text: string) => Story.when(Thread.queue(bot, text));
const later = Story.advance("1 second");
const starts = (text: RegExp) => Story.turnStarts(bot, text);
const joins = (text: RegExp) => [
  Story.call(Provider.steerTurn, { threadId: bot, text }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(bot, { status: "completed" })),
];
const ownerWorks = [ownerSends("Check the deploy"), starts(/Check the deploy/)];
const twoFromTheOther = [
  messagesBot(other, bot, "ONE", QUEUE),
  messagesBot(other, bot, "TWO", QUEUE),
];
const oneStarts = [
  ownerWorks,
  twoFromTheOther,
  answers(bot, "Checked."),
  Story.call(Provider.startTurn, { threadId: bot, text: /ONE/ }),
  later,
];
const inTheGapBeforeOne = [oneStarts, ownerSends("And the poster?")];
const assertDone = (...expected: ReadonlyArray<string>) =>
  Story.projection(bot, ({ runs }) =>
    assert.deepEqual(
      runs.flatMap(({ status }) => (status === "cancelled" ? [] : [status])),
      expected,
    ),
  );
const oneRuns = [Story.succeed(Provider.startTurn), Story.emit(Provider.turnRunning(bot))];

// Regression for #335
describe("what the owner sends to a busy Bot", () => {
  it.effect("#335 joins a turn that another Bot's message started", () =>
    story(
      "bot-turn",
      messagesBot(other, bot, "ONE", QUEUE),
      starts(/ONE/),
      later,
      ownerSends("And the poster?"),
      joins(/And the poster/),
      assertDone("running"),
    ),
  );

  it.effect.each([
    { from: "any app", sends: ownerSends },
    { from: "a phone that still shows the Bot as idle", sends: phoneSends },
  ])("#335 joins a turn that was only starting as soon as it runs, from $from", ({ from, sends }) =>
    story(
      from,
      oneStarts,
      sends("And the poster?"),
      oneRuns,
      joins(/And the poster/),
      assertDone("completed", "running", "queued"),
      answers(bot, "Both done."),
      starts(/TWO/),
    ),
  );

  it.effect("#335 runs next, before every Bot's message, when the turn did not take it", () =>
    story(
      "declined",
      inTheGapBeforeOne,
      oneRuns,
      Story.call(Provider.steerTurn, { threadId: bot, text: /And the poster/ }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      answers(bot, "One done."),
      starts(/And the poster/),
      answers(bot, "Poster done."),
      starts(/TWO/),
      assertDone("completed", "completed", "completed", "running"),
    ),
  );

  it.effect.each([
    {
      name: "with another model",
      before: oneStarts,
      options: { deliveryIntent: "auto" as const },
      after: oneRuns,
    },
    {
      name: "that the phone sent late with an older model",
      before: [oneStarts, oneRuns],
      options: { creationSource: "mobile" as const },
      after: [],
    },
  ])("#335 $name runs next and leaves the running turn alone", ({ name, before, options, after }) =>
    story(
      name,
      before,
      Story.when(
        Thread.send(bot, "And the poster?", {
          ...options,
          modelSelection: codex("other"),
        }),
      ),
      after,
      answers(bot, "One done."),
      Story.turnStarts(bot, /And the poster/, { model: "other" }),
      assertDone("completed", "completed", "queued", "running"),
    ),
  );

  it.effect(
    "#335 a message the phone sent late never undoes a model picked in the running turn",
    () =>
      story(
        "late-after-a-new-pick",
        ownerWorks,
        later,
        Story.when(Thread.steer(bot, "Take the other model", { modelSelection: codex("newest") })),
        joins(/Take the other model/),
        later,
        Story.when(
          Thread.send(bot, "And the poster?", {
            creationSource: "mobile",
            modelSelection: codex("test-model"),
          }),
        ),
        Story.projection(bot, ({ thread, runs }) => {
          assert.equal(thread.modelSelection.model, "newest");
          assert.equal(runs.at(-1)?.status, "queued");
        }),
      ),
  );

  it.effect("#335 a schedule of the owner still waits for a turn that a Bot started", () =>
    story(
      "schedule",
      messagesBot(other, bot, "ONE", QUEUE),
      starts(/ONE/),
      later,
      Story.when(
        Thread.send(bot, "Nightly check", {
          deliveryIntent: "auto",
          scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly"),
        }),
      ),
      assertDone("running", "queued"),
    ),
  );

  it.effect("#335 runs before every Bot's message when the owner put it in the queue", () =>
    story(
      "queued-by-hand",
      ownerWorks,
      twoFromTheOther,
      ownerQueues("Later the poster"),
      answers(bot, "Checked."),
      starts(/Later the poster/),
      answers(bot, "Poster done."),
      starts(/ONE/),
      answers(bot, "One done."),
      starts(/TWO/),
      assertDone("completed", "completed", "completed", "running"),
    ),
  );

  const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-owner-joins-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const ownerAnswersACard = Story.perform(
    "the owner answers the Bot's card",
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
      yield* delivery.answer({
        threadId: bot,
        questionId,
        answer: { option: 0 },
        client: "ios",
      });
      yield* delivery.reconcile;
    }).pipe(Effect.provide(layerCards), Effect.scoped),
  );
  const answered = /> Merge it\?.*> A\. Yes/su;
  const assertApproved = Story.perform(
    "the turn carries the owner's approval",
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const shell = yield* threads.getThreadShell(bot);
      const derived = yield* nukoDeriveBotTurnTaskGrant(bot, {
        callerRun: { id: shell!.activeRunId!, enteredAt: Number.MAX_SAFE_INTEGER },
        threads,
      });
      assert.include(derived?.ownerText, "A. Yes");
    }),
  );

  it.effect("#335 joins the owner's own turn as a card answer, with its approval", () =>
    story(
      "card-joins",
      ownerWorks,
      later,
      ownerAnswersACard,
      joins(answered),
      messagesBot(other, bot, "TWO", "steer"),
      later,
      Story.when(Thread.promoteQueued(bot)),
      Story.rejected("OrchestratorDispatchError", /holds an approval/),
      assertApproved,
      answers(bot, "Merged."),
      starts(/TWO/),
      assertDone("completed", "running"),
    ),
  );

  it.effect("#335 keeps a Bot's message out of the turn, but not the end of its own work", () =>
    story(
      "card-keeps-out",
      ownerSends("Check the deploy"),
      Story.call(Provider.startTurn, { threadId: bot, text: /Check the deploy/ }),
      messagesBot(other, bot, "TWO", "steer"),
      later,
      ownerAnswersACard,
      oneRuns,
      joins(answered),
      later,
      backgroundWorkReports(bot, "Check the deploy", "BUILD_DONE", "completed", "message_text"),
      joins(/BUILD_DONE/),
      assertApproved,
      answers(bot, "Merged."),
      starts(/TWO/),
      assertDone("completed", "running"),
    ),
  );

  it.effect("#335 joins as a card answer when a Bot wrote into the running one", () =>
    story(
      "card-next",
      messagesBot(other, bot, "ONE", QUEUE),
      starts(/ONE/),
      messagesBot(other, bot, "TWO", QUEUE),
      later,
      ownerAnswersACard,
      joins(answered),
      answers(bot, "Merged."),
      starts(/TWO/),
      assertDone("completed", "running", "queued"),
    ),
  );
});
