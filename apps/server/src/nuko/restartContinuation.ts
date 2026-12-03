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
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/** How long a planned continuation may be overdue before the run it continues counts as abandoned. */
const CONTINUATION_WAIT_MS = 15 * 60_000;
/**
 * How long a continuation that failed to start may wait for its retry to be written. The process
 * that saw the failure writes it at once and no other process does, so a restart gets no more time.
 */
const START_RETRY_WRITE_WAIT_MS = 2 * 60_000;

/**
 * What became of an ended run: `none` (nobody planned to continue it), `pending` (a continuation
 * is still to come), `continued` (a later run took the work; its end is the worker's end) or
 * `abandoned` (Nuko planned to continue it and did not).
 */
type RestartContinuationFate = "none" | "pending" | "continued" | "abandoned";

/** The outcome a run ends its worker with: one Nuko cut and did not continue was interrupted. */
export const endedOutcome = <A extends string>(
  fate: "none" | "abandoned",
  outcome: A,
): A | "interrupted" => (fate === "abandoned" && outcome !== "completed" ? "interrupted" : outcome);

/**
 * Reads a run's fate from the outbox and the projection, so it is the same after any restart. A
 * cut run settles before its continuation exists, and a continuation can fail to start and be
 * retried. Every `pending` answer ends at a deadline, after which the run is `abandoned`. A read
 * that fails answers `pending`: nothing ends on it, and the next look reads again.
 */
export const makeRestartContinuationFate = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // What was due while the server was down gets its time again from this start.
  const since = yield* Clock.currentTimeMillis;
  const epoch = (at: DateTime.Utc | string | null | undefined) =>
    at == null ? undefined : typeof at === "string" ? Date.parse(at) : DateTime.toEpochMillis(at);

  /** A continuation that failed before its prompt: is its retry still to be written? */
  const failedStart = Effect.fn("Nuko.restartContinuationFate.failedStart")(function* (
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

  const fate = Effect.fn("Nuko.restartContinuationFate")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    /** Still to come, unless it has been due for too long. */
    const awaited = (dueAt: number | undefined) =>
      now - Math.max(dueAt ?? since, since) < CONTINUATION_WAIT_MS
        ? ("pending" as const)
        : ("abandoned" as const);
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
            : ("abandoned" as const);
        }
        // The failure commits first; its retry effect is written after.
        const failed = yield* failedStart(threadId, source, now);
        if (failed === "retry-due") return "pending" as const;
        return hop === 0 && failed === "no" ? ("none" as const) : ("abandoned" as const);
      }
      if (message.runId === null) return awaited(epoch(message.createdAt));
      const next = yield* projections.getRun(threadId, message.runId);
      if (next === undefined) return awaited(undefined);
      if (next.startedAt !== null) return "continued" as const;
      // Not started: it still may. Once it ended unstarted (failed, or stopped by someone), only
      // its own continuation can pick the work up.
      if (!TERMINAL.has(next.status)) return awaited(epoch(next.requestedAt));
      source = next.id;
    }
    return "abandoned" as const;
  });

  return (threadId: ThreadId, runId: RunId): Effect.Effect<RestartContinuationFate> =>
    fate(threadId, runId).pipe(Effect.orElseSucceed(() => "pending" as const));
});
