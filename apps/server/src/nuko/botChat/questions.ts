import {
  CommandId,
  isDeliveredProviderTurn,
  NukoBotChatError,
  type NukoBotQuestionAnswer,
  type NukoBotQuestionOption,
  type NukoQuestionAnswerInput,
  type NukoQuestionRetryInput,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { nukoOptionLetter } from "@t3tools/shared/nuko/chatCards";
import { nukoChatEventFromToolItem } from "@t3tools/shared/nuko/chatEvent";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoQuestionAnswerMessageId } from "./answerMessage.ts";
import { NukoBotChat, type NukoStoredQuestion } from "./BotChatService.ts";

/**
 * How long an answer may wait for something no stored event ends (its send to commit, or a held
 * message on an idle Bot to start) before its card says it did not arrive.
 */
export const NUKO_ANSWER_DELIVERY_WAIT_MS = 15 * 60_000;
/** How often stored answers are looked at again; an event of their Bot's thread looks sooner. */
const SCAN_EVERY_MS = 30_000;
/** Bursts of events from one running turn become one look. */
const LOOK_SPACING_MS = 250;
/** A card whose asking turn is unknown is drawn above the composer after this long. */
const PLACE_WITHOUT_RUN_AFTER_MS = 2 * 60_000;
/** A continuation starts while the cut run is the latest that ran, so it is among the newest. */
const CONTINUATION_SCAN = 50;

const ACTIVE: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

const CARRIES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  ...ACTIVE,
  "completed",
  "interrupted",
  "failed",
];

/**
 * The first turn on a cut run's provider thread that started after it ended. Turn start hands a
 * prompt the provider never took to that turn as history it missed (`missedRuns` in
 * ProviderTurnStartService.ts).
 */
const nextTurnOnProviderThread = (
  cut: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
) => {
  const { providerThreadId, completedAt } = cut;
  if (providerThreadId === null || completedAt === null) return undefined;
  return runs
    .filter(
      (run) =>
        run.providerThreadId === providerThreadId &&
        run.ordinal > cut.ordinal &&
        run.freshContext !== true &&
        CARRIES.includes(run.status) &&
        run.startedAt !== null &&
        DateTime.isGreaterThanOrEqualTo(run.startedAt, completedAt),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal)[0];
};

