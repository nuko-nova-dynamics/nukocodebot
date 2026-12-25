import {
  CommandId,
  type EnvironmentId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { NUKO_OWNER_RELAY_PREFIX } from "@t3tools/contracts/bots";
import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ThreadManagementService,
  type ThreadManagementServiceShape,
} from "../orchestration-v2/ThreadManagementService.ts";
import { untoldBatches } from "./botWakeBatch.ts";
import { NUKO_BOT_REPLY_NAMESPACE } from "./botChat/linkedReply.ts";
import { replyNeedsBot } from "./workerReplies.ts";

export type WorkerRunTold =
  | {
      readonly state: "told";
      readonly inBotRun?: RunId;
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
const PENDING_BOT_RUN_STATUSES = new Set(["queued", "preparing", "starting"]);

export interface WorkerRun {
  readonly botThreadId: ThreadId;
  readonly local: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
}

export const workerEndWakeKey = (run: WorkerRun) =>
  run.local
    ? `run:${run.runId}:${run.botThreadId}`
    : JSON.stringify([run.environmentId, run.threadId, run.botThreadId, `run:${run.runId}`]);

const epochMs = (iso: string | null | undefined) => {
  if (iso == null) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
};

const remoteDelegatedTasksOfRun = (sql: SqlClient.SqlClient, run: WorkerRun) =>
  run.local
    ? Effect.succeed([])
    : sql<{ readonly taskId: NodeId; readonly status: string; readonly delivery: string | null }>`
        SELECT subagent_id AS taskId, status, completion_delivery_state AS delivery
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${run.botThreadId}
          AND json_extract(payload_json, '$.remoteChild.environmentId') = ${run.environmentId}
          AND json_extract(payload_json, '$.remoteChild.threadId') = ${run.threadId}
          AND json_extract(payload_json, '$.remoteChild.runId') = ${run.runId}
      `;

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const workerMessagesAtRunEnd = Effect.fn("Nuko.workerMessagesAtRunEnd")(function* (
  sql: SqlClient.SqlClient,
  run: Pick<
    WorkerRun,
    "botThreadId" | "local" | "environmentId" | "threadId" | "startedAt" | "completedAt"
  >,
) {
  const started = epochMs(run.startedAt);
  const completed = epochMs(run.completedAt);
  if (started === undefined || completed === undefined) return { accepted: [], pending: false };
  const from = isoAt(Math.max(started, completed - WORKER_REPORT_WINDOW_MS));
  const to = isoAt(completed + LINKED_CLOCK_SLACK_MS);
  const rows = yield* sql<{
    readonly botRunId: RunId;
    readonly botRunStatus: string | null;
    readonly botRunStarted: number;
    readonly itemStatus: string | null;
  }>`
    SELECT message.run_id AS botRunId, bot_run.status AS botRunStatus,
      json_extract(bot_run.payload_json, '$.startedAt') IS NOT NULL AS botRunStarted,
      (
        SELECT item.status FROM orchestration_v2_projection_turn_items AS item
        WHERE item.run_id = message.run_id AND item.type = 'user_message'
          AND json_extract(item.payload_json, '$.messageId') = message.message_id
        LIMIT 1
      ) AS itemStatus
    FROM orchestration_v2_projection_messages AS message
    LEFT JOIN orchestration_v2_projection_runs AS bot_run ON bot_run.run_id = message.run_id
    WHERE message.thread_id = ${run.botThreadId} AND message.role = 'user'
      AND message.run_id IS NOT NULL
      AND message.created_at >= ${from} AND message.created_at <= ${to}
      AND ${
        run.local
          ? sql`json_extract(message.payload_json, '$.senderThreadId') = ${run.threadId}`
          : sql`json_extract(message.payload_json, '$.linkedSender.environmentId') = ${run.environmentId}
              AND json_extract(message.payload_json, '$.linkedSender.threadId') = ${run.threadId}`
      }
    ORDER BY message.created_at DESC
  `;
  return {
    accepted: rows
      .filter((row) => row.botRunStarted === 1 && row.itemStatus === "completed")
      .map((row) => row.botRunId),
    pending: rows.some(
      (row) =>
        row.itemStatus === "pending" ||
        (row.botRunStarted !== 1 &&
          row.botRunStatus !== null &&
          PENDING_BOT_RUN_STATUSES.has(row.botRunStatus)),
    ),
  };
});

const completionReachedBot = (delivery: string | null) =>
  delivery === "delivered" || delivery === "acknowledged";

export const workerRunTold = Effect.fn("Nuko.workerRunTold")(function* (
  sql: SqlClient.SqlClient,
  run: WorkerRun,
  completedAskingNothing: boolean,
) {
  const tasks = yield* remoteDelegatedTasksOfRun(sql, run);
  if (tasks.some((task) => task.delivery === "delivered"))
    return { state: "told", acknowledge: [] } satisfies WorkerRunTold;
  const completionsToCome = tasks.filter((task) => task.delivery !== "disposed");
  const reports = completedAskingNothing
    ? yield* workerMessagesAtRunEnd(sql, run)
    : { accepted: [], pending: false };
  const observedByRunId = reports.accepted[0];
  if (tasks.some((task) => completionReachedBot(task.delivery)))
    return {
      state: "told",
      acknowledge: [],
      ...(observedByRunId === undefined ? {} : { inBotRun: observedByRunId }),
    } satisfies WorkerRunTold;
  if (observedByRunId !== undefined)
    return {
      state: "told",
      inBotRun: observedByRunId,
      acknowledge: completionsToCome
        .filter((task) => TERMINAL_TASK_STATUSES.has(task.status))
        .map((task) => ({ taskId: task.taskId, observedByRunId })),
    } satisfies WorkerRunTold;
  if (run.local || (completionsToCome.length === 0 && !reports.pending))
    return { state: "no" } satisfies WorkerRunTold;
  return {
    state: "waiting",
    queuedForBot:
      reports.pending ||
      completionsToCome.some(
        (task) => task.delivery === "claimed" && TERMINAL_TASK_STATUSES.has(task.status),
      ),
  } satisfies WorkerRunTold;
});

export const workerEndReachedBot = Effect.fn("Nuko.workerEndReachedBot")(function* (
  sql: SqlClient.SqlClient,
  run: WorkerRun,
) {
  const isEndWake = sql`wake.wake_key = ${workerEndWakeKey(run)}`;
  const endWakeReached = yield* sql<{ readonly n: number }>`
    SELECT 1 AS n FROM nuko_bot_wakes AS wake
    WHERE ${isEndWake} AND wake.sent_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM (${untoldBatches(sql, isEndWake)}) WHERE over = 1)
  `;
  if (endWakeReached.length > 0) return true;
  return (yield* remoteDelegatedTasksOfRun(sql, run)).some((task) =>
    completionReachedBot(task.delivery),
  );
});

const REPLY_BEFORE_SEEN_END_MS = 60_000;

export const botTookReplyOfEndedRun = Effect.fn("Nuko.botTookReplyOfEndedRun")(function* (
  sql: SqlClient.SqlClient,
  ended: { readonly botThreadId: ThreadId; readonly runId: RunId; readonly endedAtMs: number },
) {
  const replyIds = [NUKO_BOT_REPLY_NAMESPACE, NUKO_OWNER_RELAY_PREFIX].map(
    (prefix) => `${prefix}${ended.runId}:${ended.botThreadId}`,
  );
  const taken = yield* sql<{ readonly n: number }>`
    SELECT 1 AS n FROM orchestration_v2_projection_messages AS message
    JOIN orchestration_v2_projection_runs AS bot_run ON bot_run.run_id = message.run_id
    WHERE message.thread_id = ${ended.botThreadId} AND ${sql.in("message.message_id", replyIds)}
      AND message.created_at >= ${isoAt(ended.endedAtMs - REPLY_BEFORE_SEEN_END_MS)}
      AND json_extract(bot_run.payload_json, '$.startedAt') IS NOT NULL
    LIMIT 1
  `;
  return taken.length > 0;
});

const acknowledgeReportedRemoteTask = Effect.fn("Nuko.acknowledgeReportedRemoteTask")(function* (
  sql: SqlClient.SqlClient,
  threads: Pick<ThreadManagementServiceShape, "dispatch">,
  task: {
    readonly botThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly startedAt: string | null | undefined;
    readonly completedAt: string | null | undefined;
  },
) {
  const reports = yield* workerMessagesAtRunEnd(sql, { ...task, local: false });
  const observedByRunId = reports.accepted[0];
  if (observedByRunId === undefined) return;
  yield* threads.dispatch({
    type: "delegated_task.completion-delivery.acknowledge",
    commandId: CommandId.make(`nuko:worker-reported:${task.taskId}`),
    parentThreadId: task.botThreadId,
    taskId: task.taskId,
    observedByRunId,
  });
});

export const nukoReportedRemoteTaskAck = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService;
  return (
    parent: NukoBotCandidate<object> | null,
    botThreadId: ThreadId,
    taskId: NodeId,
    remote: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
    run: { readonly startedAt: string | null; readonly completedAt: string | null } | undefined,
    end: { readonly status: string; readonly text: string | undefined; readonly prompt: string },
  ) =>
    nukoIsBot(parent) &&
    end.status === "completed" &&
    !replyNeedsBot(end.text ?? "", undefined, end.prompt)
      ? acknowledgeReportedRemoteTask(sql, threads, {
          botThreadId,
          taskId,
          environmentId: remote.environmentId,
          threadId: remote.threadId,
          startedAt: run?.startedAt,
          completedAt: run?.completedAt,
        })
      : Effect.void;
});
