import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  continuationFailedBeforePrompt,
  continuationStartRetryDelayMs,
  runOutcome,
} from "../orchestration-v2/RestartBackgroundNote.ts";

const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/**
 * How long a continuation that failed to start may wait for its retry to be written. The process
 * that saw the failure writes it at once and no other process does, so nothing else bounds it.
 */
const START_RETRY_WRITE_WAIT_MS = 2 * 60_000;

type Outcome = "completed" | "failed" | "interrupted" | "cancelled";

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
 * that had the work, with the outcome to tell.
 */
export type RestartContinuationEnd =
  | { readonly state: "waiting" }
  | { readonly state: "ended"; readonly runId: RunId; readonly outcome: Outcome };

const isPendingRestartContinuation = (effect: EffectOutbox.OrchestrationEffectV2) =>
  effect.status === "pending" || effect.status === "running";

export const makeRestartContinuationWithdraw = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sql = yield* SqlClient.SqlClient;
  const effectId = (source: RunId) => `effect:restart-continuation:${source}`;
  return Effect.fn("Nuko.restartContinuation.withdrawRetry")(function* (
    threadId: ThreadId,
    source: RunId,
  ) {
    const commandId = CommandId.make(`command:nuko-continuation-retry-withdrawn:${source}`);
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      outbox
        .enqueue([
          {
            id: effectId(source),
            commandId,
            threadId,
            request: { type: "provider-runtime.continue", sourceRunId: source },
          },
        ])
        .pipe(
          Effect.andThen(sql`
            UPDATE orchestration_v2_effect_outbox
            SET status = 'cancelled', completed_at = ${at}, updated_at = ${at},
              last_error = 'The retry of this continuation start was never written.'
            WHERE effect_id = ${effectId(source)} AND command_id = ${commandId}
              AND status = 'pending'
          `),
        ),
    );
  });
});

export const makeRestartContinuationState = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const withdrawRetry = yield* makeRestartContinuationWithdraw;
  const effectId = (source: RunId) => `effect:restart-continuation:${source}`;
  const latestContinuationRun = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    run: OrchestrationV2Run,
  ) => {
    let latest = runs.find((candidate) => candidate.id === run.id) ?? run;
    const seen = new Set<string>();
    while (!seen.has(latest.id)) {
      seen.add(latest.id);
      const next = runs
        .filter((candidate) => candidate.restartContinuationOfRunId === latest.id)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      if (next === undefined) break;
      latest = next;
    }
    return latest;
  };
  const failedStart = Effect.fn("Nuko.restartContinuation.stateFailedStart")(function* (
    run: OrchestrationV2Run,
  ) {
    if (
      run.status !== "failed" ||
      run.startedAt !== null ||
      run.restartContinuationOfRunId === undefined
    )
      return "none" as const;
    const projection = yield* projections.getThreadRecords(
      run.threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [run.id] },
    );
    if (!continuationFailedBeforePrompt(run, projection.providerTurns)) return "none" as const;
    if (yield* projections.hasRunInterruptRequest(run.threadId, run.id)) return "none" as const;
    const retry = yield* outbox.get(effectId(run.id));
    if (Option.exists(retry, isPendingRestartContinuation)) return "pending" as const;
    if (Option.isSome(retry)) return "failed" as const;
    if (continuationStartRetryDelayMs(run, projection) === undefined) return "failed" as const;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const failedAt = run.completedAt === null ? now : DateTime.toEpochMillis(run.completedAt);
    if (now - failedAt < START_RETRY_WRITE_WAIT_MS) return "pending" as const;
    yield* withdrawRetry(run.threadId, run.id);
    const reread = yield* outbox.get(effectId(run.id));
    return Option.exists(reread, isPendingRestartContinuation)
      ? ("pending" as const)
      : ("failed" as const);
  });
  return Effect.fn("Nuko.restartContinuation.state")(function* (run: OrchestrationV2Run) {
    const own = yield* outbox.get(effectId(run.id));
    if (Option.exists(own, isPendingRestartContinuation)) {
      return { state: "pending" as const, latest: run };
    }
    const { runs } = yield* projections.getThreadRecords(run.threadId, ["runs"]);
    const latest = latestContinuationRun(runs, run);
    const state = yield* failedStart(latest);
    return { state, latest };
  });
});

/**
 * Reads where a run's work ended from the outbox and the projection, again on every look: a
 * continuation can fail to start, be retried, or lose its start to the next restart. It waits
 * only on steps the outbox or the orchestrator owns. A failed read answers `waiting`.
 */
