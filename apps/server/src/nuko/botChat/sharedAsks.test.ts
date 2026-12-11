import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  NukoBotChatState,
  NukoQuestionsWaiting,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  ProviderInstanceId,
  type ProviderUserInputAnswers,
  RunId,
  RuntimeRequestId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { makeOrchestration, provideBots } from "../../bots/BotTestkit.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeNukoAskSourcePort } from "../askSourcePort.ts";
import {
  type NukoAskSource,
  NukoAskSourceHolder,
  type NukoAskSourcePort,
  nukoAnswersForSource,
  nukoAskSourceKey,
} from "./askSource.ts";
import { nukoBotAskAction } from "./askTool.ts";
import * as NukoBotChat from "./BotChatService.ts";
import { insertQuestion } from "./store.ts";
import { NUKO_BOT_REPLY_NAMESPACE } from "./linkedReply.ts";
import { makeNukoQuestionDelivery } from "./questions.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../owner.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

const home = EnvironmentId.make("env-hermes-home");
const oled = EnvironmentId.make("env-oled");
const nico = ThreadId.make("bot-nico");
const jwc = ThreadId.make("bot-jwc");
const workerThread = ThreadId.make("thread-jwc-worker");
const requestId = RuntimeRequestId.make("request-live-streaming");
const source: NukoAskSource = { environmentId: oled, threadId: workerThread, requestId };
const question = "Turn on live streaming on the sandbox server?";
const options = [{ label: "Yes, turn it on" }, { label: "No" }];
const workerQuestions = [
  { id: "stream", options: [{ label: "Yes, turn it on", value: "yes" }, { label: "No" }] },
];
const encodeChatState = Schema.encodeSync(NukoBotChatState);
const encodeWaiting = Schema.encodeSync(Schema.Array(NukoQuestionsWaiting));

const chatLayer = () =>
  Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-shared-asks-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** A server's own card store, as on hermes-home or the OLED: each has its own database. */
const chatOnServer = Effect.gen(function* () {
  const context = yield* Layer.build(chatLayer());
  return Context.get(context, NukoBotChat.NukoBotChat);
});

/** The worker's question on the OLED, as every server reads it over the link. */
const makeWorker = () => {
  const worker = {
    pending: true,
    answers: [] as Array<ProviderUserInputAnswers>,
    port: undefined as unknown as NukoAskSourcePort,
  };
  worker.port = {
    read: () =>
      Effect.succeed(
        worker.pending
          ? { kind: "pending", title: "Live streaming", questions: workerQuestions }
          : { kind: "settled", answered: true },
      ),
    respond: (_bot, _source, answers) =>
      worker.pending
        ? Effect.sync(() => {
            worker.pending = false;
            worker.answers.push(answers);
          })
        : Effect.fail("settled"),
  };
  return worker;
};

/** `t3_bot_ask` as one Bot calls it on a server whose Bots are Nico and the JWC Bot. */
const asBot = (botId: ThreadId, port: NukoAskSourcePort) => {
  const orchestration = makeOrchestration();
  const shells = new Map([
    [nico, orchestration.addThread(nico, { botConfig: {} as ThreadBotConfig, title: "Nico" })],
    [jwc, orchestration.addThread(jwc, { botConfig: {} as ThreadBotConfig, title: "JWC" })],
  ]);
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) =>
      Effect.succeed({ ...shells.get(id)!, activeRunId: RunId.make(`run-${id}`) } as never),
    getThreadRecords: () => Effect.succeed({ messages: [] } as never),
  });
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(NukoAskSourceHolder, { port }),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: home,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "shared-asks-test",
        client: undefined,
        thread: {
          threadId: botId,
          providerSessionId: `provider-${botId}`,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
};

