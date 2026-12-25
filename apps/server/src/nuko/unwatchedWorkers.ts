import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

interface Worker {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export const ensureUnwatchedWorkers = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_unwatched_workers (
    bot_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    owes_answer INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bot_thread_id, environment_id, thread_id)
  )
`;

const askedAt = (sql: SqlClient.SqlClient) => sql`COALESCE(
  json_extract(asked.payload_json, '$.startedAt'),
  CASE WHEN asked.status <> 'queued' THEN asked.requested_at END
)`;

export const makeUnwatchedWorkers = (sql: SqlClient.SqlClient) => {
  const row = (botThreadId: ThreadId, worker: Worker) => sql`
    bot_thread_id = ${botThreadId} AND environment_id = ${worker.environmentId}
      AND thread_id = ${worker.threadId}
  `;
  return {
    unwatch: (botThreadId: ThreadId, worker: Worker) =>
      sql`
        INSERT INTO nuko_unwatched_workers (bot_thread_id, environment_id, thread_id)
        VALUES (${botThreadId}, ${worker.environmentId}, ${worker.threadId})
        ON CONFLICT DO UPDATE SET owes_answer = 0
      `.pipe(Effect.asVoid),
    watch: (botThreadId: ThreadId, worker: Worker) =>
      sql`DELETE FROM nuko_unwatched_workers WHERE ${row(botThreadId, worker)}`.pipe(Effect.asVoid),
    has: (botThreadId: ThreadId, worker: Worker) =>
      sql`SELECT 1 FROM nuko_unwatched_workers WHERE ${row(botThreadId, worker)}`.pipe(
        Effect.map((rows) => rows.length > 0),
      ),
    asked: (botThreadId: ThreadId, worker: Worker) =>
      sql`UPDATE nuko_unwatched_workers SET owes_answer = 1 WHERE ${row(botThreadId, worker)}`.pipe(
        Effect.asVoid,
      ),
    answered: (botThreadId: ThreadId, worker: Worker) =>
      sql`UPDATE nuko_unwatched_workers SET owes_answer = 0 WHERE ${row(botThreadId, worker)}`.pipe(
        Effect.asVoid,
      ),
    ignores: Effect.fn("Nuko.unwatchedWorkerIgnored")(function* (
      botThreadId: ThreadId,
      worker: Worker,
      runId: RunId,
    ) {
      const [found] = yield* sql<{ readonly owes: number }>`
        SELECT owes_answer = 1 OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS asked ON asked.run_id = message.run_id
          JOIN orchestration_v2_projection_runs AS ended ON ended.run_id = ${runId}
          WHERE message.thread_id = ${worker.threadId} AND message.role = 'user'
            AND json_extract(message.payload_json, '$.senderThreadId') = ${botThreadId}
            AND ${askedAt(sql)} <= COALESCE(ended.completed_at, '9999')
            AND ${askedAt(sql)} >= COALESCE((
              SELECT max(told.completed_at) FROM orchestration_v2_projection_runs AS told
              JOIN nuko_bot_wakes AS wake
                ON wake.wake_key = 'run:' || told.run_id || ':' || ${botThreadId}
              WHERE told.thread_id = ${worker.threadId}
            ), '')
        ) AS owes
        FROM nuko_unwatched_workers WHERE ${row(botThreadId, worker)}
      `;
      return found?.owes === 0;
    }),
  };
};
