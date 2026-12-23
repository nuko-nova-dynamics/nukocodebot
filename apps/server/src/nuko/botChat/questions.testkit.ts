import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionDelivery,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { NukoDraftMailPort } from "../behest/draftMail.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import * as NukoBotChat from "./BotChatService.ts";
import {
  makeNukoQuestionDelivery,
  nukoContinuationPending,
  nukoQuestionAnswerText,
} from "./questions.ts";
import { nukoStopRequestedSince } from "./stopHeld.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex-question-cards");
const modelSelection = { instanceId: providerInstanceId, model: "card-model" };

export const cardBotId = ThreadId.make("bot-nico");
const cardOptions = [{ label: "Yes, test it" }, { label: "No, hold off", detail: "Wait a week." }];

/**
 * The Bot's provider, which outlives the server: what it was handed stays handed after a restart.
 * `opens: false` leaves a session opening forever, and `accepts: false` a prompt handed over and
 * never taken, the two places a turn can be when the server stops before the provider has it.
 */
export interface CardProvider {
  opens: boolean;
  accepts: boolean;
  /** Refuses each turn before taking its prompt, as a provider over its usage limit does. */
  refuses: boolean;
  /** False: a saved session cannot be resumed, so the next turn opens a fresh one with a summary. */
  resumes: boolean;
  /** Each prompt the provider took, in order. */
  readonly received: Array<string>;
}

export const makeCardProvider = (): CardProvider => ({
  opens: true,
  accepts: true,
  refuses: false,
  resumes: true,
  received: [],
});

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: ProviderTurnId;
}

/** One server process's adapter over the provider. `finish` ends the turn that runs in it. */
// Native session ids stay unique across server processes, as a provider's own ids do.
let nativeSessions = 0;

