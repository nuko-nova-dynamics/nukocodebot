import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { trustedContinuationSourceRunId } from "../botTurnNote.ts";
import { workersBehindMessages } from "../constitution/carriedOrder.ts";
import { OPEN_WORK_BY_OWNER, OPEN_WORK_NOT_OWNER } from "../openWork/openWorkStore.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";

interface TurnRecords<E> {
  readonly getThreadRecords: (
    threadId: ThreadId,
    kinds: readonly ["runs", "messages"],
    of: {
      readonly runIds: ReadonlyArray<RunId>;
      readonly messageRunIds: ReadonlyArray<RunId>;
      readonly messageRoles: readonly ["user"];
    },
  ) => Effect.Effect<
    {
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    },
    E
  >;
}

export const ensureCardOrders = Effect.fn("NukoCardOrders.ensure")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_card_orders (
      bot_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      order_id TEXT,
      ordered_at TEXT,
      next_order_id TEXT,
      own_work INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bot_thread_id, environment_id, thread_id)
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO nuko_card_orders (bot_thread_id, environment_id, thread_id, order_id)
    SELECT bot_thread_id, environment_id, thread_id, COALESCE(
      ordered_run_id,
      CASE WHEN json_valid(merge_grant_json) THEN json_extract(merge_grant_json, '$.originRunId') END,
      id
    )
    FROM nuko_open_work
    WHERE COALESCE(job_by_owner, by_owner, ${OPEN_WORK_NOT_OWNER}) = ${OPEN_WORK_BY_OWNER}
      AND task_body IS NULL
  `;
});

const turnStart = Effect.fnUntraced(function* <E>(
  records: TurnRecords<E>,
  botThreadId: ThreadId,
  latest: RunId,
) {
  let runId = latest;
  let ownerJoined = false;
  while (true) {
    const { runs, messages } = yield* records.getThreadRecords(botThreadId, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    });
    const [run] = runs;
    const starter = messages.find(({ id }) => id === run?.userMessageId);
    ownerJoined ||= messages.some(nukoIsOwnerMessage);
    const continued = run && trustedContinuationSourceRunId(run, starter);
    if (continued === undefined) return { runId, starter, ownerJoined };
    runId = continued;
  }
});

const workersBehind = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  starter: OrchestrationV2ConversationMessage,
) {
  const tasks = starter.delegatedCompletion?.taskIds ?? [];
  if (tasks.length === 0) return yield* workersBehindMessages(sql, botThreadId, [starter]);
  const children = yield* sql<{ readonly id: string | null }>`
    SELECT COALESCE(child_thread_id, json_extract(payload_json, '$.remoteChild.threadId')) AS id
    FROM orchestration_v2_projection_subagents
    WHERE thread_id = ${botThreadId} AND ${sql.in("subagent_id", tasks)}
  `;
  return children.flatMap(({ id }) => id ?? []);
});

const orderBehind = Effect.fn("NukoCardOrders.orderBehind")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  starter: OrchestrationV2ConversationMessage,
) {
  const workers = yield* workersBehind(sql, botThreadId, starter);
  if (workers.length === 0) return null;
  const [found] = yield* sql<{ readonly order_id: string }>`
    SELECT COALESCE(next_order_id, order_id) AS order_id FROM nuko_card_orders
    WHERE bot_thread_id = ${botThreadId} AND ${sql.in("thread_id", workers)}
      AND order_id IS NOT NULL
    ORDER BY ordered_at DESC LIMIT 1
  `;
  return found?.order_id ?? null;
});

export const orderOfTurn = Effect.fn("NukoCardOrders.orderOfTurn")(function* <E>(
  sql: SqlClient.SqlClient,
  records: TurnRecords<E>,
  botThreadId: ThreadId,
  latest: RunId,
) {
  const { runId, starter, ownerJoined } = yield* turnStart(records, botThreadId, latest);
  if (starter?.scheduledTaskId !== undefined) return null;
  const order =
    starter === undefined || nukoIsOwnerMessage(starter)
      ? null
      : yield* orderBehind(sql, botThreadId, starter);
  if (order !== null) return { order, byOwner: false };
  return ownerJoined ? { order: runId as string, byOwner: true } : null;
});

export const ownerOrderInTurn = Effect.fn("NukoCardOrders.ownerOrderInTurn")(function* <E>(
  records: TurnRecords<E>,
  botThreadId: ThreadId,
  latest: RunId,
) {
  const { runId, starter, ownerJoined } = yield* turnStart(records, botThreadId, latest);
  return ownerJoined && starter?.scheduledTaskId === undefined ? (runId as string) : null;
});

export const fileUnderOrder = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  threadId: string,
  order: string,
) =>
  sql`
    UPDATE nuko_card_orders SET order_id = ${order}, next_order_id = NULL, own_work = 0
    WHERE bot_thread_id = ${botThreadId} AND thread_id = ${threadId} AND ordered_at IS NOT NULL
    RETURNING thread_id
  `.pipe(Effect.map((moved) => moved.length > 0));

interface Worker {
  readonly botThreadId: ThreadId;
  readonly environmentId: string;
  readonly threadId: ThreadId;
}

export const recordCardOrder = Effect.fn("NukoCardOrders.record")(function* (
  sql: SqlClient.SqlClient,
  worker: Worker,
  from: { readonly order: string; readonly byOwner: boolean } | null,
  startsJob: boolean,
  at: string,
) {
  const { botThreadId, environmentId, threadId } = worker;
  if (startsJob)
    return yield* sql`
      INSERT INTO nuko_card_orders (bot_thread_id, environment_id, thread_id, order_id, ordered_at)
      VALUES (${botThreadId}, ${environmentId}, ${threadId}, ${from?.order ?? null}, ${at})
      ON CONFLICT (bot_thread_id, environment_id, thread_id) DO UPDATE SET
        order_id = CASE WHEN own_work = 1 AND ordered_at IS NULL THEN NULL ELSE excluded.order_id END,
        own_work = CASE WHEN ordered_at IS NULL THEN own_work ELSE 0 END,
        next_order_id = NULL,
        ordered_at = excluded.ordered_at
    `;
  if (from?.byOwner !== true) return;
  yield* sql`
    UPDATE nuko_card_orders SET
      next_order_id = CASE WHEN order_id IS NULL THEN NULL ELSE ${from.order} END,
      ordered_at = CASE WHEN order_id IS NULL THEN ${at} ELSE ordered_at END,
      order_id = COALESCE(order_id, ${from.order})
    WHERE bot_thread_id = ${botThreadId} AND environment_id = ${environmentId}
      AND thread_id = ${threadId} AND own_work = 0 AND order_id IS NOT ${from.order}
  `;
});

export const recordLaunch = Effect.fn("NukoCardOrders.recordLaunch")(function* (
  sql: SqlClient.SqlClient,
  { botThreadId, environmentId, threadId }: Worker,
  order: string,
  at: string,
) {
  yield* sql`
    INSERT OR IGNORE INTO nuko_card_orders (
      bot_thread_id, environment_id, thread_id, order_id, ordered_at
    ) VALUES (${botThreadId}, ${environmentId}, ${threadId}, ${order}, ${at})
  `;
  const [kept] = yield* sql<{ readonly order_id: string | null }>`
    SELECT order_id FROM nuko_card_orders WHERE bot_thread_id = ${botThreadId}
      AND environment_id = ${environmentId} AND thread_id = ${threadId}
  `;
  return kept?.order_id ?? null;
});

export const markOwnWork = Effect.fn("NukoCardOrders.markOwnWork")(
  function* (
    sql: SqlClient.SqlClient,
    input: { readonly ownWork?: boolean | undefined },
    { botThreadId, environmentId, threadId }: Worker,
  ) {
    if (input.ownWork !== true) return;
    yield* ensureCardOrders(sql);
    yield* sql`
      INSERT INTO nuko_card_orders (bot_thread_id, environment_id, thread_id, own_work)
      VALUES (${botThreadId}, ${environmentId}, ${threadId}, 1)
      ON CONFLICT (bot_thread_id, environment_id, thread_id) DO UPDATE SET
        own_work = 1, order_id = NULL, next_order_id = NULL
    `;
  },
  Effect.ignoreCause({ log: true }),
);