/** A server's answer delivery over Bot threads whose held answers start at once. */
const deliveryOn = (chat: NukoBotChat.NukoBotChat["Service"], port: NukoAskSourcePort) => {
  const dispatched: Array<{ readonly type: string; readonly text?: string }> = [];
  const runs = new Map<string, OrchestrationV2Run>();
  const messages = new Map<string, { readonly runId: RunId }>();
  const run = (id: string) =>
    ({ id: RunId.make(id), status: "queued", queueHeld: true, activeAttemptId: null }) as never;
  return {
    dispatched,
    make: makeNukoQuestionDelivery({
      chat,
      projections: {
        findThread: (id) => Effect.succeed({ id, archivedAt: null, deletedAt: null } as never),
        getMessagesById: (_threadId, ids) =>
          Effect.succeed(
            new Map(
              ids.flatMap((id) => (messages.has(id) ? [[id, messages.get(id)]] : [])),
            ) as never,
          ),
        getRun: (_threadId, runId) => Effect.succeed(runs.get(runId)),
        findFirstManualContinuation: () => Effect.succeed(undefined as never),
        getThreadRecords: () =>
          Effect.succeed({ runs: [], turnItems: [], providerTurns: [], attempts: [] } as never),
        hasRunInterruptRequest: () => Effect.succeed(false),
      },
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command as never);
          if (command.type === "message.dispatch") {
            messages.set(command.messageId, { runId: RunId.make("run-answer") });
            runs.set("run-answer", run("run-answer"));
          }
          return { sequence: 1 } as never;
        }),
      continuationPending: () => Effect.succeed(false),
      stopRequestedSince: () => Effect.succeed(false),
      sources: () => port,
    }),
  };
};

const cardOf = (result: { readonly nukoChat?: { readonly kind: string } & object }) => {
  const card = result.nukoChat;
  if (card?.kind !== "question" || !("questionId" in card)) throw new Error("Expected a card");
  return card.questionId as string;
};

it.effect("a second Bot relaying the same worker question gets the first card back", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const worker = makeWorker();
    const first = yield* asBot(
      jwc,
      worker.port,
    )(nukoBotAskAction({ question, options, source: { ...source } }));
    const questionId = cardOf(first);
    const stored = yield* chat.delivery.find(questionId);
    assert.deepStrictEqual(stored?.source, {
      ...source,
      title: "Live streaming",
      questions: workerQuestions,
    });
    // Nico watched the same worker and got the same watch update.
    const second = yield* asBot(
      nico,
      worker.port,
    )(nukoBotAskAction({ question: "Live streaming on sandbox?", options, source: { ...source } }));
    assert.isUndefined(second.nukoChat);
    assert.include(second.next, "already with Julio on JWC's card");
    assert.include(second.next, "Do not ask it again or another way.");
    assert.lengthOf(yield* chat.openQuestions(nico), 0);
    assert.lengthOf(yield* chat.openQuestions(jwc), 1);
    // The Bot that asked it gets its own card back, not a second one.
    const again = yield* asBot(
      jwc,
      worker.port,
    )(nukoBotAskAction({ question, options, source: { ...source } }));
    assert.isUndefined(again.nukoChat);
    assert.lengthOf(yield* chat.openQuestions(jwc), 1);
    // Redrawn with its options in another order, it still shows the stored card that his tap is
    // read against (Codex round 1, S1).
    yield* chat.delivery.place(stored!, "composer");
    const redrawn = yield* asBot(
      jwc,
      worker.port,
    )(
      nukoBotAskAction({
        question: "Stream it?",
        options: [...options].reverse(),
        source: { ...source },
      }),
    );
    assert.strictEqual(redrawn.nukoChat?.questionId, questionId);
    assert.deepStrictEqual(redrawn.nukoChat?.options, options);
    assert.strictEqual(redrawn.nukoChat?.question, question);
    // A question already answered in the worker's thread gets no card at all.
    worker.pending = false;
    const late = yield* asBot(
      nico,
      worker.port,
    )(
      nukoBotAskAction({
        question,
        options,
        source: { ...source, requestId: RuntimeRequestId.make("request-other") },
      }),
    );
    assert.isUndefined(late.nukoChat);
    assert.include(late.next, "no longer pending");
  }).pipe(Effect.provide(chatLayer())),
);