function makeAdapter(provider: CardProvider) {
  let finish: Effect.Effect<void> = Effect.void;
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" } as const),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (!provider.opens) return yield* Effect.never;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
          model: sessionInput.modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const turnEvent = (active: ActiveTurn, status: "running" | "completed") =>
          Effect.gen(function* () {
            const at = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: active.providerTurnId,
                providerThreadId: active.input.providerThread.id,
                nodeId: active.input.rootNodeId,
                runAttemptId: active.input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${active.providerTurnId}`,
                  strength: "strong",
                },
                ordinal: active.input.providerTurnOrdinal,
                status,
                startedAt: at,
                completedAt: status === "completed" ? at : null,
              },
            });
            if (status !== "completed") return;
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.input.providerThread.id,
              providerTurnId: active.providerTurnId,
              runOrdinal: active.input.runOrdinal,
              status,
              failure: null,
              threadDisposition: "reusable",
            });
          });
        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                driver,
                providerInstanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId:
                    threadInput.forceNewNativeThread === true ||
                    threadInput.existingProviderThread?.nativeThreadRef === null
                      ? `native-thread:${threadInput.threadId}:${(nativeSessions += 1)}`
                      : `native-thread:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) =>
            provider.resumes
              ? Effect.succeed(providerThread)
              : Effect.fail(
                  new ProviderAdapter.ProviderAdapterResumeThreadError({
                    driver,
                    providerSessionId: sessionInput.providerSessionId,
                    providerThreadId: providerThread.id,
                  }),
                ),
          startTurn: (input) =>
            Effect.gen(function* () {
              if (!provider.accepts) return yield* Effect.never;
              if (provider.refuses) {
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: input.threadId,
                  providerThreadId: input.providerThread.id,
                  runId: input.runId,
                  refusedBeforePrompt: true,
                });
              }
              provider.received.push(input.message.text);
              const active = {
                input,
                providerTurnId: ProviderTurnId.make(`provider-turn:${input.attemptId}`),
              } satisfies ActiveTurn;
              finish = turnEvent(active, "completed");
              yield* turnEvent(active, "running");
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
  return { adapter, finish: Effect.suspend(() => finish) };
}

export interface CardView {
  readonly status: "open" | "answered";
  readonly answer: NukoBotQuestionAnswer | null;
  readonly delivery: NukoBotQuestionDelivery | null;
  /** The chat holds no tool result for the card, so clients draw it above the composer. */
  readonly drawnAboveComposer: boolean;
}

export type CardStep = "message" | "run" | "dispatch";

/** One server process over the test's database, with the real orchestrator and the Bot's chat. */
export interface CardServer {
  /** The Bot stores a card, from its running turn when it has one. */
  readonly ask: (question: string) => Effect.Effect<string>;
  /** Alex taps or types an answer; true when his answer is the card's. */
  readonly answer: (
    questionId: string,
    answer: NukoBotQuestionAnswer,
    client?: "web" | "ios",
  ) => Effect.Effect<boolean>;
  /** His answer is saved, and the server stops before its message is sent. */
  readonly answerThenStopBeforeSend: (
    questionId: string,
    answer: NukoBotQuestionAnswer,
  ) => Effect.Effect<void>;
  /** His answer's message is in the Bot's thread, and the server stops before writing more. */
  readonly answerThenStopAfterSend: (
    questionId: string,
    answer: NukoBotQuestionAnswer,
  ) => Effect.Effect<void>;
  /**
   * Alex answers while a client opening the Bot's chat refreshes Needs you, the refresh reading
   * the cards before the answer and finishing after it.
   */
  readonly answerWhileNeedsYouRefreshes: (
    questionId: string,
    answer: NukoBotQuestionAnswer,
  ) => Effect.Effect<void>;
  /** What the server does by itself at startup and on every timer tick. */
  readonly look: Effect.Effect<void>;
  readonly rightAfter: (step: CardStep, run: Effect.Effect<void>) => Effect.Effect<void>;
  readonly sendAgain: (questionId: string) => Effect.Effect<void>;
  readonly card: (questionId: string) => Effect.Effect<CardView>;
  /** How many of the Bot's cards Needs you lists. */
  readonly needsYou: Effect.Effect<number>;
  /** Alex queues an ordinary message behind the running turn. */
  readonly queueMessage: (text: string) => Effect.Effect<void>;
  /** Alex's message starts a turn; resolves once the provider took it. */
  readonly startTurn: (text: string) => Effect.Effect<void>;
  /** A turn starts and the provider never takes its prompt. */
  readonly startTurnTheProviderNeverTakes: (text: string) => Effect.Effect<void>;
  /** The provider ends the running turn; resolves once its run has completed. */
  readonly finishTurn: Effect.Effect<void>;
  /** Alex presses Stop, which holds the queue, and the provider ends the turn. */
  readonly stopTurn: Effect.Effect<void>;
  /** Where the thread's events stand now, for an `until` that must not miss what happens next. */
  readonly mark: Effect.Effect<number>;
  /**
   * Waits for the next event that matches, starting from before `during` runs, or from `after`
   * when the event can come from the server's own work before this is called.
   */
  readonly until: (
    matches: (event: OrchestrationV2DomainEvent) => boolean,
    during: Effect.Effect<void>,
    after?: number,
  ) => Effect.Effect<void>;
  readonly projection: Effect.Effect<OrchestrationV2ThreadProjection>;
  readonly dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"];
  readonly chat: NukoBotChat.NukoBotChat["Service"];
  readonly delivery: Effect.Success<ReturnType<typeof makeNukoQuestionDelivery>>;
}

/** What the provider took as Alex's answer to this card: his message, quoting the question. */
export const answerPrompt = (question: string, answer: NukoBotQuestionAnswer) =>
  nukoQuestionAnswerText(question, cardOptions, answer);

/**
 * Runs `body` in one server process over the database at `dbPath`, then stops that process.
 * `restarted` runs startup recovery first.
 */
export const withCardServer = <A, E>(
  input: {
    readonly dbPath: string;
    /** The Bot's folder, which outlives each server process. */
    readonly workspace: string;
    readonly provider: CardProvider;
    readonly restarted: boolean;
    /** Whether restart recovery continues a turn it cut, as the server setting decides. */
    readonly continues?: boolean;
    /**
     * Where the database is copied when `body` ends, before this process shuts down. Shutting
     * down closes sessions and settles turns; a crash does not, so the next process opens the copy.
     */
    readonly crashInto?: string;
    readonly mail?: NukoDraftMailPort;
  },
  body: (server: CardServer) => Effect.Effect<A, E>,
) => {
  const database = SqlitePersistence.layerFromPath(input.dbPath).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const { adapter, finish } = makeAdapter(input.provider);
  const layer = Layer.mergeAll(
    database,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "nuko-question-cards" },
      ProviderAdapterRegistry.layerSingle(adapter),
      {
        databaseLayer: database,
        recoverOnStartup: input.restarted,
        continueThreadsAfterServerUpdate: input.continues ?? false,
        // Server-sent work such as a restart continuation checks that the instance is enabled.
        settings: ProviderReplayHarness.enabledInstanceSettings({ driver, modelSelection }),
      },
    ),
    Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
      Layer.provide(database),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-question-cards-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const drain = Effect.suspend(() =>
      input.provider.opens && input.provider.accepts ? worker.drain() : Effect.void,
    );
    const chat = yield* NukoBotChat.NukoBotChat;
    let next: { readonly step: CardStep; readonly run: Effect.Effect<void> } | undefined;
    const at = (step: CardStep) =>
      Effect.suspend(() => {
        if (next?.step !== step) return Effect.void;
        const { run } = next;
        next = undefined;
        return run;
      });
    const delivery = yield* makeNukoQuestionDelivery({
      chat,
      projections: {
        ...projections,
        getMessagesById: (threadId, ids) =>
          projections.getMessagesById(threadId, ids).pipe(Effect.tap(() => at("message"))),
        getRun: (threadId, runId) =>
          projections.getRun(threadId, runId).pipe(Effect.tap(() => at("run"))),
      },
      dispatch: (command) => orchestrator.dispatch(command).pipe(Effect.tap(() => at("dispatch"))),
      continuationPending: nukoContinuationPending(yield* EffectOutbox.EffectOutboxV2),
      stopRequestedSince: nukoStopRequestedSince(yield* SqlClient.SqlClient),
      mail: () => input.mail,
    });
    if ((yield* projections.findThread(cardBotId)) === null) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:question-cards:create"),
        threadId: cardBotId,
        projectId: ProjectId.make("project:question-cards"),
        title: "Nico",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.workspace,
        botConfig: { enabled: true, muteChildren: false },
      });
    }
    const mark = eventSink.latestSequence({ threadId: cardBotId }).pipe(Effect.orDie);
    const until: CardServer["until"] = (matches, during, after) =>
      Effect.gen(function* () {
        const seen = yield* eventSink
          .stream({ threadId: cardBotId, afterSequence: after ?? (yield* mark) })
          .pipe(
            Stream.filter((stored) => matches(stored.event)),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* during;
        yield* Fiber.join(seen);
        yield* drain;
      }).pipe(Effect.scoped, Effect.orDie);
    let sent = 0;
    const send = (text: string) =>
      orchestrator
        .dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:question-cards:${input.restarted}:${(sent += 1)}`),
          threadId: cardBotId,
          messageId: MessageId.make(`message:question-cards:${input.restarted}:${sent}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(Effect.asVoid, Effect.orDie);
    const stored = Effect.fnUntraced(function* (questionId: string) {
      const question = yield* chat.delivery.find(questionId).pipe(Effect.orDie);
      return question ?? (yield* Effect.die("no such card"));
    });
    const server: CardServer = {
      ask: (question) =>
        Effect.gen(function* () {
          const { runs } = yield* orchestrator.getThreadRecords(cardBotId, ["runs"], {
            runStatuses: ["running"],
          });
          const asked = yield* chat.ask({
            botThreadId: cardBotId,
            question,
            options: cardOptions,
            runId: runs[0]?.id ?? null,
          });
          return asked.questionId;
        }).pipe(Effect.orDie),
      answer: (questionId, answer, client = "web") =>
        delivery.answer({ threadId: cardBotId, questionId, answer, client }).pipe(
          Effect.map(({ accepted }) => accepted),
          Effect.tap(() => delivery.reconcile),
          Effect.tap(() => drain),
          Effect.orDie,
        ),
      answerThenStopBeforeSend: (questionId, answer) =>
        chat
          .recordAnswer({ threadId: cardBotId, questionId, answer, source: "web" })
          .pipe(Effect.asVoid, Effect.orDie),
      answerThenStopAfterSend: (questionId, answer) =>
        Effect.gen(function* () {
          yield* chat.recordAnswer({ threadId: cardBotId, questionId, answer, source: "web" });
          const question = yield* stored(questionId);
          const messageId = nukoQuestionAnswerMessageId(questionId, 0);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(messageId),
            threadId: cardBotId,
            messageId,
            text: nukoQuestionAnswerText(question.question, question.options, answer),
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            explicitQueue: true,
            createdBy: "user",
            creationSource: "web",
          });
        }).pipe(Effect.orDie),
      answerWhileNeedsYouRefreshes: (questionId, answer) =>
        Effect.gen(function* () {
          // Needs you is read from the rows on demand, so a refresh has nothing to write back.
          const before = yield* chat.questionsWaiting.pipe(Stream.runHead);
          yield* delivery.answer({ threadId: cardBotId, questionId, answer, client: "web" });
          yield* chat.questionsWaiting.pipe(Stream.runHead);
          return before;
        }).pipe(Effect.asVoid, Effect.orDie),
      look: delivery.reconcile.pipe(Effect.andThen(drain), Effect.orDie),
      rightAfter: (step, run) =>
        Effect.sync(() => {
          next = { step, run };
        }),
      sendAgain: (questionId) =>
        delivery
          .retry({ threadId: cardBotId, questionId })
          .pipe(Effect.andThen(drain), Effect.orDie),
      card: Effect.fnUntraced(function* (questionId) {
        const card = yield* chat.questionState(questionId).pipe(Effect.orDie);
        if (card === null) return yield* Effect.die("no such card");
        return {
          status: card.status,
          answer: card.answer,
          delivery: card.delivery,
          drawnAboveComposer: card.aboveComposer ?? card.unanchored,
        };
      }),
      needsYou: chat.questionsWaiting.pipe(
        Stream.runHead,
        Effect.map((waiting) =>
          Option.getOrElse(waiting, () => []).reduce(
            (count, bot) => (bot.threadId === cardBotId ? count + bot.count : count),
            0,
          ),
        ),
        Effect.orDie,
      ),
      queueMessage: (text) =>
        orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(
              `command:question-cards:queued:${input.restarted}:${(sent += 1)}`,
            ),
            threadId: cardBotId,
            messageId: MessageId.make(`message:question-cards:queued:${input.restarted}:${sent}`),
            text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            explicitQueue: true,
          })
          .pipe(Effect.asVoid, Effect.orDie),
      startTurn: (text) =>
        until(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          send(text),
        ),
      startTurnTheProviderNeverTakes: (text) =>
        send(text).pipe(Effect.andThen(drain), Effect.orDie),
      finishTurn: until(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
        finish,
      ),
      stopTurn: until(
        (event) =>
          event.type === "run.updated" &&
          (event.payload.status === "interrupted" || event.payload.status === "completed"),
        orchestrator
          .dispatch({
            type: "thread.stop",
            commandId: CommandId.make(
              `command:question-cards:stop:${input.restarted}:${(sent += 1)}`,
            ),
            threadId: cardBotId,
          })
          .pipe(Effect.andThen(finish), Effect.asVoid, Effect.orDie),
      ),
      mark,
      until,
      projection: orchestrator.getThreadProjection(cardBotId).pipe(Effect.orDie),
      dispatch: orchestrator.dispatch,
      chat,
      delivery,
    };
    const result = yield* body(server);
    if (input.crashInto !== undefined) {
      yield* drain;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${input.crashInto}`;
    }
    return result;
  }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie);
};
