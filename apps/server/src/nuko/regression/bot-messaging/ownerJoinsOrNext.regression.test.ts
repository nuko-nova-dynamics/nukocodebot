import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { nukoNeedsOwnersTurn } from "../../answersOwnTurn.ts";
import { nukoIsQuestionAnswerMessage } from "../../botChat/answerMessage.ts";
import { nukoSubjectKey } from "../../botChat/askSource.ts";
import * as NukoBotChat from "../../botChat/BotChatService.ts";
import { makeNukoQuestionDelivery } from "../../botChat/questions.ts";
import { nukoStopRequestedSince } from "../../botChat/stopHeld.ts";
import {
  nukoAttestedTurn,
  nukoBotTurn,
  nukoBotTurnOwnerMessage,
  nukoCallerRunFor,
} from "../../botTurnNote.ts";
import { nukoCallerTurn } from "../../callerTurn.ts";
import {
  nukoCardGrantFor,
  nukoDeriveBotTurnTaskGrant,
  nukoLaunchTaskGrant,
} from "../../constitution/propagate.ts";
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
const oneStarts = [
  ownerWorks,
  messagesBot(other, bot, "ONE", QUEUE),
  answers(bot, "Checked."),
  Story.call(Provider.startTurn, { threadId: bot, text: /ONE/ }),
  messagesBot(other, bot, "TWO", QUEUE),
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
      messagesBot(other, bot, "ONE", QUEUE),
      messagesBot(other, bot, "TWO", QUEUE),
      ownerQueues("Later the poster"),
      messagesBot(other, bot, "THREE", QUEUE),
      answers(bot, "Checked."),
      starts(/Later the poster/),
      answers(bot, "Poster done."),
      starts(/ONE.*TWO.*THREE/su),
      assertDone("completed", "completed", "running"),
    ),
  );

  const layerCards = Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-owner-joins-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  type Cards = {
    readonly chat: NukoBotChat.NukoBotChat["Service"];
    readonly delivery: Effect.Success<ReturnType<typeof makeNukoQuestionDelivery>>;
  };
  type Services =
    | Orchestrator.OrchestratorV2
    | ProjectionStore.ProjectionStoreV2
    | SqlClient.SqlClient
    | ThreadManagementService.ThreadManagementService
    | NukoBotChat.NukoBotChat;
  const withCards = <E>(name: string, act: (cards: Cards) => Effect.Effect<void, E, Services>) =>
    Story.perform(
      name,
      Effect.gen(function* () {
        const chat = yield* NukoBotChat.NukoBotChat;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const delivery = yield* makeNukoQuestionDelivery({
          chat,
          projections: yield* ProjectionStore.ProjectionStoreV2,
          dispatch: orchestrator.dispatch,
          continuationPending: () => Effect.succeed(false),
          stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
        });
        yield* act({ chat, delivery });
      }).pipe(Effect.provide(layerCards), Effect.scoped),
    );
  const ownerAnswers = (question: string, option: number | string = 0, subject?: string) =>
    withCards("the owner answers the Bot's card", ({ chat, delivery }) =>
      Effect.gen(function* () {
        const { questionId } = yield* chat.ask({
          botThreadId: bot,
          question,
          options: [{ label: "Yes" }, { label: "No" }, { label: "Don't create it" }],
          runId: null,
          ...(subject === undefined ? {} : { subject: nukoSubjectKey(subject)! }),
        });
        yield* delivery.answer({
          threadId: bot,
          questionId,
          answer: typeof option === "number" ? { option } : { text: option },
          client: "ios",
        });
      }),
    );
  const ownerAnswersACard = ownerAnswers("Merge it?");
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

  const botWorks = [messagesBot(other, bot, "ONE", QUEUE), starts(/ONE/), later];
  const answerJoins = [ownerAnswersACard, joins(answered), later];
  const assertCard = (delivery: "sent" | "delivered", times: number) =>
    withCards("the card tells where its answer is", ({ chat, delivery: answers }) =>
      Effect.gen(function* () {
        yield* answers.reconcile;
        const { questions } = yield* chat.subscribe(bot).pipe(
          Stream.runHead,
          Effect.map((state) => Option.getOrThrow(state)),
        );
        assert.deepEqual(
          questions?.map((question) => question.delivery),
          [delivery],
        );
        const { messages } = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
          bot,
          ["messages"],
          { messageRoles: ["user"] },
        );
        assert.lengthOf(
          messages.filter(({ id }) => nukoIsQuestionAnswerMessage(id)),
          times,
        );
      }),
    );
  const needsTheOwnersTurn = (expected: RegExp, looksAtOnce = true) =>
    withCards("a tool needs the owner's own turn", ({ delivery }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        assert.isFalse((yield* nukoCallerTurn(threads, bot)).byOwner);
        assert.match(yield* nukoNeedsOwnersTurn(threads, bot, "Ask the owner."), expected);
        if (looksAtOnce) yield* delivery.reconcile;
      }),
    );
  const countsNext = /opens right after this one/;
  const assertByOwner = (expected: boolean) =>
    withCards(`the turn is the owner's: ${expected}`, () =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        assert.equal((yield* nukoCallerTurn(threads, bot)).byOwner, expected);
      }),
    );
  const assertMerge = (expected: Record<string, "yes" | "held" | "ask">) =>
    withCards("what the owner's yes covers", () =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const covers = Effect.fnUntraced(function* (url: string) {
          const derived =
            (yield* nukoDeriveBotTurnTaskGrant(bot, { threads })) ??
            (yield* nukoCardGrantFor(bot, url, () => false));
          return derived === undefined || derived === "counts next"
            ? "ask"
            : derived.grant.mergeWithheld
              ? "held"
              : "yes";
        });
        for (const [url, answer] of Object.entries(expected))
          assert.equal(yield* covers(url), answer, url);
      }),
    );
  const mine = "https://github.com/acme/site/pull/7";
  const theirs = "https://github.com/acme/site/pull/70";
  const asksToMerge = ownerAnswers(`Merge ${mine}?`);
  const joinsWithTheMerge = [asksToMerge, joins(/pull\/7\?.*A\. Yes/su), later];

  // Regression for #404
  it.effect("#404 joins a turn that a Bot started, before what the owner types next", () =>
    story(
      "card-joins-any-turn",
      botWorks,
      ownerAnswersACard,
      joins(answered),
      ownerSends("And the poster?"),
      joins(/And the poster/),
      assertDone("running"),
    ),
  );

  // Regression for #404
  it.effect("#404 joins a turn that waits for an approval", () =>
    story(
      "card-behind-an-approval",
      botWorks,
      Story.emit(Provider.approvalRequest(bot, { id: "request:may-i" })),
      ownerAnswersACard,
      joins(answered),
      later,
      assertCard("delivered", 1),
    ),
  );

  // Regression for #404
  it.effect("#404 opens its own turn also for a worker that the Bot starts because of it", () =>
    story(
      "card-starts-a-worker",
      botWorks,
      answerJoins,
      withCards("the Bot starts a worker", ({ delivery }) =>
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          assert.isUndefined(yield* nukoLaunchTaskGrant(bot, { threads }));
          yield* delivery.reconcile;
        }),
      ),
      assertCard("sent", 2),
      answers(bot, "One done."),
      starts(/already read this answer/),
      later,
      withCards("the worker's job counts as ordered", () =>
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          assert.include(yield* nukoLaunchTaskGrant(bot, { threads }), {
            grantedBy: "owner",
            mergeWithheld: false,
          });
        }),
      ),
    ),
  );

  // Regression for #404
  it.effect("#404 joins in order when the turn was only starting", () =>
    story(
      "card-while-starting",
      oneStarts,
      ownerAnswersACard,
      ownerSends("And the poster?"),
      oneRuns,
      joins(answered),
      joins(/And the poster/),
      assertDone("completed", "running", "queued"),
    ),
  );

  // Regression for #404
  it.effect("#404 runs next, and what the owner types later comes after it", () =>
    Story.make({ name: "card-not-confirmed", openEnded: true })(
      ...flat([
        createsBots(bot, other),
        linkedTurnEnds(other, "OTHER_DONE"),
        Story.turnStarts(other, /OTHER_DONE/),
        botWorks,
        messagesBot(other, bot, "TWO", QUEUE),
        ownerAnswersACard,
        ownerSends("And the poster?"),
        answers(bot, "One done."),
        starts(answered),
        Story.call(Provider.steerTurn, { threadId: bot, text: /And the poster/ }),
        Story.succeed(Provider.steerTurn),
        answers(bot, "Merged, and the poster is done."),
        starts(/TWO/),
        assertDone("completed", "completed", "running"),
      ]),
    ),
  );

  // Regression for #404
  it.effect("#404 counts at once only for the pull request the card names", () =>
    story(
      "card-names-one",
      messagesBot(other, bot, `Please merge ${theirs}`, QUEUE),
      starts(/Please merge/),
      later,
      asksToMerge,
      later,
      assertMerge({ [mine]: "ask" }),
      joins(/pull\/7\?.*A\. Yes/su),
      later,
      assertMerge({ [mine]: "yes", [theirs]: "ask" }),
      assertByOwner(false),
    ),
  );

  // Regression for #404
  it.effect("#404 opens a turn of its own for what needs one, once and with one card", () =>
    story(
      "card-own-turn",
      botWorks,
      messagesBot(other, bot, "TWO", QUEUE),
      needsTheOwnersTurn(/^Ask the owner\.$/),
      answerJoins,
      assertCard("delivered", 1),
      needsTheOwnersTurn(countsNext),
      needsTheOwnersTurn(countsNext),
      ownerSends("And the poster?"),
      joins(/And the poster/),
      later,
      assertCard("sent", 2),
      Story.when(Thread.promoteQueued(bot)),
      Story.rejected("OrchestratorDispatchError", /only in a turn of its own/),
      answers(bot, "One done."),
      starts(/A\. Yes.*already read this answer/su),
      later,
      assertByOwner(true),
      answers(bot, "Created."),
      starts(/TWO/),
      later,
      assertCard("delivered", 2),
      assertByOwner(false),
      assertDone("completed", "completed", "queued", "running"),
    ),
  );

  // Regression for #404
  it.effect.each([
    { words: "Don't merge it after all", merge: "held" as const },
    { words: "Wait, not that one", merge: "ask" as const },
  ])('#404 a later "$words" wins, also in the answer\'s own turn', ({ words, merge }) =>
    story(
      "card-taken-back",
      botWorks,
      joinsWithTheMerge,
      needsTheOwnersTurn(countsNext),
      ownerSends(words),
      later,
      assertMerge({ [mine]: merge }),
      joins(new RegExp(words)),
      later,
      assertMerge({ [mine]: merge }),
      answers(bot, "One done."),
      starts(/already read this answer/),
      later,
      assertByOwner(false),
      assertMerge({ [mine]: merge }),
    ),
  );

  // Regression for #404
  it.effect('#404 a "don\'t merge" counts before the agent has read it', () =>
    story(
      "card-held-unread",
      botWorks,
      joinsWithTheMerge,
      assertMerge({ [mine]: "yes" }),
      ownerSends("Don't merge it"),
      later,
      assertMerge({ [mine]: "held" }),
    ),
  );

  // Regression for #404
  it.effect.each([
    { name: "a No about something else leaves", option: 1, subject: theirs, byOwner: true },
    { name: "a No about an unknown thing cancels", option: 1, subject: undefined, byOwner: false },
    { name: "a Don't cancels", option: 2, subject: undefined, byOwner: false },
  ])("#404 $name the yes in the answer's own turn", ({ name, option, subject, byOwner }) =>
    story(
      name,
      botWorks,
      ownerAnswers("Create the Bot?", 0, mine),
      joins(/Create the Bot/),
      later,
      needsTheOwnersTurn(countsNext),
      ownerAnswers("Go on with it?", option, subject),
      joins(/Go on with it/),
      later,
      answers(bot, "One done."),
      starts(/already read this answer/),
      later,
      assertByOwner(byOwner),
    ),
  );

  // Regression for #424
  it.effect("#424 a No joins at once while the yes before it still waits for its own turn", () =>
    story(
      "no-overtakes-a-waiting-own-turn",
      botWorks,
      ownerAnswers("Create the Bot?", 0, mine),
      joins(/Create the Bot/),
      later,
      needsTheOwnersTurn(countsNext, false),
      ownerAnswers("Go on with it?", 1),
      joins(/Go on with it/),
      later,
      answers(bot, "Stopped."),
      later,
      assertByOwner(false),
    ),
  );

  // Regression for #404
  it.effect(
    "#404 is no instruction for mail or a worker in the owner's turn with others in it",
    () =>
      story(
        "card-in-a-shared-turn",
        ownerWorks,
        messagesBot(other, bot, "ONE", "steer"),
        joins(/ONE/),
        later,
        ownerAnswersACard,
        later,
        withCards("the owner's words are what they typed", () =>
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const run = (yield* nukoCallerRunFor(threads, bot))!;
            const said = yield* nukoBotTurnOwnerMessage(threads, bot, run.id, run.enteredAt);
            assert.equal(said?.text, "Check the deploy");
            const turn = yield* nukoAttestedTurn(threads, bot, run);
            assert.lengthOf(turn!.steers, 1);
            assert.isEmpty(turn!.approvingSteers);
          }),
        ),
      ),
  );

  // Regression for #404
  it.effect.each([
    { turn: "a turn others wrote in", before: [botWorks, joinsWithTheMerge] },
    {
      turn: "the owner's own turn",
      before: [ownerWorks, joinsWithTheMerge],
    },
  ])('#404 a "don\'t merge" counts in $turn while it waits in the queue', ({ turn, before }) =>
    story(
      turn,
      before,
      assertMerge({ [mine]: "yes" }),
      Story.when(
        Thread.send(bot, "And the poster?", {
          deliveryIntent: "auto",
          modelSelection: codex("other"),
          creationSource: "mobile",
        }),
      ),
      ownerSends("Don't merge it"),
      later,
      Story.projection(bot, ({ runs }) =>
        assert.lengthOf(
          runs.filter(({ status }) => status === "queued"),
          2,
        ),
      ),
      assertMerge({ [mine]: "held" }),
    ),
  );

  // Regression for #404
  it.effect(
    "#404 a card that gives only a number opens its own turn instead of a new question",
    () =>
      story(
        "card-by-number",
        botWorks,
        ownerAnswers("Merge #7?"),
        joins(/Merge #7/),
        later,
        withCards("the merge check asks for the next turn", () =>
          Effect.gen(function* () {
            const means = (text: string) => text.includes("#7");
            assert.equal(yield* nukoCardGrantFor(bot, mine, means), "counts next");
            assert.isUndefined(yield* nukoCardGrantFor(bot, mine, () => false));
          }),
        ),
      ),
  );

  const assertQuoted = (quoted: boolean) =>
    withCards("the Bot quotes the owner to a worker", ({ delivery }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const shell = (yield* threads.getThreadShell(bot))!;
        const nukoCallerRun = yield* nukoCallerRunFor(threads, bot);
        const { nukoBotTurn: turn } = yield* nukoBotTurn(threads, shell, true, {
          includeOwnerMessage: true,
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env:here"),
            requestNamespace: "session:bot",
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 1,
            client: undefined,
            thread: undefined,
            nukoCallerRun,
          }),
        );
        assert.equal(turn?.ownerMessage !== undefined, quoted);
        yield* delivery.reconcile;
      }),
    );
  const twoWaits = [messagesBot(other, bot, "TWO", QUEUE), answers(bot, "One done.")];

  // Regression for #404
  it.effect("#404 opens its own turn also from a later turn that relays it to a worker", () =>
    story(
      "card-relayed-later",
      botWorks,
      answerJoins,
      twoWaits,
      Story.turnReached(bot, /TWO/),
      later,
      assertQuoted(false),
      assertCard("sent", 2),
      answers(bot, "Two done."),
      starts(/already read this answer/),
      later,
      assertQuoted(true),
    ),
  );

  // Regression for #404
  it.effect.each([
    {
      turn: "the server started",
      before: [linkedTurnEnds(bot, "BOT_DONE"), starts(/BOT_DONE/), later],
    },
    { turn: "a Bot started", before: botWorks },
    {
      turn: "a restart cut",
      before: [botWorks],
      cut: [
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.turnStarts(bot),
        Story.turnStarts(other),
        later,
      ],
    },
  ])("#404 opens its own turn later when it joined a turn that $turn", ({ turn, before, cut }) =>
    story(
      `card-later-${turn}`,
      before,
      cut ?? [],
      ownerAnswers("Merge #7?"),
      joins(/Merge #7/),
      later,
      twoWaits,
      Story.turnReached(bot, /TWO/),
      later,
      withCards("the merge check in the later turn", () =>
        Effect.gen(function* () {
          assert.equal(
            yield* nukoCardGrantFor(bot, mine, (text) => text.includes("#7")),
            "counts next",
          );
        }),
      ),
    ),
  );

  // Regression for #404
  it.effect("#404 stays counted when a restart cut the owner's own turn", () =>
    story(
      "card-counted-and-cut",
      ownerWorks,
      answerJoins,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.turnStarts(bot),
      Story.turnStarts(other),
      later,
      twoWaits,
      Story.turnReached(bot, /TWO/),
      later,
      assertQuoted(false),
      assertCard("delivered", 1),
    ),
  );

  // Regression for #404
  it.effect("#404 keeps a Bot's message out of the owner's turn also after a restart", () =>
    story(
      "card-in-a-continued-turn",
      ownerWorks,
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.turnStarts(bot),
      Story.turnStarts(other),
      later,
      answerJoins,
      messagesBot(other, bot, "TWO", "steer"),
      later,
      assertByOwner(true),
      answers(bot, "Merged."),
      Story.turnReached(bot, /TWO/),
    ),
  );

  // Regression for #404
  it.effect(
    "#404 gets its own turn later when it joined the turn of a yes that was taken back",
    () =>
      story(
        "card-joins-a-withdrawn-turn",
        botWorks,
        answerJoins,
        needsTheOwnersTurn(countsNext),
        twoWaits,
        starts(/already read this answer/),
        later,
        ownerSends("Wait, not that one"),
        joins(/not that one/),
        later,
        ownerAnswers("Merge #7?"),
        joins(/Merge #7/),
        later,
        answers(bot, "Stopped."),
        Story.turnReached(bot, /TWO/),
        later,
        withCards("the merge check in the later turn", () =>
          Effect.gen(function* () {
            assert.equal(
              yield* nukoCardGrantFor(bot, mine, (text) => text.includes("#7")),
              "counts next",
            );
          }),
        ),
      ),
  );

  // Regression for #404
  it.effect("#404 does not come back from the owner's own turn, where it counted already", () =>
    story(
      "card-counted-already",
      ownerWorks,
      answerJoins,
      twoWaits,
      starts(/TWO/),
      later,
      assertQuoted(false),
      assertCard("delivered", 1),
    ),
  );

  // Regression for #404
  it.effect("#404 is not quoted later when the owner took it back in the answer's own turn", () =>
    story(
      "card-withdrawn-in-its-turn",
      botWorks,
      answerJoins,
      needsTheOwnersTurn(countsNext),
      twoWaits,
      starts(/already read this answer/),
      later,
      assertQuoted(true),
      ownerSends("Wait, not that one"),
      joins(/not that one/),
      later,
      answers(bot, "Stopped."),
      Story.turnReached(bot, /TWO/),
      later,
      assertQuoted(false),
    ),
  );

  // Regression for #404
  it.effect.each(["Nope", "Nah, leave it", "Never"])("#404 a typed %s on the card is a no", (no) =>
    story(
      `card-${no}`,
      botWorks,
      ownerAnswers(`Merge ${mine}?`, no),
      joins(/pull\/7/),
      later,
      assertMerge({ [mine]: "held" }),
    ),
  );

  // Regression for #404
  it.effect("#404 is no longer quoted to a worker once the owner took it back", () =>
    story(
      "card-withdrawn-quote",
      botWorks,
      answerJoins,
      needsTheOwnersTurn(countsNext),
      ownerSends("Wait, not that one"),
      joins(/not that one/),
      later,
      twoWaits,
      starts(/already read this answer/),
      later,
      assertQuoted(false),
      answers(bot, "Nothing done."),
      Story.turnReached(bot, /TWO/),
      later,
      assertQuoted(false),
    ),
  );

  // Regression for #404
  it.effect("#404 keeps its yes and its own turn across two restarts", () =>
    story(
      "card-restarts",
      botWorks,
      joinsWithTheMerge,
      needsTheOwnersTurn(countsNext),
      [1, 2].map(() => [
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.turnStarts(bot),
        Story.turnStarts(other),
        later,
        assertMerge({ [mine]: "yes", [theirs]: "ask" }),
        assertByOwner(false),
      ]),
      answers(bot, "One done."),
      starts(/already read this answer/),
      later,
      assertByOwner(true),
      assertCard("sent", 2),
    ),
  );
});