it.effect("a relaying card names the worker question it relays to the client", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const worker = makeWorker();
    const relayed = cardOf(
      yield* asBot(
        jwc,
        worker.port,
      )(nukoBotAskAction({ question, options, source: { ...source } })),
    );
    const plain = cardOf(
      yield* asBot(nico, worker.port)(nukoBotAskAction({ question: "Lunch at noon?", options })),
    );
    // Only the worker's thread and request reach the client, never the stored worker questions.
    const wire = { environmentId: oled, threadId: workerThread, requestId };
    const jwcState = encodeChatState(
      (yield* chat.subscribe(jwc).pipe(Stream.runHead)).pipe(Option.getOrThrow),
    );
    const relayCard = jwcState.questions?.find((card) => card.questionId === relayed);
    assert.deepStrictEqual(relayCard?.source, wire);
    const nicoState = (yield* chat.subscribe(nico).pipe(Stream.runHead)).pipe(Option.getOrThrow);
    const plainCard = nicoState.questions?.find((card) => card.questionId === plain);
    assert.isDefined(plainCard);
    assert.isUndefined(plainCard?.source);
    const waiting = encodeWaiting(
      (yield* chat.questionsWaiting.pipe(Stream.runHead)).pipe(Option.getOrThrow),
    );
    assert.deepStrictEqual(waiting.find((entry) => entry.threadId === jwc)?.newest?.source, wire);
    assert.isUndefined(waiting.find((entry) => entry.threadId === nico)?.newest?.source);
  }).pipe(Effect.provide(chatLayer())),
);

it.effect("an answer in the worker's own thread closes the Bot's card", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const worker = makeWorker();
    const questionId = cardOf(
      yield* asBot(
        jwc,
        worker.port,
      )(nukoBotAskAction({ question, options, source: { ...source } })),
    );
    const delivery = yield* deliveryOn(chat, worker.port).make;
    yield* delivery.settleSources;
    assert.strictEqual((yield* chat.questionState(questionId))?.closed, undefined);
    // Julio answers on the worker's own card on the OLED.
    worker.pending = false;
    yield* delivery.settleSources;
    const card = yield* chat.questionState(questionId);
    assert.deepStrictEqual(card?.closed, { by: "bot", reason: "Answered in Live streaming" });
    assert.lengthOf(yield* chat.openQuestions(jwc), 0);
  }).pipe(Effect.provide(chatLayer())),
);

it.effect(
  "an answer on a Bot's card answers the worker, tells the Bot, and closes the other server's card",
  () =>
    Effect.gen(function* () {
      const worker = makeWorker();
      // The JWC Bot on hermes-home and a Bot on another server both relayed the question.
      const hermes = yield* chatOnServer;
      const other = yield* chatOnServer;
      const relay = (chat: NukoBotChat.NukoBotChat["Service"], botId: ThreadId) =>
        asBot(
          botId,
          worker.port,
        )(nukoBotAskAction({ question, options, source: { ...source } })).pipe(
          Effect.provideService(NukoBotChat.NukoBotChat, chat),
          Effect.map(cardOf),
        );
      const jwcCard = yield* relay(hermes, jwc);
      const nicoCard = yield* relay(other, nico);
      const onHermes = deliveryOn(hermes, worker.port);
      const hermesDelivery = yield* onHermes.make;
      const otherDelivery = yield* deliveryOn(other, worker.port).make;

      const recorded = yield* hermesDelivery.answer({
        threadId: jwc,
        questionId: jwcCard,
        answer: { option: 0 },
        client: "web",
      });
      assert.isTrue(recorded.accepted);
      yield* hermesDelivery.reconcile;
      // The worker got the option it offered, in its own value.
      assert.deepStrictEqual(worker.answers, [{ stream: "yes" }]);
      assert.strictEqual((yield* hermes.delivery.find(jwcCard))?.sourceState, "sent");
      const toBot = onHermes.dispatched.find((command) => command.type === "message.dispatch");
      assert.include(toBot?.text, "> A. Yes, turn it on");
      assert.include(
        toBot?.text,
        "> Nuko: sent this answer to the worker's question in Live streaming",
      );
      // The other server's card closes at its next look.
      yield* otherDelivery.settleSources;
      assert.deepStrictEqual((yield* other.questionState(nicoCard))?.closed, {
        by: "bot",
        reason: "Answered in Live streaming",
      });
    }).pipe(Effect.scoped),
);

