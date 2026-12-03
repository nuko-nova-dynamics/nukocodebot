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
  isAwaitedWork,
} from "../orchestration-v2/RestartBackgroundNote.ts";

const MAX_HOPS = 5;
/** Started continuations followed from one run: more than any worker's restarts in a row. */
const MAX_CHAIN = 32;
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/**
 * How long a continuation that failed to start may wait for its retry to be written. The process
 * that saw the failure writes it at once and no other process does, so nothing else bounds it.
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
 * that had the work, with the outcome to tell. A run someone stopped was cancelled; one Nuko cut
 * and did not continue was interrupted.
 */
export type RestartContinuationEnd =
  | { readonly state: "waiting" }
  | { readonly state: "ended"; readonly runId: RunId; readonly outcome: Outcome };

/**
 * Reads where a run's work ended from the outbox and the projection, again on every look: a
 * continuation can fail to start, be retried, or lose its start to the next restart. It waits
 * only on steps the outbox or the orchestrator owns. A failed read answers `waiting`.
 */
export const makeRestartContinuationEnd = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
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

  /**
   * Makes an overdue retry final before anyone is told the work ended: the retry's effect id is
   * taken by a cancelled effect, so a retry written late changes nothing. No effect if one exists.
   */
  const withdrawRetry = Effect.fn("Nuko.restartContinuation.withdrawRetry")(function* (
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
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      // The effect first: the continuation's message commits before its effect records success.
      let effect = yield* outbox.get(effectId(source));
      const messageId = MessageId.make(`message:restart-continuation:${source}`);
      const message = (yield* projections.getMessagesById(threadId, [messageId])).get(messageId);
      if (message === undefined) {
        if (Option.isNone(effect)) {
          // The failure commits first; its retry effect is written after.
          const run = yield* projections.getRun(threadId, source);
          const failed = yield* failedStart(threadId, run, now);
          if (failed === "retry-due") return { fate: "pending" } satisfies Fate;
          if (failed === "retry-overdue") {
            yield* withdrawRetry(threadId, source);
            effect = yield* outbox.get(effectId(source));
          }
          if (Option.isNone(effect)) {
            // A continuation that never took its prompt had none of the work: wherever the look
            // starts, with nothing after it Nuko gave up.
            const tookNoWork =
              run?.restartContinuationOfRunId !== undefined &&
              (run.startedAt === null || failed !== "no");
            return hop === 0 && !tookNoWork
              ? ({ fate: "none" } satisfies Fate)
              : yield* gaveUp(source);
          }
        }
        // The outbox worker owns an unsettled effect: it runs it, or fails it after its retries.
        const { status } = effect.value;
        return status === "pending" || status === "running"
          ? ({ fate: "pending" } satisfies Fate)
          : yield* gaveUp(source);
      }
      // The orchestrator owns a dispatched run: it starts it, fails its start, or a Stop ends it.
      const next =
        message.runId === null ? undefined : yield* projections.getRun(threadId, message.runId);
      if (next === undefined) return { fate: "pending" } satisfies Fate;
      if (next.startedAt !== null) return { fate: "continued", runId: next.id } satisfies Fate;
      if (!TERMINAL.has(next.status)) return { fate: "pending" } satisfies Fate;
      // It ended unstarted (failed, or stopped by someone): only its own continuation can pick
      // the work up.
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
      const ending: Outcome = outcome;
      let told: Outcome;
      if (next.fate === "stopped") told = "cancelled";
      else if (next.fate === "none")
        // A Stop on the turn itself ends the work the same way as one on its continuation.
        told =
          ending !== "completed" && (yield* projections.hasRunInterruptRequest(threadId, subject))
            ? "cancelled"
            : ending;
      else if (ending !== "completed") told = "interrupted";
      else {
        // The turn completed. What Nuko did not continue is lost only if the restart cancelled
        // background work the turn awaited; an effect planned for a turn that then finished is not.
        const run = yield* projections.getRun(threadId, subject);
        told = (run?.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
          ? "interrupted"
          : "completed";
      }
      return { state: "ended", runId: subject, outcome: told } satisfies RestartContinuationEnd;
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
