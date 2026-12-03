import { OrchestratorMcpFailure, RunId as RunIdSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type {
  OrchestrationV2ConversationMessage,
  OrchestratorMcpThreadDetail,
  OrchestratorMcpThreadRun,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { SqlClient } from "effect/sql/SqlClient";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import type { OrchestratorMcpThreadReadInput } from "@t3tools/contracts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";

export type WorkerReplyOrigin = NonNullable<OrchestratorMcpThreadRun["nukoReplyOrigin"]>;
export interface WorkerReply {
  readonly runId: RunId;
  readonly ordinal: number;
  readonly completedAt: string;
  readonly origin: WorkerReplyOrigin;
  /** Whether the reply asks something; unknown for a peer that does not say. */
  readonly asks?: boolean | undefined;
}

/** A question mark that ends a sentence, so not one inside a URL's query. */
const replyAsksQuestion = (text: string) => /\?(?=$|[\s"'”’)\]*_`])/mu.test(text);

/**
 * A worker's first reply to the Bot that launched it is its "started, still working" note. The
 * Bot reads it with the end instead of being woken for it, unless it asks something.
 */
export const isQuietProgressReply = (reply: WorkerReply) =>
  reply.origin === "watcher" && reply.ordinal === 1 && reply.asks === false;

function replyFrom(
  trigger: OrchestrationV2ConversationMessage | undefined,
  fromWatcher: (message: OrchestrationV2ConversationMessage) => boolean,
): WorkerReplyOrigin | undefined {
  if (trigger?.role !== "user" || trigger.notification || trigger.delegatedCompletion)
    return undefined;
  return fromWatcher(trigger) ? "watcher" : nukoIsJulioMessage(trigger) ? "julio" : undefined;
}

const writtenReplies = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
  messages.filter(
    (message) => message.role === "assistant" && !message.streaming && message.text.trim() !== "",
  );

const replyCacheKey = (...parts: ReadonlyArray<string>) => JSON.stringify(parts);
const encodeCandidates = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(RunIdSchema)));
const unreadableReplies = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Could not read the worker’s replies.",
  });

// The home cursor can be pinned behind an active older run. Cache the current window per watcher.
type PeerReply = { readonly origin: WorkerReplyOrigin; readonly asks: boolean };
const peerClassifications = new WeakMap<
  SqlClient,
  Map<string, ReadonlyMap<string, PeerReply | null>>
>();

export const nukoWorkerReplyFields = Effect.fn("Nuko.workerReplies")(function* (
  scope: McpInvocationScope,
  input: OrchestratorMcpThreadReadInput,
  recentRuns: ReadonlyArray<OrchestratorMcpThreadRun>,
) {
  const watcher = scope.client?.senderThread;
  const after = input.nukoWatchAfter;
  if (watcher === undefined || after === undefined) return {};
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient));
  if (sql === undefined) return {};
  const classified = peerClassifications.get(sql) ?? new Map();
  peerClassifications.set(sql, classified);
  const completed = recentRuns.filter(
    (run) => run.status === "completed" && run.completedAt !== null,
  );
  const candidates = completed.filter((run) => run.ordinal > after);
  if (candidates.length === 0) return {};
  const key = replyCacheKey(watcher.environmentId, watcher.threadId, input.threadId);
  const previous = classified.get(key);
  const known = new Map(
    completed.flatMap(({ runId }) => {
      const value = previous?.get(runId);
      return value === undefined ? [] : [[runId, value] as const];
    }),
  );
  const unseen = candidates.filter(({ runId }) => !known.has(runId)).map(({ runId }) => runId);
  if (unseen.length > 0) {
    const encoded = yield* encodeCandidates(unseen).pipe(Effect.mapError(unreadableReplies));
    // Keep message text on the peer. Filter starters by metadata, then test for a written answer.
    const [reply] = yield* sql<{ readonly runId: string; readonly origin: WorkerReplyOrigin }>`
        SELECT run.run_id AS runId,
          CASE WHEN json_extract(starter.payload_json, '$.linkedSender.threadId') = ${watcher.threadId}
            THEN 'watcher' ELSE 'julio' END AS origin
        FROM json_each(${encoded}) AS candidate
        JOIN orchestration_v2_projection_runs AS run ON run.run_id = candidate.value
        JOIN orchestration_v2_projection_messages AS starter
          ON starter.message_id = json_extract(run.payload_json, '$.userMessageId')
        WHERE run.thread_id = ${input.threadId} AND run.status = 'completed'
          AND starter.thread_id = run.thread_id AND starter.role = 'user'
          AND json_extract(starter.payload_json, '$.notification') IS NULL
          AND json_extract(starter.payload_json, '$.delegatedCompletion') IS NULL
          AND (
            (json_extract(starter.payload_json, '$.linkedSender.threadId') = ${watcher.threadId}
              AND json_extract(starter.payload_json, '$.linkedSender.environmentId') = ${watcher.environmentId})
            OR (json_extract(starter.payload_json, '$.createdBy') = 'user'
              AND json_extract(starter.payload_json, '$.creationSource') <> 'server'
              AND json_extract(starter.payload_json, '$.senderThreadId') IS NULL
              AND json_extract(starter.payload_json, '$.linkedSender') IS NULL
              AND json_extract(starter.payload_json, '$.scheduledTaskId') IS NULL
              AND json_extract(starter.payload_json, '$.context.guest') IS NULL)
          )
          AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages AS answer
            WHERE answer.run_id = run.run_id
              AND answer.thread_id = starter.thread_id
              AND answer.role = 'assistant' AND answer.streaming = 0
              AND trim(json_extract(answer.payload_json, '$.text'), char(9, 10, 11, 12, 13, 32)) <> ''
          )
        ORDER BY run.ordinal DESC
        LIMIT 1
      `.pipe(Effect.mapError(unreadableReplies));
    const answers =
      reply === undefined
        ? []
        : yield* sql<{ readonly text: string | null }>`
            SELECT json_extract(payload_json, '$.text') AS text
            FROM orchestration_v2_projection_messages
            WHERE run_id = ${reply.runId} AND thread_id = ${input.threadId}
              AND role = 'assistant' AND streaming = 0
          `.pipe(Effect.mapError(unreadableReplies));
    const asks = answers.some((answer) => replyAsksQuestion(answer.text ?? ""));
    for (const runId of unseen)
      known.set(runId, reply?.runId === runId ? { origin: reply.origin, asks } : null);
  }
  classified.delete(key);
  classified.set(key, known);
  if (classified.size > 256) classified.delete(classified.keys().next().value!);
  const newest = candidates.find(({ runId }) => known.get(runId) != null);
  const found = newest === undefined ? undefined : known.get(newest.runId);
  return newest === undefined || found == null
    ? {}
    : {
        recentRuns: recentRuns.map((run) =>
          run.runId === newest.runId
            ? { ...run, nukoReplyOrigin: found.origin, nukoReplyAsks: found.asks }
            : run,
        ),
      };
});