const quote = (text: string) =>
  text
    .split(/\r\n|[\r\n\u0085\u2028\u2029]/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");

/**
 * Julio's message to the Bot. Everything the Bot wrote (the question and the option he picked) is
 * quoted, so none of it reads as his words; only the option's letter or what he typed is his.
 */
export function nukoQuestionAnswerText(
  question: string,
  options: ReadonlyArray<NukoBotQuestionOption>,
  answer: NukoBotQuestionAnswer,
): string {
  if ("text" in answer) return `${quote(question)}\n\n${answer.text.trim()}`;
  const letter = nukoOptionLetter(answer.option);
  const option = options[answer.option];
  // The detail is part of what Julio chose, such as "Staging only".
  const picked =
    option?.detail === undefined
      ? `${letter}. ${option?.label ?? ""}`
      : `${letter}. ${option.label}\n${option.detail}`;
  return `${quote(question)}\n>\n${quote(picked)}\n\n${letter}`;
}

type Projections = Pick<
  ProjectionStore.ProjectionStoreV2["Service"],
  "findThread" | "getMessagesById" | "getRun" | "getThreadRecords" | "hasRunInterruptRequest"
>;

interface Deps {
  readonly chat: NukoBotChat["Service"];
  readonly projections: Projections;
  readonly dispatch: ThreadManagementService.ThreadManagementServiceShape["dispatch"];
  /** Restart recovery still plans to continue this run, so nothing else should start first. */
  readonly continuationPending: (runId: RunId) => Effect.Effect<boolean>;
}

/** What the Bot's thread holds of one attempt to deliver an answer. */
type Seen =
  | { readonly kind: "missing" }
  | { readonly kind: "queued"; readonly run: OrchestrationV2Run }
  | { readonly kind: "starting" }
  | { readonly kind: "delivered" }
  | { readonly kind: "dead" };

const gone = (thread: OrchestrationV2AppThread | null): thread is null =>
  thread === null || thread.deletedAt !== null || thread.archivedAt !== null;

const cannotAnswer = () =>
  new NukoBotChatError({ message: "This Bot can no longer take answers." });

/**
 * Delivers Julio's answers to question cards. Each look reads the card's row and the Bot's thread
 * and acts on what is stored, never on what a send returned, so a look after a restart continues
 * where the last one stopped. See docs/internals/bots.md for when it looks.
 */
export const makeNukoQuestionDelivery = Effect.fn("Nuko.questionDelivery")(function* (deps: Deps) {
  const { chat, projections, dispatch } = deps;
  // What was due while the server was down gets its time again from this start.
  const since = yield* Clock.currentTimeMillis;
  const lock = yield* Semaphore.make(1);
  const looks = yield* Queue.sliding<void>(1);
  // Threads with an undelivered answer or an unplaced card; their events look sooner.
  let watched: ReadonlySet<ThreadId> = new Set();

  const see = Effect.fn("Nuko.questionDelivery.see")(function* (question: NukoStoredQuestion) {
    const threadId = question.botThreadId;
    const messageId = nukoQuestionAnswerMessageId(question.questionId, question.attempt);
    const message = (yield* projections.getMessagesById(threadId, [messageId])).get(messageId);
    if (message === undefined) return { kind: "missing" } satisfies Seen;
    const run =
      message.runId === null ? undefined : yield* projections.getRun(threadId, message.runId);
    if (run === undefined) return { kind: "starting" } satisfies Seen;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
      turnItemRunIds: [run.id],
    });
    const item = turnItems.find(
      (candidate) => candidate.type === "user_message" && candidate.messageId === messageId,
    );
    // Promoted to steer a running turn: the provider marks a steer it read completed.
    if (
      item?.type === "user_message" &&
      (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
    ) {
      if (item.status === "completed") return { kind: "delivered" } satisfies Seen;
      return { kind: item.status === "pending" ? "starting" : "dead" } satisfies Seen;
    }
    if (run.status === "queued") return { kind: "queued", run } satisfies Seen;
    return yield* seeRun(threadId, run, new Set([run.id]));
  });

  /**
   * Whether a started run carried the answer to the Bot. Only an ended run says: a provider can
   * still drop a prompt it reported taking until the turn ends (Codex, on Stop).
   */
  const seeRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    followed: ReadonlySet<string>,
  ): Effect.fn.Return<Seen, ProjectionStore.ProjectionStoreV2Error> {
    if (run.status === "queued" || ACTIVE.includes(run.status)) {
      return { kind: "starting" } satisfies Seen;
    }
    if (run.status === "completed") return { kind: "delivered" } satisfies Seen;
    const { providerTurns } = yield* projections.getThreadRecords(threadId, ["providerTurns"], {
      providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
    });
    if (
      providerTurns.some(
        (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
      )
    ) {
      return { kind: "delivered" } satisfies Seen;
    }
    // A cut turn can go on in a run that continues it (the backup model, a model switch, Resume),
    // which sends the prompt the provider never took, or in the next turn on its provider thread
    // (usage-limit recovery, Julio's next message), which hands it over as history it missed.
    if (run.status === "failed" || run.status === "interrupted") {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        latestRunLimit: CONTINUATION_SCAN,
      });
      const next =
        runs.find((candidate) => candidate.manualContinuationOfRunId === run.id) ??
        nextTurnOnProviderThread(run, runs);
      if (next !== undefined && !followed.has(next.id)) {
        return yield* seeRun(threadId, next, new Set([...followed, next.id]));
      }
    }
    return { kind: "dead" } satisfies Seen;
  });

  const send = (question: NukoStoredQuestion, answer: NukoBotQuestionAnswer) => {
    const messageId = nukoQuestionAnswerMessageId(question.questionId, question.attempt);
    return dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(messageId),
      threadId: question.botThreadId,
      messageId,
      text: nukoQuestionAnswerText(question.question, question.options, answer),
      attachments: [],
      // Behind a running turn; an idle Bot starts it at once.
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      // His own message from the app he used, so the Bot's rules read it as his words.
      createdBy: "user",
      creationSource: question.answerSource,
    });
  };

  /** The Bot's running turn, if any, and the turn that ran last. */
  const turns = Effect.fn("Nuko.questionDelivery.turns")(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ACTIVE,
      includeLatestExecutedRun: true,
    });
    const latest = latestExecutedRun(runs);
    return {
      busy: runs.some((run) => ACTIVE.includes(run.status)),
      latest,
      // Restart recovery runs the cut turn first; an answer started before it would make the
      // continuation see a newer turn and skip the cut work.
      continuing: latest !== null && (yield* deps.continuationPending(latest.id)),
    };
  });

  /** A held message on an idle Bot starts, unless the Bot's backup model or Julio has the queue. */
  const mayStart = Effect.fn("Nuko.questionDelivery.mayStart")(function* (
    threadId: ThreadId,
    latest: OrchestrationV2Run | null,
  ) {
    if (latest === null) return true;
    // A failed turn holds the queue for the Bot's backup model or for Julio.
    if (latest.status === "failed") return false;
    return !(yield* projections.hasRunInterruptRequest(threadId, latest.id));
  });

  /**
   * Julio pressed Stop on the Bot's latest turn after he answered or pressed Send again, including
   * a Stop the provider has not finished. Stop held what was queued then; this answer waits too.
   */
  const stoppedSince = Effect.fn("Nuko.questionDelivery.stoppedSince")(function* (
    question: NukoStoredQuestion,
    latest: OrchestrationV2Run | null,
  ) {
    if (latest === null) return false;
    const { turnItems } = yield* projections.getThreadRecords(question.botThreadId, ["turnItems"], {
      turnItemTypes: ["run_interrupt_request"],
      turnItemRunIds: [latest.id],
    });
    return turnItems.some(
      (item) =>
        item.type === "run_interrupt_request" &&
        item.status !== "cancelled" &&
        item.startedAt !== null &&
        DateTime.toEpochMillis(item.startedAt) >= question.deliverySince,
    );
  });

  /** An attempt Send again replaced, which a later turn then carried to the Bot after all. */
  const carriedEarlier = Effect.fn("Nuko.questionDelivery.carriedEarlier")(function* (
    question: NukoStoredQuestion,
  ) {
    const threadId = question.botThreadId;
    const ids = Array.from({ length: question.attempt }, (_, attempt) =>
      nukoQuestionAnswerMessageId(question.questionId, attempt),
    );
    for (const message of (yield* projections.getMessagesById(threadId, ids)).values()) {
      const run =
        message.runId === null ? undefined : yield* projections.getRun(threadId, message.runId);
      // Only a cut turn's prompt goes on to a later turn.
      if (run === undefined || (run.status !== "failed" && run.status !== "interrupted")) continue;
      const seen = yield* seeRun(threadId, run, new Set([run.id]));
      if (seen.kind === "delivered" || seen.kind === "starting") return seen;
    }
    return undefined;
  });

  const deliver = Effect.fn("Nuko.questionDelivery.deliver")(function* (
    question: NukoStoredQuestion,
  ) {
    if (question.delivery === null || question.delivery === "delivered") return;
    const live = question.delivery !== "failed";
    const now = yield* Clock.currentTimeMillis;
    const overdue = now - Math.max(question.deliverySince, since) >= NUKO_ANSWER_DELIVERY_WAIT_MS;
    const fail = chat.delivery.move(question, ["pending", "sent"], "failed");
    const thread = yield* projections.findThread(question.botThreadId);
    if (gone(thread)) return live && overdue ? yield* fail : undefined;
    let seen = yield* see(question);
    if (
      question.attempt > 0 &&
      (seen.kind === "missing" || seen.kind === "queued" || seen.kind === "dead")
    ) {
      const earlier = yield* carriedEarlier(question);
      if (earlier !== undefined) {
        // Send again's copy, unsent or waiting, would reach the Bot a second time.
        if (seen.kind === "queued") {
          yield* Effect.exit(
            dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make(`nuko-question-copy:${seen.run.id}:${now}`),
              threadId: question.botThreadId,
              runId: seen.run.id,
            }),
          );
        }
        seen = earlier;
      }
    }
    if (seen.kind === "missing" && question.delivery === "pending") {
      if (question.answer === null) return yield* fail;
      const bot = yield* turns(question.botThreadId);
      if (bot.continuing) return overdue ? yield* fail : undefined;
      // Sent now, it would start on the Bot he stopped; Send again is his to press.
      if (yield* stoppedSince(question, bot.latest)) return yield* fail;
      const sent = yield* Effect.exit(send(question, question.answer));
      seen = yield* see(question);
      // Refused: the same command would be refused again. Unknown (the send died): the next look
      // repeats it, until the wait is over.
      if (seen.kind === "missing") {
        if (overdue || (Exit.isFailure(sent) && Cause.hasFails(sent.cause))) yield* fail;
        return;
      }
    }
    switch (seen.kind) {
      case "missing":
        // The message was there and is gone, for example rolled back with its turn.
        return yield* fail;
      case "delivered":
        return yield* chat.delivery.move(question, ["pending", "sent", "failed"], "delivered");
      case "dead":
        return yield* fail;
      case "starting":
        // A failed card's message runs after all, for example once Julio resumed the queue.
        return yield* chat.delivery.move(question, ["pending", "failed"], "sent");
      case "queued": {
        if (!live) return;
        yield* chat.delivery.move(question, ["pending"], "sent");
        const bot = yield* turns(question.botThreadId);
        // Behind a running turn: its end, or the restart that cuts it, is the next look.
        if (bot.busy) return;
        if (bot.continuing) return overdue ? yield* fail : undefined;
        const start =
          seen.run.queueHeld === true &&
          !(yield* stoppedSince(question, bot.latest)) &&
          // Send again asks for the held answer whatever ran before it.
          (question.startRequested || (yield* mayStart(question.botThreadId, bot.latest)));
        if (!start) return overdue ? yield* fail : undefined;
        const started = yield* Effect.exit(
          dispatch({
            type: "queued-run.start",
            // A refused start is kept by its id, so each try is its own command.
            commandId: CommandId.make(`nuko-question-start:${seen.run.id}:${now}`),
            threadId: question.botThreadId,
            runId: seen.run.id,
          }),
        );
        if (Exit.isSuccess(started)) return;
        yield* Effect.logWarning("Could not start a question card's held answer.", {
          questionId: question.questionId,
          cause: started.cause,
        });
        if (overdue) yield* fail;
      }
    }
  });

  /** Where the card draws: at its asking turn's tool result, or above the composer without one. */
  const place = Effect.fn("Nuko.questionDelivery.place")(function* (question: NukoStoredQuestion) {
    const threadId = question.botThreadId;
    if ((yield* projections.findThread(threadId)) === null) {
      return yield* chat.delivery.place(question, "composer");
    }
    if (question.askedRunId === null) {
      const age = (yield* Clock.currentTimeMillis) - Date.parse(question.createdAt);
      if (age >= PLACE_WITHOUT_RUN_AFTER_MS) yield* chat.delivery.place(question, "composer");
      return;
    }
    const runId = RunId.make(question.askedRunId);
    // The run first: once it ended, a result it saved is already there to find.
    const run = yield* projections.getRun(threadId, runId);
    // A rewind past the asking turn hides its result, so an open card moves above the composer.
    if (question.anchor === "timeline") {
      if (run === undefined || run.status === "rolled_back") {
        yield* chat.delivery.place(question, "composer");
      }
      return;
    }
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
      turnItemTypes: ["dynamic_tool"],
      turnItemStatuses: ["completed"],
    });
    const drawn = turnItems.some((item) => {
      if (item.type !== "dynamic_tool") return false;
      // Stored results are raw MCP results; clients read the compacted copy, and so does this.
      const event = nukoChatEventFromToolItem({
        toolName: item.toolName,
        output: compactDynamicToolOutput(item.output, item.toolName),
      });
      return event?.kind === "question" && event.questionId === question.questionId;
    });
    if (drawn) return yield* chat.delivery.place(question, "timeline");
    if (run === undefined || (run.status !== "queued" && !ACTIVE.includes(run.status))) {
      yield* chat.delivery.place(question, "composer");
    }
  });

  const quietly = <A, E>(effect: Effect.Effect<A, E>, questionId: string) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not look at a question card.", { questionId, cause }),
      ),
    );

  /** One look at every stored answer that has not arrived and every card without a place. */
  const reconcile = Effect.gen(function* () {
    const work = yield* chat.delivery.work;
    watched = new Set([...work.answers, ...work.unplaced].map((question) => question.botThreadId));
    for (const question of work.answers) yield* quietly(deliver(question), question.questionId);
    for (const question of work.unplaced) yield* quietly(place(question), question.questionId);
  }).pipe(
    lock.withPermits(1),
    Effect.catchCause((cause) => Effect.logWarning("Could not look at question cards.", { cause })),
  );

  const lookSoon = Queue.offer(looks, undefined).pipe(Effect.asVoid);

  const answer = Effect.fn("Nuko.questionDelivery.answer")(function* (
    input: NukoQuestionAnswerInput,
  ) {
    const thread = yield* projections
      .findThread(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (gone(thread)) return yield* cannotAnswer();
    const recorded = yield* chat.recordAnswer({
      threadId: input.threadId,
      questionId: input.questionId,
      answer: input.answer,
      source: input.client === "ios" || input.client === "android" ? "mobile" : "web",
    });
    // The row now owns the delivery; this only makes the next look happen now.
    yield* lookSoon;
    return recorded;
  });

  /** Send again on a card whose answer did not arrive: the stored answer, never a new one. */
  const retry = Effect.fn("Nuko.questionDelivery.retry")(
    function* (input: NukoQuestionRetryInput) {
      const question = yield* chat.delivery.find(input.questionId);
      if (question === null || question.botThreadId !== input.threadId) {
        return yield* new NukoBotChatError({ message: "That question is not this Bot's." });
      }
      if (question.delivery === "failed") {
        const thread = yield* projections
          .findThread(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (gone(thread)) return yield* cannotAnswer();
        const seen = yield* see(question).pipe(
          Effect.mapError(
            () => new NukoBotChatError({ message: "Could not check your answer. Try again." }),
          ),
        );
        // A message still in the Bot's thread is sent, not copied; one that is gone gets a new one.
        const next =
          seen.kind === "missing" || seen.kind === "dead" ? question.attempt + 1 : question.attempt;
        yield* chat.delivery.rearm(question, next);
        const armed = yield* chat.delivery.find(input.questionId);
        if (armed !== null) yield* quietly(deliver(armed), armed.questionId);
        watched = new Set([...watched, input.threadId]);
      }
      const state = yield* chat.questionState(input.questionId);
      if (state === null) return yield* new NukoBotChatError({ message: "That question is gone." });
      return state;
    },
    lock.withPermits(1),
    Effect.uninterruptible,
  );

  // Untraced: runs for every domain event, and nearly all return at the type check.
  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    (event.type === "run.updated" ||
      event.type === "run.created" ||
      event.type === "provider-turn.updated") &&
    watched.has(event.threadId)
      ? lookSoon
      : Effect.void;

  /** Startup's look, then one per change or timer tick, for as long as the server runs. */
  const follow = Effect.gen(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(chat.asked, (asked) => {
        watched = new Set([...watched, asked.botThreadId]);
        return Effect.void;
      }),
    );
    return yield* Effect.forever(
      reconcile.pipe(
        Effect.andThen(Effect.sleep(LOOK_SPACING_MS)),
        Effect.andThen(Queue.take(looks).pipe(Effect.timeoutOption(SCAN_EVERY_MS))),
      ),
    );
  }).pipe(Effect.scoped);

  return { answer, retry, reconcile, onDomainEvent, follow };
});

/** Julio's answers to question cards, and their delivery to the Bots that asked. */
export class NukoQuestionDelivery extends Context.Service<
  NukoQuestionDelivery,
  Effect.Success<ReturnType<typeof makeNukoQuestionDelivery>>
>()("t3/nuko/botChat/questions/NukoQuestionDelivery") {}

/** Whether restart recovery still plans to continue a run, read from its stored effect. */
export const nukoContinuationPending =
  (outbox: Pick<EffectOutbox.EffectOutboxV2Shape, "get">) => (runId: RunId) =>
    outbox.get(`effect:restart-continuation:${runId}`).pipe(
      Effect.map(
        Option.match({
          onNone: () => false,
          onSome: ({ status }) => status === "pending" || status === "running",
        }),
      ),
      // Unknown: wait, and read again at the next look.
      Effect.orElseSucceed(() => true),
    );

export const layer = Layer.effect(
  NukoQuestionDelivery,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* makeNukoQuestionDelivery({
      chat: yield* NukoBotChat,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      dispatch: threads.dispatch,
      continuationPending: nukoContinuationPending(yield* EffectOutbox.EffectOutboxV2),
    });
  }),
).pipe(Layer.provide(EffectOutbox.layer));