it.effect("an answer the worker cannot take is left to the Bot, which hears why", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const worker = makeWorker();
    const questionId = cardOf(
      yield* asBot(
        jwc,
        worker.port,
      )(
        nukoBotAskAction({
          question,
          options: [{ label: "Turn it on" }, { label: "Leave it off" }],
          source: { ...source },
        }),
      ),
    );
    const onServer = deliveryOn(chat, worker.port);
    const delivery = yield* onServer.make;
    yield* delivery.answer({ threadId: jwc, questionId, answer: { option: 0 }, client: "web" });
    yield* delivery.reconcile;
    assert.isTrue(worker.pending);
    assert.strictEqual((yield* chat.delivery.find(questionId))?.sourceState, "manual");
    const toBot = onServer.dispatched.find((command) => command.type === "message.dispatch");
    assert.include(toBot?.text, "the card's options are not the worker's options");
    assert.include(toBot?.text, `requestId ${requestId}`);
  }).pipe(Effect.provide(chatLayer())),
);

it("maps Julio's card answer onto the worker's question", () => {
  const multi = [{ id: "pick", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }];
  assert.deepStrictEqual(nukoAnswersForSource(workerQuestions, options, { option: 1 }), {
    answers: { stream: "No" },
  });
  assert.deepStrictEqual(
    nukoAnswersForSource(workerQuestions, options, { text: " Only Sunday " }),
    {
      answers: { stream: "Only Sunday" },
    },
  );
  assert.deepStrictEqual(
    nukoAnswersForSource(multi, [{ label: "a" }, { label: "b" }], { options: [0, 1] }),
    { answers: { pick: ["A", "B"] } },
  );
  assert.property(
    nukoAnswersForSource([...workerQuestions, ...multi], options, { option: 0 }),
    "reason",
  );
  assert.property(nukoAnswersForSource([], options, { option: 0 }), "reason");
});

it.effect("reads and answers a worker question on a linked machine through its link", () =>
  Effect.gen(function* () {
    const calls: Array<{
      readonly namespace: string;
      readonly environmentId: EnvironmentId;
      readonly params: object;
    }> = [];
    let reply: Effect.Effect<object, OrchestratorMcpFailure> = Effect.succeed({
      requestId,
      questions: [
        {
          id: "stream",
          header: "Streaming",
          question,
          options: [{ label: "Yes, turn it on", description: "", value: "yes" }],
          multiSelect: false,
        },
      ],
    });
    const port = makeNukoAskSourcePort({
      environmentId: home,
      threads: {
        getThreadShell: () => Effect.die("not this machine"),
        getThreadRecords: () => Effect.die("not this machine"),
        dispatch: () => Effect.die("not this machine"),
      },
      forwarding: {
        call: ((
          scope: { readonly requestNamespace: string },
          _tool: unknown,
          environmentId: EnvironmentId,
          params: object,
        ) =>
          Effect.suspend(() => {
            calls.push({ namespace: scope.requestNamespace, environmentId, params });
            return reply;
          })) as never,
        readThread: () => Effect.succeed({ thread: { title: "Live streaming" } } as never),
      },
      scopeFor: () => Effect.succeed({ requestNamespace: "linked-worker:bot-jwc" } as never),
    });
    assert.deepStrictEqual(yield* port.read(jwc, source, true), {
      kind: "pending",
      title: "Live streaming",
      questions: [{ id: "stream", options: [{ label: "Yes, turn it on", value: "yes" }] }],
    });
    reply = Effect.succeed({ sequence: 4 });
    yield* port.respond(jwc, source, { stream: "yes" });
    // Julio's answer goes as an automatic reply, so the worker's server adds no Bot note to it.
    assert.deepStrictEqual(
      calls.map((call) => [call.namespace, call.environmentId, call.params]),
      [
        ["linked-worker:bot-jwc", oled, { action: "read", threadId: workerThread, requestId }],
        [
          `${NUKO_BOT_REPLY_NAMESPACE}${jwc}`,
          oled,
          { action: "respond", threadId: workerThread, requestId, answers: { stream: "yes" } },
        ],
      ],
    );
    // Answered on the OLED meanwhile: settled, not a failure to retry.
    reply = Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The user-input request was already answered.",
      }),
    );
    assert.deepStrictEqual(yield* port.read(jwc, source), { kind: "settled", answered: true });
    assert.strictEqual(yield* Effect.flip(port.respond(jwc, source, { stream: "yes" })), "settled");
    // The link is down: tried again later.
    reply = Effect.fail(
      new OrchestratorMcpFailure({ code: "orchestration_error", message: "Link unavailable" }),
    );
    assert.strictEqual(yield* Effect.flip(port.read(jwc, source)), "unreachable");
    assert.strictEqual(
      yield* Effect.flip(port.respond(jwc, source, { stream: "yes" })),
      "unreachable",
    );
    // Links turned off on this server: the card stays open, the question was not answered.
    reply = Effect.fail(
      new OrchestratorMcpFailure({ code: "capability_denied", message: "Links are off." }),
    );
    assert.strictEqual(yield* Effect.flip(port.read(jwc, source)), "unreachable");
  }),
);