export const localWorkerReply = Effect.fn("Nuko.localWorkerReply")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId,
  watchers: ReadonlySet<ThreadId>,
) {
  const { runs, messages } = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
    runIds: [runId],
    messageRunIds: [runId],
    messageRoles: ["user"],
  });
  const run = runs[0];
  if (run?.completedAt == null) return undefined;
  const trigger = messages.find((message) => message.id === run.userMessageId);
  const sender = trigger?.senderThreadId;
  const origin = replyFrom(trigger, () => sender !== undefined && watchers.has(sender));
  if (origin === undefined) return undefined;
  const answer = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  });
  const written = writtenReplies(answer.messages);
  if (written.length === 0) return undefined;
  return {
    runId,
    ordinal: run.ordinal,
    completedAt: DateTime.formatIso(run.completedAt),
    origin,
    asks: written.some((message) => replyAsksQuestion(message.text)),
    sender,
  };
});

/** Whether a finished run's written reply asks something. */
export const nukoRunAsks = Effect.fn("Nuko.runAsks")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId,
) {
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  });
  return writtenReplies(messages).some((message) => replyAsksQuestion(message.text));
});

export const replyOriginText = (origin: WorkerReplyOrigin) =>
  origin === "watcher"
    ? "It replied to your message."
    : "It replied to a message Julio typed in the worker’s thread.";

export function workerReplyUpdate(
  thread: Pick<OrchestratorMcpThreadDetail, "pendingBackgroundTasks">,
  worker: string,
) {
  const waits = new Set<string>();
  for (const task of thread.pendingBackgroundTasks ?? []) {
    if (!backgroundWorkHoldsCompletion([task])) continue;
    waits.add(
      isPullRequestWatchTask(task)
        ? "a pull request watch"
        : task.kind === "subagent"
          ? "a delegated task"
          : task.kind === "command"
            ? "a background command"
            : task.kind === "monitor"
              ? "a monitor"
              : "a background task",
    );
  }
  const reason =
    waits.size === 0 ? "" : ` It is waiting on ${new Intl.ListFormat("en").format(waits)}.`;
  return `${worker} replied and is still working.${reason}`;
}

export const WORKER_REPLY_GUIDANCE =
  "If this answers something Julio is waiting for, tell him the answer and say the worker is still working. Keep the work open and leave it unreported.";

export function foldedWorkerReply(reply: WorkerReply) {
  return `Earlier reply in run ${reply.ordinal}. ${replyOriginText(reply.origin)} Read that reply and tell Julio the answer if he is waiting for it.`;
}
