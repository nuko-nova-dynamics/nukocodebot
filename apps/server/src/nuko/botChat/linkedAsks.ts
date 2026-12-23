import type { EnvironmentId, NukoAskingRun, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

const KEPT_DAYS = 7;

const ensureLinkedAsksTable = (sql: SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_linked_asks (
    bot_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    origin_run_id TEXT NOT NULL,
    asked_at TEXT NOT NULL,
    PRIMARY KEY (bot_thread_id, environment_id, thread_id, run_id, origin_run_id)
  )
`;

export const makeLinkedAsks = (sql: SqlClient) => {
  const asking = (botThreadId: ThreadId, rows: ReadonlyArray<{ readonly origin: RunId }>) =>
    rows.map(({ origin }): NukoAskingRun => ({ botThreadId, originRunId: origin }));
  const latest = (botThreadId: ThreadId, environmentId: string, threadId: string) =>
    sql<{ readonly origin: RunId }>`
      SELECT origin_run_id AS origin FROM nuko_linked_asks
      WHERE bot_thread_id = ${botThreadId} AND environment_id = ${environmentId}
        AND thread_id = ${threadId}
      ORDER BY asked_at DESC, rowid DESC LIMIT 1
    `;
  return {
    remember: Effect.fn("Nuko.rememberLinkedAsk")(function* (ask: {
      readonly botThreadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly originRunId: RunId;
    }) {
      const now = yield* DateTime.now;
      yield* ensureLinkedAsksTable(sql);
      yield* sql`
        DELETE FROM nuko_linked_asks
        WHERE asked_at < ${DateTime.formatIso(DateTime.subtract(now, { days: KEPT_DAYS }))}
      `;
      yield* sql`
        INSERT OR IGNORE INTO nuko_linked_asks
          (bot_thread_id, environment_id, thread_id, run_id, origin_run_id, asked_at)
        VALUES (${ask.botThreadId}, ${ask.environmentId}, ${ask.threadId}, ${ask.runId},
          ${ask.originRunId}, ${DateTime.formatIso(now)})
      `;
    }),
    ofMessage: Effect.fn("Nuko.linkedAsksOfMessage")(function* (
      botThreadId: ThreadId,
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) {
      yield* ensureLinkedAsksTable(sql);
      return asking(botThreadId, yield* latest(botThreadId, environmentId, threadId));
    }),
    ofWakes: Effect.fn("Nuko.linkedAsksOfWakes")(function* (
      botThreadId: ThreadId,
      wakeKeys: ReadonlyArray<string>,
    ) {
      yield* ensureLinkedAsksTable(sql);
      const ends = yield* sql<{
        readonly key: string;
        readonly environmentId: string;
        readonly threadId: string;
      }>`
        SELECT wake_key AS key, json_extract(worker_key, '$[0]') AS "environmentId",
          json_extract(worker_key, '$[1]') AS "threadId"
        FROM nuko_bot_wakes
        WHERE ${sql.in("wake_key", wakeKeys)} AND is_terminal = 1 AND worker_key IS NOT NULL
      `;
      const found = yield* Effect.forEach(ends, (end) =>
        Effect.gen(function* () {
          const exact = yield* sql<{ readonly origin: RunId }>`
            SELECT origin_run_id AS origin FROM nuko_linked_asks
            WHERE bot_thread_id = ${botThreadId} AND environment_id = ${end.environmentId}
              AND thread_id = ${end.threadId}
              AND json_array(environment_id, thread_id, bot_thread_id, 'run:' || run_id) = ${end.key}
          `;
          return exact.length > 0
            ? exact
            : yield* latest(botThreadId, end.environmentId, end.threadId);
        }),
      );
      return asking(botThreadId, found.flat());
    }),
  };
};