it.effect("answers a worker question on this machine with the worker's own command", () =>
  Effect.gen(function* () {
    const here = { ...source, environmentId: home };
    let status = "pending";
    const dispatched: Array<object> = [];
    const port = makeNukoAskSourcePort({
      environmentId: home,
      threads: {
        getThreadShell: () =>
          Effect.succeed({ id: workerThread, title: "Live streaming", deletedAt: null } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runtimeRequests: [{ id: requestId, kind: "user_input", status }],
            turnItems: [
              {
                id: "item-1",
                type: "user_input_request",
                requestId,
                questions: [{ id: "stream", options: [{ label: "No", description: "" }] }],
              },
            ],
          } as never),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: 1 } as never;
          }),
      },
      forwarding: { call: () => Effect.die("no link"), readThread: () => Effect.die("no link") },
      scopeFor: () => Effect.undefined,
    });
    assert.deepStrictEqual(yield* port.read(jwc, here), {
      kind: "pending",
      title: "Live streaming",
      questions: [{ id: "stream", options: [{ label: "No" }] }],
    });
    yield* port.respond(jwc, here, { stream: "No" });
    assert.deepStrictEqual(dispatched, [
      {
        type: "runtime-request.respond",
        commandId: `nuko-relay-answer:${workerThread}:${requestId}`,
        threadId: workerThread,
        requestId,
        answers: { stream: "No" },
      },
    ]);
    status = "resolved";
    assert.deepStrictEqual(yield* port.read(jwc, here), { kind: "settled", answered: true });
    // A try after a restart sends the same command, which replays the answer it already gave.
    yield* port.respond(jwc, here, { stream: "No" });
    assert.lengthOf(dispatched, 2);
    assert.deepStrictEqual(dispatched[1], dispatched[0]);
  }),
);

