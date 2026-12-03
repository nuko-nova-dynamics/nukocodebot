import { type MilestoneEvent, MessageId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { SqlClient } from "effect/sql/SqlClient";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { continuationStartRetryDelayMs } from "../orchestration-v2/RestartBackgroundNote.ts";

const MAX_HOPS = 5;
const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);
type Settlement = Extract<MilestoneEvent, { type: "thread.run_settled" }>;

/**
 * What became of a run a restart cut: `none` (no continuation planned), `pending` (still to come),
 * `continued` (a later run took the work; its end is the worker's end) or `abandoned`. A cut run
 * settles before its continuation exists, and a continuation can fail to start and be retried.
 */
export const restartContinuationFate = Effect.fn("Nuko.restartContinuationFate")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // A continuation that failed before its prompt commits first; its retry is enqueued after.
  const startRetryDue = Effect.fn("Nuko.restartContinuationFate.startRetryDue")(function* (
    source: RunId,
  ) {
    const run = yield* projections.getRun(threadId, source);
    if (run?.status !== "failed" || run.restartContinuationOfRunId === undefined) return false;
    if (yield* projections.hasRunInterruptRequest(threadId, source)) return false;
    const records = yield* projections.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [source] },
    );
    return continuationStartRetryDelayMs(run, records) !== undefined;
  });
  let source = runId;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    // The effect first: the continuation's message commits before its effect records success.
    const effect = yield* outbox.get(`effect:restart-continuation:${source}`);
    const messageId = MessageId.make(`message:restart-continuation:${source}`);
    const message = (yield* projections.getMessagesById(threadId, [messageId])).get(messageId);
    if (message === undefined) {
      if (Option.isSome(effect)) {
        const { status } = effect.value;
        return status === "pending" || status === "running"
          ? ("pending" as const)
          : ("abandoned" as const);
      }
      if (yield* startRetryDue(source)) return "pending" as const;
      return hop === 0 ? ("none" as const) : ("abandoned" as const);
    }
    if (message.runId === null) return "continued" as const;
    const next = yield* projections.getRun(threadId, message.runId);
    if (next === undefined) return "pending" as const;
    if (next.startedAt !== null) return "continued" as const;
    // Not started: it still may. Once it ended unstarted (failed, or stopped by someone), only
    // its own continuation can pick the work up.
    if (!TERMINAL.has(next.status)) return "pending" as const;
    source = next.id;
  }
  return "abandoned" as const;
});

export const ensureContinuedEnds = (sql: SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_continued_ends (
    run_id TEXT NOT NULL PRIMARY KEY,
    thread_id TEXT NOT NULL,
    event_json TEXT NOT NULL
  )
`;

/** Ends of cut runs whose wakes wait for the continuation; kept across restarts. */
export const makeContinuedEnds = (sql: SqlClient) => ({
  add: (event: Settlement) =>
    sql`
      INSERT OR IGNORE INTO nuko_continued_ends (run_id, thread_id, event_json)
      VALUES (${event.runId}, ${event.threadId ?? ""}, ${JSON.stringify(event)})
    `.pipe(Effect.asVoid),
  all: sql<{ event_json: string }>`SELECT event_json FROM nuko_continued_ends`.pipe(
    Effect.map((rows) => rows.map((row) => JSON.parse(row.event_json) as Settlement)),
  ),
  hasThread: (threadId: ThreadId) =>
    sql<{ found: number }>`
      SELECT 1 AS found FROM nuko_continued_ends WHERE thread_id = ${threadId} LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0)),
  remove: (runId: RunId) =>
    sql`DELETE FROM nuko_continued_ends WHERE run_id = ${runId}`.pipe(Effect.asVoid),
});
