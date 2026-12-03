import { MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  continuationFailedBeforePrompt,
  continuationStartRetryDelayMs,
} from "../orchestration-v2/RestartBackgroundNote.ts";

const MAX_HOPS = 5;
/** Started continuations followed from one run: more than any worker's restarts in a row. */
const MAX_CHAIN = 32;
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/** How long a planned continuation may be overdue before the run it continues counts as abandoned. */
const CONTINUATION_WAIT_MS = 15 * 60_000;
/**
 * How long a continuation that failed to start may wait for its retry to be written. The process
 * that saw the failure writes it at once and no other process does, so a restart gets no more time.
 */
const START_RETRY_WRITE_WAIT_MS = 2 * 60_000;

type Outcome = "completed" | "failed" | "interrupted" | "cancelled";
const OUTCOMES: ReadonlyArray<Outcome> = ["completed", "failed", "interrupted", "cancelled"];

/**
 * What became of an ended run: `none` (nobody planned to continue it), `pending` (a continuation
 * is still to come), `continued` (a later run started with the work), `abandoned` (Nuko planned
 * to continue it and did not) or `stopped` (a person or Bot stopped the continuation).
 */
type Fate =
  | { readonly fate: "none" | "pending" | "abandoned" | "stopped" }
  | { readonly fate: "continued"; readonly runId: RunId };

/**
 * The end a worker's run leads to: still `waiting` on a continuation, or `ended` at the last run
 * that had the work, with the outcome to tell. A run Nuko cut and did not continue was
 * interrupted; one whose continuation someone stopped was cancelled.
 */
export type RestartContinuationEnd =
  | { readonly state: "waiting" }
  | { readonly state: "ended"; readonly runId: RunId; readonly outcome: Outcome };

/**
 * Reads where a run's work ended from the outbox and the projection, again on every look: a
 * continuation can fail to start, be retried, or lose its start to the next restart. Every wait
 * that is not for a running turn has a deadline. A failed read answers `waiting`, to be read again.
 */
export const makeRestartContinuationEnd = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // What was due while the server was down gets its time again from this start.
  const since = yield* Clock.currentTimeMillis;
  const epoch = (at: DateTime.Utc | string | null | undefined) =>
    at == null ? undefined : typeof at === "string" ? Date.parse(at) : DateTime.toEpochMillis(at);

  /** A continuation that failed before its prompt: is its retry still to be written? */
  const failedStart = Effect.fn("Nuko.restartContinuation.failedStart")(function* (
    threadId: ThreadId,
    source: RunId,
    now: number,
  ) {
    const run = yield* projections.getRun(threadId, source);
    if (run?.status !== "failed" || run.restartContinuationOfRunId === undefined)
      return "no" as const;
    const records = yield* projections.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [source] },
    );
    if (!continuationFailedBeforePrompt(run, records.providerTurns)) return "no" as const;
    const retryDue =
      !(yield* projections.hasRunInterruptRequest(threadId, source)) &&
      continuationStartRetryDelayMs(run, records) !== undefined &&
      now - (epoch(run.completedAt) ?? since) < START_RETRY_WRITE_WAIT_MS;
    return retryDue ? ("retry-due" as const) : ("given-up" as const);
  });

  const fateOf = Effect.fn("Nuko.restartContinuation.fate")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    /** Still to come, unless it has been due for too long. */
    const awaited = (dueAt: number | undefined): Fate => ({
      fate: now - Math.max(dueAt ?? since, since) < CONTINUATION_WAIT_MS ? "pending" : "abandoned",
    });
    /** The chain ended at `source` with nothing after it: someone's Stop, or Nuko gave up. */
    const gaveUp = (source: RunId) =>
      projections
        .hasRunInterruptRequest(threadId, source)
        .pipe(Effect.map((stop): Fate => ({ fate: stop ? "stopped" : "abandoned" })));
    let source = runId;
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      // The effect first: the continuation's message commits before its effect records success.
      const effect = yield* outbox.get(`effect:restart-continuation:${source}`);
      const messageId = MessageId.make(`message:restart-continuation:${source}`);
      const message = (yield* projections.getMessagesById(threadId, [messageId])).get(messageId);
      if (message === undefined) {
        if (Option.isSome(effect)) {
          const { status, availableAt } = effect.value;
          return status === "pending" || status === "running"
            ? awaited(epoch(availableAt))
            : yield* gaveUp(source);
        }
        // The failure commits first; its retry effect is written after.
        const failed = yield* failedStart(threadId, source, now);
        if (failed === "retry-due") return { fate: "pending" } satisfies Fate;
        return hop === 0 && failed === "no"
          ? ({ fate: "none" } satisfies Fate)
          : yield* gaveUp(source);
      }
      if (message.runId === null) return awaited(epoch(message.createdAt));
      const next = yield* projections.getRun(threadId, message.runId);
      if (next === undefined) return awaited(undefined);
      if (next.startedAt !== null) return { fate: "continued", runId: next.id } satisfies Fate;
      // Not started: it still may. Once it ended unstarted (failed, or stopped by someone), only
      // its own continuation can pick the work up.
      if (!TERMINAL.has(next.status)) return awaited(epoch(next.requestedAt));
      source = next.id;
    }
    return yield* gaveUp(source);
  });

  const endOf = Effect.fn("Nuko.restartContinuation.end")(function* (
    threadId: ThreadId,
    runId: RunId,
    ended: Outcome,
  ) {
    let subject = runId;
    let outcome: Outcome | undefined = ended;
    for (let hop = 0; hop < MAX_CHAIN; hop += 1) {
      // A continuation that still runs ends the work when it ends.
      if (outcome === undefined) return { state: "waiting" } satisfies RestartContinuationEnd;
      const next = yield* fateOf(threadId, subject);
      if (next.fate === "pending") return { state: "waiting" } satisfies RestartContinuationEnd;
      if (next.fate === "continued") {
        subject = next.runId;
        const status = (yield* projections.getRun(threadId, subject))?.status;
        outcome = status === "rolled_back" ? "cancelled" : OUTCOMES.find((o) => o === status);
        continue;
      }
      return {
        state: "ended",
        runId: subject,
        outcome:
          outcome === "completed" || next.fate === "none"
            ? outcome
            : next.fate === "stopped"
              ? "cancelled"
              : "interrupted",
      } satisfies RestartContinuationEnd;
    }
    return { state: "waiting" } satisfies RestartContinuationEnd;
  });

  /** Where the work of `runId`, which ended with `ended`, came to its end. */
  return (
    threadId: ThreadId,
    runId: RunId,
    ended: Outcome,
  ): Effect.Effect<RestartContinuationEnd> =>
    endOf(threadId, runId, ended).pipe(Effect.orElseSucceed(() => ({ state: "waiting" }) as const));
});