// Codex round 1, S2: a relay checked between Julio's answer and its delivery to the worker.
it.effect("a card is not stored for a worker question whose answer is still on its way", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const worker = makeWorker();
    const questionId = cardOf(
      yield* asBot(
        jwc,
        worker.port,
      )(nukoBotAskAction({ question, options, source: { ...source } })),
    );
    yield* chat.recordAnswer({ threadId: jwc, questionId, answer: { option: 0 }, source: "web" });
    const sql = yield* SqlClient.SqlClient;
    const racing = (id: string) =>
      insertQuestion(sql, {
        question_id: id,
        bot_thread_id: nico,
        created_at: "2026-12-07T19:50:00.000Z",
        question,
        options,
        asked_run_id: null,
        list_only: 0,
        multi_select: 0,
        source_key: nukoAskSourceKey(source),
        source: { ...source, title: null, questions: workerQuestions },
      });
    // Codex round 2: still refused after the answer reached the worker.
    const sent = yield* chat.delivery.find(questionId);
    yield* chat.delivery.sourceMove(sent!, "sent");
    assert.isFalse(yield* racing("racing-after-sent"));
    const stored = yield* insertQuestion(sql, {
      question_id: "racing-card",
      bot_thread_id: nico,
      created_at: "2026-12-07T19:50:00.000Z",
      question,
      options,
      asked_run_id: null,
      list_only: 0,
      multi_select: 0,
      source_key: nukoAskSourceKey(source),
      source: { ...source, title: null, questions: workerQuestions },
    });
    assert.isFalse(stored);
    const late = yield* asBot(
      nico,
      worker.port,
    )(nukoBotAskAction({ question, options, source: { ...source } }));
    assert.isUndefined(late.nukoChat);
    assert.include(late.next, "Julio already answered this worker question on JWC's card");
    // Codex round 3, M2: the Bot that asked it hears its card was answered, not that it is open.
    const own = yield* asBot(
      jwc,
      worker.port,
    )(nukoBotAskAction({ question, options, source: { ...source } }));
    assert.isUndefined(own.nukoChat);
    assert.include(own.next, "already answered this worker question on your card");
  }).pipe(Effect.provide(chatLayer())),
);

// Codex round 1, S3: the worker's machine took the answer but its reply was lost.
it.effect("a lost reply that answered the worker tells the Bot it may have been this answer", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const worker = makeWorker();
    const lost: NukoAskSourcePort = {
      read: worker.port.read,
      respond: (bot, from, answers) =>
        worker.pending
          ? worker.port
              .respond(bot, from, answers)
              .pipe(Effect.andThen(Effect.fail("unreachable" as const)))
          : Effect.fail("settled" as const),
    };
    const questionId = cardOf(
      yield* asBot(jwc, lost)(nukoBotAskAction({ question, options, source: { ...source } })),
    );
    const onServer = deliveryOn(chat, lost);
    const delivery = yield* onServer.make;
    yield* delivery.answer({ threadId: jwc, questionId, answer: { option: 0 }, client: "web" });
    yield* delivery.reconcile;
    assert.strictEqual((yield* chat.delivery.find(questionId))?.sourceState, "tried");
    assert.isUndefined(onServer.dispatched.find((command) => command.type === "message.dispatch"));
    yield* delivery.reconcile;
    assert.strictEqual((yield* chat.delivery.find(questionId))?.sourceState, "unsure");
    const toBot = onServer.dispatched.find((command) => command.type === "message.dispatch");
    assert.include(toBot?.text, "tried to send this answer");
    assert.include(toBot?.text, "it is not known whether the worker got it");
  }).pipe(Effect.provide(chatLayer())),
);

// Codex round 2, N1: after a send with no reply, a refusal is no proof the worker lacks the answer.
it.effect("a refused retry after a lost reply leaves the outcome unknown", () =>
  Effect.gen(function* () {
    const chat = yield* NukoBotChat.NukoBotChat;
    const worker = makeWorker();
    let tries = 0;
    const flaky: NukoAskSourcePort = {
      read: worker.port.read,
      respond: () =>
        Effect.fail((tries += 1) === 1 ? ("unreachable" as const) : ("refused" as const)),
    };
    const questionId = cardOf(
      yield* asBot(jwc, flaky)(nukoBotAskAction({ question, options, source: { ...source } })),
    );
    const onServer = deliveryOn(chat, flaky);
    const delivery = yield* onServer.make;
    yield* delivery.answer({ threadId: jwc, questionId, answer: { option: 0 }, client: "web" });
    yield* delivery.reconcile;
    yield* delivery.reconcile;
    assert.strictEqual((yield* chat.delivery.find(questionId))?.sourceState, "unsure");
    const toBot = onServer.dispatched.find((command) => command.type === "message.dispatch");
    assert.include(
      toBot?.text,
      "answer the question with t3_pending_request only if it is still pending",
    );
  }).pipe(Effect.provide(chatLayer())),
);
