import type { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

export type WorkerRunTold =
  | {
      readonly state: "told";
      readonly acknowledge: ReadonlyArray<{
        readonly taskId: NodeId;
        readonly observedByRunId: RunId;
      }>;
    }
  | { readonly state: "waiting"; readonly queuedForBot: boolean }
  | { readonly state: "no" };

const WORKER_REPORT_WINDOW_MS = 30_000;
const LINKED_CLOCK_SLACK_MS = 5_000;

const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

export interface WorkerRun {
  readonly botThreadId: ThreadId;
  readonly local: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly watchedRunId?: RunId | undefined;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
}

export const workerEndWakeKey = (run: WorkerRun) =>
  run.local
    ? `run:${run.runId}:${run.botThreadId}`
    : JSON.stringify([run.environmentId, run.threadId, run.botThreadId, `run:${run.runId}`]);

const remoteDelegatedTasksOfRun = (sql: SqlClient, run: WorkerRun) =>
  run.local
    ? Effect.succeed([])
    : sql<{ readonly taskId: NodeId; readonly status: string; readonly delivery: string | null }>`
        SELECT subagent_id AS taskId, status, completion_delivery_state AS delivery
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${run.botThreadId}
          AND json_extract(payload_json, '$.remoteChild.environmentId') = ${run.environmentId}
          AND json_extract(payload_json, '$.remoteChild.threadId') = ${run.threadId}
          AND json_extract(payload_json, '$.remoteChild.runId')
            IN (${run.watchedRunId ?? run.runId}, ${run.runId})
      `;

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const workerMessagesAtRunEnd = (sql: SqlClient, run: WorkerRun) => {
  if (run.startedAt == null || run.completedAt == null) return Effect.succeed([]);
  const started = Date.parse(run.startedAt);
  const completed = Date.parse(run.completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(completed)) return Effect.succeed([]);
  const from = isoAt(Math.max(started, completed - WORKER_REPORT_WINDOW_MS));
  const to = isoAt(completed + LINKED_CLOCK_SLACK_MS);
  return sql<{ readonly botRunId: RunId | null }>`
    SELECT run_id AS botRunId FROM orchestration_v2_projection_messages
    WHERE thread_id = ${run.botThreadId} AND role = 'user'
      AND created_at >= ${from} AND created_at <= ${to}
      AND ${
        run.local
          ? sql`json_extract(payload_json, '$.senderThreadId') = ${run.threadId}`
          : sql`json_extract(payload_json, '$.linkedSender.environmentId') = ${run.environmentId}
              AND json_extract(payload_json, '$.linkedSender.threadId') = ${run.threadId}`
      }
  `;
};

const completionReachedBot = (delivery: string | null) =>
  delivery === "delivered" || delivery === "acknowledged";

export const workerRunTold = Effect.fn("Nuko.workerRunTold")(function* (
  sql: SqlClient,
  run: WorkerRun,
) {
  const tasks = yield* remoteDelegatedTasksOfRun(sql, run);
  if (tasks.some((task) => completionReachedBot(task.delivery)))
    return { state: "told", acknowledge: [] } satisfies WorkerRunTold;
  const completionsToCome = tasks.filter((task) => task.delivery !== "disposed");
  const reports = yield* workerMessagesAtRunEnd(sql, run);
  if (reports.length > 0) {
    if (completionsToCome.length === 0)
      return { state: "told", acknowledge: [] } satisfies WorkerRunTold;
    const observedByRunId = reports.find((report) => report.botRunId !== null)?.botRunId ?? null;
    if (
      observedByRunId === null ||
      completionsToCome.some((task) => !TERMINAL_TASK_STATUSES.has(task.status))
    )
      return { state: "waiting", queuedForBot: false } satisfies WorkerRunTold;
    return {
      state: "told",
      acknowledge: completionsToCome.map((task) => ({ taskId: task.taskId, observedByRunId })),
    } satisfies WorkerRunTold;
  }
  if (completionsToCome.length === 0) return { state: "no" } satisfies WorkerRunTold;
  return {
    state: "waiting",
    queuedForBot: completionsToCome.some(
      (task) => task.delivery === "claimed" && TERMINAL_TASK_STATUSES.has(task.status),
    ),
  } satisfies WorkerRunTold;
});

export const workerEndReachedBot = Effect.fn("Nuko.workerEndReachedBot")(function* (
  sql: SqlClient,
  run: WorkerRun,
) {
  const endWakeSent = yield* sql<{ readonly n: number }>`
    SELECT 1 AS n FROM nuko_bot_wakes
    WHERE wake_key = ${workerEndWakeKey(run)} AND sent_at IS NOT NULL LIMIT 1
  `;
  if (endWakeSent.length > 0) return true;
  return (yield* remoteDelegatedTasksOfRun(sql, run)).some((task) =>
    completionReachedBot(task.delivery),
  );
});
