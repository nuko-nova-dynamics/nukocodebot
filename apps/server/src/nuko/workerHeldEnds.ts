import type {
  OrchestrationV2StoredEvent,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

export const ensureWorkerHeldEnds = (sql: SqlClient) => sql`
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

type LiveEnd = StagedEnd & { readonly ordinal: number };
const liveFallbacks = new WeakMap<SqlClient, Map<ThreadId, LiveEnd>>();

export const makeWorkerHeldEnds = (sql: SqlClient) => ({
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
  all: sql<{ threadId: ThreadId }>`SELECT thread_id AS threadId FROM nuko_worker_held_ends`,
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

export const openWorkerDeliveryOwners = (sql: SqlClient, threadId: ThreadId, runId: RunId) =>
  sql<{ runId: RunId }>`
    SELECT run_id AS runId FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND run_id <> ${runId}
      AND status <> 'rolled_back'
      AND json_extract(payload_json, '$.delegatedCompletion.disposition') = 'open'
      AND json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
  `;

// Stage the newest completion in the event transaction. Publication and the Bot reactor
// happen after commit, so even a stop between the two leaves one recoverable record.
export const nukoStageWorkerEnds = Effect.fnUntraced(
  function* (sql: SqlClient, events: ReadonlyArray<OrchestrationV2StoredEvent>) {
    const completed = events.flatMap(({ event }) =>
      event.type === "run.updated" &&
      event.payload.status === "completed" &&
      event.payload.startedAt !== null &&
      event.payload.completedAt !== null &&
      event.payload.delegatedTaskId === undefined
        ? [{ run: event.payload, completedAt: DateTime.formatIso(event.payload.completedAt) }]
        : [],
    );
    if (completed.length === 0) return;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureWorkerHeldEnds(sql);
          const written = [];
          for (const { run, completedAt } of completed) {
            const rows = yield* sql<{ runId: RunId }>`
      INSERT INTO nuko_worker_held_ends (thread_id, run_id, ordinal, completed_at, provider_instance_id)
      SELECT ${run.threadId}, ${run.id}, ${run.ordinal}, ${completedAt}, ${run.providerInstanceId}
      WHERE NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE run_id = ${run.id} AND status = 'completed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${run.threadId}
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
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
      )
      .pipe(
        Effect.tap((written) =>
          Effect.sync(() => {
            const live = liveFallbacks.get(sql);
            if (live === undefined) return;
            for (const run of written) {
              if ((live.get(run.threadId)?.ordinal ?? Infinity) <= run.ordinal)
                live.delete(run.threadId);
            }
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const live = liveFallbacks.get(sql) ?? new Map<ThreadId, LiveEnd>();
            liveFallbacks.set(sql, live);
            for (const { run, completedAt } of completed) {
              if ((live.get(run.threadId)?.ordinal ?? -Infinity) >= run.ordinal) continue;
              live.delete(run.threadId);
              live.set(run.threadId, {
                runId: run.id,
                ordinal: run.ordinal,
                held: 0,
                completedAt,
                provider: run.providerInstanceId,
              });
              if (live.size > 256) live.delete(live.keys().next().value!);
            }
            yield* Effect.logWarning("Could not stage worker ends. Using live delivery.", {
              cause,
            });
          }),
        ),
      );
  },
  (effect) =>
    effect.pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not prepare worker ends.", { cause })),
    ),
);
