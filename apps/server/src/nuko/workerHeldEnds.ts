import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const ensureWorkerHeldEnds = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_worker_held_ends (
    thread_id TEXT NOT NULL PRIMARY KEY,
    run_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    completed_at TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL,
    held INTEGER NOT NULL DEFAULT 0
  )
`;

type StagedEnd = {
  readonly runId: RunId;
  readonly held: number;
  readonly completedAt: string;
  readonly provider: ProviderInstanceId;
};

/** The run statuses that end a turn a Bot can be told of. */
const ENDED: ReadonlyArray<string> = ["completed", "failed", "interrupted", "cancelled"];

type LiveEnd = StagedEnd & { readonly ordinal: number };
type CompletedEnd = { readonly run: OrchestrationV2Run; readonly completedAt: string };
const liveFallbacks = new WeakMap<SqlClient.SqlClient, Map<ThreadId, LiveEnd>>();

export const makeWorkerHeldEnds = (sql: SqlClient.SqlClient) => ({
  get: (threadId: ThreadId) =>
    Effect.suspend(() => {
      const live = liveFallbacks.get(sql)?.get(threadId);
      return live !== undefined
        ? Effect.succeed(live)
        : sql<StagedEnd>`
        SELECT run_id AS runId, held, completed_at AS completedAt, provider_instance_id AS provider
        FROM nuko_worker_held_ends WHERE thread_id = ${threadId}
      `.pipe(Effect.map(([row]) => row));
    }),
  hold: (threadId: ThreadId, runId: RunId) =>
    Effect.suspend(() => {
      const live = liveFallbacks.get(sql);
      const end = live?.get(threadId);
      if (live !== undefined && end?.runId === runId) {
        live.set(threadId, { ...end, held: 1 });
        return Effect.void;
      }
      return sql`UPDATE nuko_worker_held_ends SET held = 1 WHERE thread_id = ${threadId} AND run_id = ${runId}`.pipe(
        Effect.asVoid,
      );
    }),
  /**
   * The staged run's work ended at a later run, which staged no end of its own: stage that one,
   * held, as the work went on while it was staged.
   */
  follow: (threadId: ThreadId, runId: RunId, end: Omit<LiveEnd, "held">) =>
    Effect.suspend(() => {
      const live = liveFallbacks.get(sql);
      if (live?.get(threadId)?.runId === runId) {
        live.set(threadId, { ...end, held: 1 });
        return Effect.void;
      }
      return sql`
        UPDATE nuko_worker_held_ends
        SET run_id = ${end.runId}, ordinal = ${end.ordinal}, completed_at = ${end.completedAt},
          provider_instance_id = ${end.provider}, held = 1
        WHERE thread_id = ${threadId} AND run_id = ${runId}
      `.pipe(Effect.asVoid);
    }),
  all: sql<{
    threadId: ThreadId;
    completedAt: string;
  }>`SELECT thread_id AS threadId, completed_at AS completedAt FROM nuko_worker_held_ends`.pipe(
    NodeSqliteClient.readOnly,
  ),
  remove: (threadId: ThreadId, runId: RunId) =>
    Effect.suspend(() => {
      const live = liveFallbacks.get(sql);
      const end = live?.get(threadId);
      if (live !== undefined && end?.runId === runId) {
        live.delete(threadId);
        return sql`
          DELETE FROM nuko_worker_held_ends WHERE thread_id = ${threadId} AND ordinal <= ${end.ordinal}
        `.pipe(Effect.ignoreCause);
      }
      return sql`DELETE FROM nuko_worker_held_ends WHERE thread_id = ${threadId} AND run_id = ${runId}`.pipe(
        Effect.asVoid,
      );
    }),
});

export const openWorkerDeliveryOwners = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
) =>
  sql<{ runId: RunId }>`
    SELECT run_id AS runId FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND run_id <> ${runId}
      AND status <> 'rolled_back'
      AND json_extract(payload_json, '$.delegatedCompletion.disposition') = 'open'
      AND json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
  `.pipe(NodeSqliteClient.readOnly);

const CompactionPrompt = Schema.Struct({
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
  createdBy: Schema.optional(Schema.String),
  creationSource: Schema.optional(Schema.String),
  scheduledTaskId: Schema.optional(Schema.String),
});
type CompactionPrompt = typeof CompactionPrompt.Type & { readonly role: string };
const decodeStoredPrompt = Schema.decodeUnknownOption(Schema.fromJsonString(CompactionPrompt));

/** What this batch says about idle compactions, before the projection applies it. */
type CompactionBatch = {
  readonly prompts: ReadonlyMap<string, CompactionPrompt>;
  readonly failed: ReadonlySet<RunId>;
};

const promptKey = (threadId: string, messageId: string) => `${threadId}\u0000${messageId}`;

/** T3 Code's own idle `/compact`, not one a person typed or a scheduled task sent. */
const isServerIdleCompaction = (prompt: CompactionPrompt) =>
  prompt.createdBy === "agent" &&
  prompt.creationSource === "server" &&
  prompt.scheduledTaskId === undefined &&
  isCompactionCommandMessage({
    role: prompt.role,
    text: prompt.text,
    attachments: prompt.attachments,
  });

const compactionBatch = (events: ReadonlyArray<OrchestrationV2StoredEvent>): CompactionBatch => {
  const prompts = new Map<string, CompactionPrompt>();
  const failed = new Set<RunId>();
  for (const { event } of events) {
    if (event.type === "message.updated")
      prompts.set(promptKey(event.threadId, event.payload.id), event.payload);
    else if (
      event.type === "turn-item.updated" &&
      event.payload.type === "compaction" &&
      event.payload.status === "failed" &&
      event.payload.runId !== null
    )
      failed.add(event.payload.runId);
  }
  return { prompts, failed };
};

/**
 * Completed runs that were only a successful idle compaction. Such a run is server housekeeping,
 * not news of the worker, so it stages no end and wakes no Bot. A provider can complete the run
 * while the compaction itself failed; a failed compaction item in the batch or the projection
 * keeps the end, so a failure still wakes.
 */
const quietCompactions = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ends: ReadonlyArray<CompletedEnd>,
  batch: CompactionBatch,
) {
  const candidates = ends.filter(
    ({ run }) => run.status === "completed" && !batch.failed.has(run.id),
  );
  if (candidates.length === 0) return new Set<RunId>();
  const stored = yield* sql<{ threadId: string; messageId: string; role: string; payload: string }>`
    SELECT thread_id AS threadId, message_id AS messageId, role, payload_json AS payload
    FROM orchestration_v2_projection_messages
    WHERE ${sql.in(
      "message_id",
      candidates.map(({ run }) => run.userMessageId),
    )}
  `;
  const prompts = new Map<string, CompactionPrompt>();
  for (const row of stored) {
    // An unreadable prompt is not known housekeeping, so its end stays.
    const prompt = decodeStoredPrompt(row.payload);
    if (Option.isSome(prompt))
      prompts.set(promptKey(row.threadId, row.messageId), { ...prompt.value, role: row.role });
  }
  const quiet = new Set(
    candidates.flatMap(({ run }) => {
      const key = promptKey(run.threadId, run.userMessageId);
      const prompt = batch.prompts.get(key) ?? prompts.get(key);
      return prompt !== undefined && isServerIdleCompaction(prompt) ? [run.id] : [];
    }),
  );
  if (quiet.size === 0) return quiet;
  const failed = yield* sql<{ runId: RunId }>`
    SELECT run_id AS runId FROM orchestration_v2_projection_turn_items
    WHERE type = 'compaction' AND status = 'failed' AND ${sql.in("run_id", [...quiet])}
  `;
  for (const { runId } of failed) quiet.delete(runId);
  return quiet;
});

const stageableEnds = (
  sql: SqlClient.SqlClient,
  ends: ReadonlyArray<CompletedEnd>,
  batch: CompactionBatch,
) =>
  sql<{ kind: "run" | "thread"; id: string }>`
    SELECT 'run' AS kind, run_id AS id FROM orchestration_v2_projection_runs
    WHERE ${sql.in("status", ENDED)} AND ${sql.in(
      "run_id",
      ends.map(({ run }) => run.id),
    )}
    UNION ALL
    SELECT 'thread' AS kind, thread_id AS id FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND ${sql.in(
        "thread_id",
        ends.map(({ run }) => run.threadId),
      )}
  `.pipe(
    Effect.flatMap((rows) => {
      const skipped = new Set(rows.map(({ kind, id }) => `${kind}:${id}`));
      const ended = ends.filter(
        ({ run }) => !skipped.has(`run:${run.id}`) && !skipped.has(`thread:${run.threadId}`),
      );
      return quietCompactions(sql, ended, batch).pipe(
        Effect.map((quiet) => ended.filter(({ run }) => !quiet.has(run.id))),
      );
    }),
  );

// The guards read inside the savepoint so a transaction SQLite ends there surfaces as a failed
// rollback. They run before the projection applies this batch, so an earlier completion is not new.
const stageEnds = (
  sql: SqlClient.SqlClient,
  eligible: { ends: ReadonlyArray<CompletedEnd> },
  batch: CompactionBatch,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      eligible.ends = yield* stageableEnds(sql, eligible.ends, batch);
      yield* ensureWorkerHeldEnds(sql);
      const written = [];
      for (const { run, completedAt } of eligible.ends) {
        const rows = yield* sql<{ runId: RunId }>`
          INSERT INTO nuko_worker_held_ends (thread_id, run_id, ordinal, completed_at, provider_instance_id)
          VALUES (${run.threadId}, ${run.id}, ${run.ordinal}, ${completedAt}, ${run.providerInstanceId})
          ON CONFLICT(thread_id) DO UPDATE SET
            run_id = excluded.run_id,
            ordinal = excluded.ordinal,
            completed_at = excluded.completed_at,
            provider_instance_id = excluded.provider_instance_id,
            held = 0
          WHERE excluded.ordinal >= nuko_worker_held_ends.ordinal
          RETURNING run_id AS runId
        `;
        if (rows.length > 0) written.push(run);
      }
      return written;
    }),
  );

// Stage the thread's newest end in the event transaction. Publication and the Bot reactor
// happen after commit, so even a stop between the two leaves one recoverable record. An end that
// did not complete is staged too: a restart may cut the turn and stop again before any Bot heard,
// and the newest end replaces an earlier turn's, which must not be told as the worker's end.
export const nukoStageWorkerEnds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  const completed = events.flatMap(({ event }) =>
    event.type === "run.updated" &&
    ENDED.includes(event.payload.status) &&
    event.payload.startedAt !== null &&
    event.payload.completedAt !== null &&
    // A delegated task's completed turn reports to the task's parent, not to Bots.
    (event.payload.status !== "completed" || event.payload.delegatedTaskId === undefined)
      ? [{ run: event.payload, completedAt: DateTime.formatIso(event.payload.completedAt) }]
      : [],
  );
  if (completed.length === 0) return;
  const eligible = { ends: completed };
  const staged = yield* Effect.exit(stageEnds(sql, eligible, compactionBatch(events)));
  const live = liveFallbacks.get(sql);
  if (Exit.isSuccess(staged)) {
    for (const run of staged.value) {
      if ((live?.get(run.threadId)?.ordinal ?? Infinity) <= run.ordinal) live?.delete(run.threadId);
    }
    return;
  }
  // A failed savepoint rollback dies: SQLite ended the whole event transaction
  // (SQLITE_FULL, IOERR, NOMEM), so the core write must fail rather than continue in autocommit.
  if (Cause.hasDies(staged.cause)) return yield* Effect.failCause(staged.cause);
  const fallback = live ?? new Map<ThreadId, LiveEnd>();
  liveFallbacks.set(sql, fallback);
  for (const { run, completedAt } of eligible.ends) {
    if ((fallback.get(run.threadId)?.ordinal ?? -Infinity) >= run.ordinal) continue;
    fallback.delete(run.threadId);
    fallback.set(run.threadId, {
      runId: run.id,
      ordinal: run.ordinal,
      held: 0,
      completedAt,
      provider: run.providerInstanceId,
    });
    if (fallback.size > 256) fallback.delete(fallback.keys().next().value!);
  }
  yield* Effect.logWarning("Could not stage worker ends. Using live delivery.", {
    cause: staged.cause,
  });
});