export const makeRestartContinuationEnd = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const withdrawRetry = yield* makeRestartContinuationWithdraw;
  const effectId = (source: RunId) => `effect:restart-continuation:${source}`;

  /** A continuation that failed before its prompt: is its retry still to be written? */
  const failedStart = Effect.fn("Nuko.restartContinuation.failedStart")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run | undefined,
    now: number,
  ) {
    if (run?.status !== "failed" || run.restartContinuationOfRunId === undefined)
      return "no" as const;
    const records = yield* projections.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [run.id] },
    );
    if (!continuationFailedBeforePrompt(run, records.providerTurns)) return "no" as const;
    if (
      (yield* projections.hasRunInterruptRequest(threadId, run.id)) ||
      continuationStartRetryDelayMs(run, records) === undefined
    )
      return "given-up" as const;
    const failedAt = run.completedAt === null ? now : DateTime.toEpochMillis(run.completedAt);
    return now - failedAt < START_RETRY_WRITE_WAIT_MS
      ? ("retry-due" as const)
      : ("retry-overdue" as const);
  });

  const fateOf = Effect.fn("Nuko.restartContinuation.fate")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    /** The chain ended at `source` with nothing after it: someone's Stop, or Nuko gave up. */
    const gaveUp = (source: RunId) =>
      projections
        .hasRunInterruptRequest(threadId, source)
        .pipe(Effect.map((stop): Fate => ({ fate: stop ? "stopped" : "abandoned" })));
    let source = runId;
    // Each continuation is a newer run, so the chain ends; the set only guards against a bad record.
    const seen = new Set<RunId>();
    const withdrawn = new Set<RunId>();
    while (!seen.has(source)) {
      // The effect first: the continuation's message commits before its effect records success.
      const effect = yield* outbox.get(effectId(source));
      const messageId = MessageId.make(`message:restart-continuation:${source}`);
      const message = (yield* projections.getMessagesById(threadId, [messageId])).get(messageId);
      if (message === undefined) {
        if (Option.isSome(effect)) {
          // The outbox worker owns an unsettled effect: it runs it, or fails it after its retries.
          const { status } = effect.value;
          return status === "pending" || status === "running"
            ? ({ fate: "pending" } satisfies Fate)
            : yield* gaveUp(source);
        }
        // The failure commits first; its retry effect is written after.
        const run = yield* projections.getRun(threadId, source);
        const failed = yield* failedStart(threadId, run, now);
        if (failed === "retry-due") return { fate: "pending" } satisfies Fate;
        if (failed === "retry-overdue" && !withdrawn.has(source)) {
          // The retry may have been written meanwhile and won: read this run again either way.
          withdrawn.add(source);
          yield* withdrawRetry(threadId, source);
          continue;
        }
        // A continuation that never took its prompt had none of the work: wherever the look
        // starts, with nothing after it Nuko gave up.
        const tookNoWork =
          run?.restartContinuationOfRunId !== undefined &&
          (run.startedAt === null || failed !== "no");
        return source === runId && !tookNoWork
          ? ({ fate: "none" } satisfies Fate)
          : yield* gaveUp(source);
      }
      seen.add(source);
      // The orchestrator owns a dispatched run: it starts it, fails its start, or a Stop ends it.
      const next =
        message.runId === null ? undefined : yield* projections.getRun(threadId, message.runId);
      if (next === undefined) return yield* gaveUp(source);
      if (next.startedAt !== null) return { fate: "continued", runId: next.id } satisfies Fate;
      if (!TERMINAL.has(next.status)) return { fate: "pending" } satisfies Fate;
      // It ended unstarted (failed, or stopped by someone): only its own continuation can pick
      // the work up.
      source = next.id;
    }
    return yield* gaveUp(source);
  });

  /**
   * The outcome told for work that ended at `runId`: `cancelled` when a person or Bot stopped it,
   * `interrupted` when it ended early without a Stop (a restart cut it, Nuko gave up continuing
   * it, or the restart cut background work it awaited), else the run's own outcome.
   */
  const outcomeAt = Effect.fn("Nuko.restartContinuation.outcome")(function* (
    threadId: ThreadId,
    runId: RunId,
    ending: Outcome,
    fate: "none" | "abandoned" | "stopped",
  ) {
    if (fate === "stopped" || (yield* projections.hasRunInterruptRequest(threadId, runId)))
      return "cancelled" as const;
    const run = yield* projections.getRun(threadId, runId);
    // A prompt cancelled before it started was withdrawn by whoever queued it.
    if (run?.status === "cancelled" && run.startedAt === null) return "cancelled" as const;
    // Upstream's outcome for a run whose awaited background work a restart cut.
    switch (run === undefined ? ending : runOutcome(run)) {
      case "completed":
        return "completed" as const;
      case "failed":
        return fate === "abandoned" ? ("interrupted" as const) : ("failed" as const);
      case "rolled_back":
        return "cancelled" as const;
      default:
        return "interrupted" as const;
    }
  });

  const endOf = Effect.fn("Nuko.restartContinuation.end")(function* (
    threadId: ThreadId,
    runId: RunId,
    ended: Outcome,
  ) {
    let subject = runId;
    let outcome: Outcome | undefined = ended;
    const seen = new Set<RunId>();
    while (!seen.has(subject)) {
      seen.add(subject);
      // A continuation that still runs ends the work when it ends.
      if (outcome === undefined) return { state: "waiting" } satisfies RestartContinuationEnd;
      const next = yield* fateOf(threadId, subject);
      if (next.fate === "pending") return { state: "waiting" } satisfies RestartContinuationEnd;
      if (next.fate === "continued") {
        subject = next.runId;
        const status = (yield* projections.getRun(threadId, subject))?.status;
        outcome =
          status === "rolled_back"
            ? "cancelled"
            : status === "completed" ||
                status === "failed" ||
                status === "interrupted" ||
                status === "cancelled"
              ? status
              : undefined;
        continue;
      }
      return {
        state: "ended",
        runId: subject,
        outcome: yield* outcomeAt(threadId, subject, outcome, next.fate),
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
