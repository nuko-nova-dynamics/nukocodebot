import type { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoDirectReports } from "@t3tools/contracts/nuko";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoBotRoster } from "../botRoster.ts";
import { OPEN_WORK_BY_OWNER } from "../openWork/openWorkStore.ts";
import { checkedForOwner } from "./routineStore.ts";

const WRITE_LAG_MS = 60_000;

const beforeWriteLag = (at: string) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.parse(at) - WRITE_LAG_MS));

const newsIn = Effect.fn("Heartbeat.ownerNewsIn")(function* (
  sql: SqlClient.SqlClient,
  heartbeat: {
    readonly bot: OrchestrationV2AppThread;
    readonly roster: ReadonlyArray<OrchestrationV2AppThread>;
    readonly taskId: ScheduledTaskId;
    readonly checkedAt: string;
  },
) {
  const { bot, roster, taskId, checkedAt } = heartbeat;
  const reports = yield* sql<{ readonly at: string | null }>`
    SELECT max(settled_at) AS at FROM nuko_routine_runs
    WHERE task_id = ${taskId} AND ${checkedForOwner(sql)}
  `;
  const lastCheck = reports[0]?.at ?? null;
  const since = lastCheck === null ? "" : beforeWriteLag(lastCheck);
  const until = beforeWriteLag(checkedAt);
  const owed = yield* sql<{ readonly threadId: string }>`
    SELECT thread_id AS threadId FROM nuko_open_work
    WHERE bot_thread_id = ${bot.id} AND environment_id = ''
      AND state IN ('running', 'needsInput', 'ended')
  `;
  const owedHere = new Set<string>(owed.map((item) => item.threadId));
  const directReports = nukoDirectReports(bot, roster);
  const area = roster.filter(
    (other) => other.id === bot.id || owedHere.has(other.id) || directReports.includes(other),
  );
  const untold = sql`(
    SELECT news.value FROM nuko_routine_runs AS runs, json_each(runs.owner_news) AS news
    WHERE runs.task_id = ${taskId}
    GROUP BY news.value HAVING MIN(runs.wake_state = 'dropped') = 1
  )`;
  const waiting = yield* sql<{ readonly threadId: string; readonly key: string }>`
    SELECT thread_id AS threadId, runtime_request_id AS key
    FROM orchestration_v2_projection_runtime_requests
    WHERE status = 'pending' AND created_at <= ${until}
      AND (created_at > ${since} OR runtime_request_id IN ${untold})
      AND ${sql.in(
        "thread_id",
        area.map((other) => other.id),
      )}
      AND NOT EXISTS (
        SELECT 1 FROM nuko_bot_questions AS card
        WHERE card.status = 'open' AND json_extract(card.source_json, '$.threadId') = thread_id
          AND json_extract(card.source_json, '$.requestId') = runtime_request_id
      )
  `;
  const failed = yield* sql<{ readonly title: string; readonly key: string }>`
    SELECT title, id || ' ' || ended_at AS key FROM nuko_open_work
    WHERE bot_thread_id = ${bot.id} AND COALESCE(job_by_owner, by_owner) = ${OPEN_WORK_BY_OWNER}
      AND state = 'ended' AND outcome = 'failed'
      AND ended_at <= ${until}
      AND (ended_at > ${since} OR id || ' ' || ended_at IN ${untold})
  `;
  return {
    reasons: [
      ...area
        .filter((other) => waiting.some(({ threadId }) => threadId === other.id))
        .map(({ title }) => `"${title}" waits for {{their}} answer, and no open card shows it.`),
      ...failed.map(({ title }) => `"${title}", which {{they}} asked for, failed.`),
    ],
    keys: [...waiting, ...failed].map(({ key }) => key),
  };
});

export interface OwnerNews {
  readonly reasons: ReadonlyArray<string>;
  readonly keys: ReadonlyArray<string>;
}

export const heartbeatNeedsOwner = (
  sql: SqlClient.SqlClient,
  projections: Parameters<typeof nukoBotRoster>[0],
  heartbeat: {
    readonly botThreadId: ThreadId;
    readonly taskId: ScheduledTaskId;
    readonly checkedAt: string;
  },
): Effect.Effect<OwnerNews | null> =>
  nukoBotRoster(projections).pipe(
    Effect.flatMap((roster) => {
      const bot = roster.find((candidate) => candidate.id === heartbeat.botThreadId);
      return bot === undefined ? Effect.succeed(null) : newsIn(sql, { ...heartbeat, bot, roster });
    }),
    Effect.orElseSucceed(() => null),
  );
