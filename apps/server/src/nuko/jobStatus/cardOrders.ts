import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoCardOfMessage } from "../botChat/answerMessage.ts";
import { trustedContinuationSourceRunId } from "../botTurnNote.ts";
import { workersBehindMessages } from "../constitution/carriedOrder.ts";
import type { OpenWorkRow } from "../openWork/openWorkStore.ts";
import { OPEN_WORK_THRESHOLDS } from "../openWork/thresholds.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";
import {
  ensureOrderNames,
  nameOrder,
  namedOrder,
  orderNamed,
  usableOrderName,
} from "./orderName.ts";

export interface CardRow extends OpenWorkRow {
  readonly order_id: string;
  readonly filed_at: string;
  readonly waits_on_checks: number;
  readonly merged_json: string | null;
  readonly last_turn_ended_at: string | null;
}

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

export interface Worker {
  readonly botThreadId: ThreadId;
  readonly environmentId: string;
  readonly threadId: ThreadId;
}

const ensureAskings = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_order_askings (
    bot_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    PRIMARY KEY (bot_thread_id, environment_id, thread_id, run_id)
  )
`;

export const ensureOrderWorkers = (sql: SqlClient.SqlClient) =>
  Effect.andThen(
    ensureAskings(sql),
    sql`
  CREATE TABLE IF NOT EXISTS nuko_order_workers (
    bot_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    order_id TEXT,
    given_run TEXT,
    own_work INTEGER NOT NULL DEFAULT 0,
    filed_at TEXT NOT NULL,
    waits_on_checks INTEGER NOT NULL DEFAULT 0,
    merged_json TEXT,
    last_turn_ended_at TEXT,
    PRIMARY KEY (bot_thread_id, environment_id, thread_id)
  )
`,
  );

export const askingsOf = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  threadIds: ReadonlyArray<string>,
) =>
  threadIds.length === 0
    ? Effect.succeed([])
    : sql<{
        readonly environment_id: string;
        readonly thread_id: string;
        readonly run_id: string;
      }>`
        SELECT environment_id, thread_id, run_id FROM nuko_order_askings
        WHERE bot_thread_id = ${botThreadId} AND ${sql.in("thread_id", threadIds)}
      `;

const addAskings = (
  sql: SqlClient.SqlClient,
  { botThreadId, environmentId, threadId }: Worker,
  runs: ReadonlyArray<string>,
) =>
  Effect.forEach(
    runs,
    (run) => sql`
      INSERT OR IGNORE INTO nuko_order_askings (bot_thread_id, environment_id, thread_id, run_id)
      VALUES (${botThreadId}, ${environmentId}, ${threadId}, ${run})
    `,
    { discard: true },
  );

const OPEN = ["running", "needsInput", "ended"];
const PART = "#";

export const runOfOrder = (order: string): RunId => RunId.make(order.split(PART)[0]!);

const turnStart = Effect.fnUntraced(function* <E>(
  records: TurnRecords<E>,
  botThreadId: ThreadId,
  latest: RunId,
) {
  let runId = latest;
  const said: Array<OrchestrationV2ConversationMessage> = [];
  const parts: Array<string> = [];
  while (true) {
    parts.push(runId);
    const { runs, messages } = yield* records.getThreadRecords(botThreadId, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    });
    const [run] = runs;
    const starter = messages.find(({ id }) => id === run?.userMessageId);
    said.push(...messages);
    const continued = run && trustedContinuationSourceRunId(run, starter);
    if (continued === undefined)
      return { runId, starter, messages: said, parts, ownerJoined: said.some(nukoIsOwnerMessage) };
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

const orderBehind = Effect.fn("NukoOrders.orderBehind")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  starter: OrchestrationV2ConversationMessage,
) {
  const workers = yield* workersBehind(sql, botThreadId, starter);
  if (workers.length === 0) return { behind: null, asked: [] };
  const orders = yield* sql<{ readonly order_id: string }>`
    SELECT DISTINCT order_id FROM nuko_order_workers
    WHERE bot_thread_id = ${botThreadId} AND ${sql.in("thread_id", workers)}
      AND order_id IS NOT NULL
  `;
  const askings = yield* askingsOf(sql, botThreadId, workers);
  return {
    behind: orders.length === 1 ? orders[0]!.order_id : null,
    asked: [...new Set(askings.map(({ run_id }) => run_id))],
  };
});

export const orderOfTurn = Effect.fn("NukoOrders.orderOfTurn")(function* <E>(
  sql: SqlClient.SqlClient,
  records: TurnRecords<E>,
  botThreadId: ThreadId,
  latest: RunId,
) {
  const { runId, starter, parts, ownerJoined } = yield* turnStart(records, botThreadId, latest);
  if (starter === undefined || starter.scheduledTaskId !== undefined)
    return { behind: null, given: null, asked: [] };
  const { behind, asked } = nukoIsOwnerMessage(starter)
    ? { behind: null, asked: [] }
    : yield* orderBehind(sql, botThreadId, starter);
  const given = ownerJoined ? (runId as string) : null;
  return { behind, given, asked: ownerJoined ? [...asked, ...parts] : asked };
});

export const newOrder = Effect.fn("NukoOrders.newOrder")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  run: string,
  name: string,
) {
  const isTaken = (yield* namedOrder(sql, botThreadId, run)) !== undefined;
  const order = isTaken ? `${run}${PART}${name}` : run;
  yield* nameOrder(sql, botThreadId, order, name);
  return order;
});

const isOnCard = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  order: string,
) {
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const shownSince = DateTime.formatIso(
    DateTime.makeUnsafe(now - OPEN_WORK_THRESHOLDS.jobStatusLeavesAfterMs),
  );
  const rows = yield* sql`
    SELECT 1 FROM nuko_open_work AS work
    JOIN nuko_order_workers AS filed USING (bot_thread_id, environment_id, thread_id)
    WHERE bot_thread_id = ${botThreadId} AND order_id = ${order} AND task_body IS NULL
      AND (${sql.in("state", OPEN)} OR changed_at > ${shownSince})
    LIMIT 1
  `;
  return rows.length > 0;
});

export const orderMeant = Effect.fn("NukoOrders.orderMeant")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  name: string,
  { behind, given }: { readonly behind: string | null; readonly given: string | null },
) {
  const nameBehind = behind === null ? undefined : yield* namedOrder(sql, botThreadId, behind);
  if (behind !== null && nameBehind?.toLowerCase() === name.toLowerCase()) return behind;
  const known = yield* orderNamed(sql, botThreadId, name);
  if (known === undefined || given === null || runOfOrder(known) === given) return known;
  return (yield* isOnCard(sql, botThreadId, known)) ? known : undefined;
});

export const orderForLaunch = Effect.fn("NukoOrders.orderForLaunch")(function* <E>(
  sql: SqlClient.SqlClient,
  records: TurnRecords<E>,
  botThreadId: ThreadId,
  latest: RunId,
  name: string | undefined,
) {
  const turn = yield* orderOfTurn(sql, records, botThreadId, latest);
  const { behind, given, asked } = turn;
  const known = name === undefined ? undefined : yield* orderMeant(sql, botThreadId, name, turn);
  if (known !== undefined) return { order: known, given, asked };
  if (given === null) return { order: name === undefined ? behind : null, given, asked };
  return {
    order: name === undefined ? null : yield* newOrder(sql, botThreadId, given, name),
    given,
    asked,
  };
});

export const fileWorker = Effect.fn("NukoOrders.fileWorker")(function* (
  sql: SqlClient.SqlClient,
  { botThreadId, environmentId, threadId }: Worker,
  {
    order,
    given = null,
    asked = given === null ? [] : [given],
    ownWork = false,
  }: {
    readonly order: string | null;
    readonly given?: string | null;
    readonly asked?: ReadonlyArray<string>;
    readonly ownWork?: boolean;
  },
) {
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO nuko_order_workers
      (bot_thread_id, environment_id, thread_id, order_id, given_run, own_work, filed_at)
    VALUES (
      ${botThreadId}, ${environmentId}, ${threadId}, ${order}, ${given}, ${ownWork ? 1 : 0}, ${at}
    )
    ON CONFLICT (bot_thread_id, environment_id, thread_id) DO UPDATE SET
      order_id = excluded.order_id, own_work = excluded.own_work, filed_at = excluded.filed_at,
      given_run = COALESCE(given_run, excluded.given_run)
  `;
  yield* addAskings(sql, { botThreadId, environmentId, threadId }, asked);
});

export const filedWorker = (
  sql: SqlClient.SqlClient,
  { botThreadId, environmentId, threadId }: Worker,
) =>
  sql<{ readonly order_id: string | null; readonly own_work: number }>`
    SELECT order_id, own_work FROM nuko_order_workers WHERE bot_thread_id = ${botThreadId}
      AND environment_id = ${environmentId} AND thread_id = ${threadId}
  `.pipe(Effect.map(([row]) => row));

export const fileLaunched = Effect.fn("NukoOrders.fileLaunched")(
  function* (
    sql: SqlClient.SqlClient,
    input: { readonly ownWork?: boolean | undefined; readonly orderName?: string | undefined },
    worker: Worker,
  ) {
    yield* ensureOrderWorkers(sql);
    yield* ensureOrderNames(sql);
    if (input.ownWork === true)
      return yield* fileWorker(sql, worker, { order: null, ownWork: true });
    const name = usableOrderName(input.orderName);
    if (name === undefined) return;
    const order = yield* orderNamed(sql, worker.botThreadId, name);
    if (order !== undefined) yield* fileWorker(sql, worker, { order });
  },
  Effect.ignoreCause({ log: true }),
);

const runAt = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  at: string,
) {
  const runs = yield* sql<{ readonly run_id: RunId; readonly ended: string | null }>`
    SELECT run_id, completed_at AS ended FROM orchestration_v2_projection_runs
    WHERE thread_id = ${botThreadId} AND requested_at <= ${at}
      AND json_extract(payload_json, '$.startedAt') <= ${at}
    ORDER BY ordinal DESC LIMIT 1
  `;
  const [run] = runs;
  return run === undefined || (run.ended !== null && run.ended < at) ? undefined : run.run_id;
});

const typedByOwner = Effect.fnUntraced(function* <E>(
  records: TurnRecords<E>,
  botThreadId: ThreadId,
  runId: RunId,
) {
  const { starter } = yield* turnStart(records, botThreadId, runId);
  return (
    starter !== undefined && nukoIsOwnerMessage(starter) && nukoCardOfMessage(starter.id) === null
  );
});

export const fileOlderWorkers = Effect.fn("NukoOrders.fileOlderWorkers")(function* <E>(
  sql: SqlClient.SqlClient,
  records: TurnRecords<E>,
  botThreadId: ThreadId,
) {
  const rows = yield* sql<OpenWorkRow>`
    SELECT work.* FROM nuko_open_work AS work
    LEFT JOIN nuko_order_workers AS filed USING (bot_thread_id, environment_id, thread_id)
    WHERE work.bot_thread_id = ${botThreadId} AND filed.thread_id IS NULL
      AND ${sql.in("state", OPEN)} AND task_body IS NULL
  `;
  for (const row of rows) {
    const launched = yield* runAt(sql, botThreadId, row.started_at);
    const { given } =
      launched === undefined
        ? { given: null }
        : yield* orderOfTurn(sql, records, botThreadId, launched);
    const worker = {
      botThreadId,
      environmentId: row.environment_id,
      threadId: ThreadId.make(row.thread_id),
    };
    yield* fileWorker(sql, worker, { order: null, given });
  }
});

const SETTLED = ["reported", "closed"];

export const mayBeANewOrder = Effect.fn("NukoOrders.mayBeANewOrder")(function* <E>(
  sql: SqlClient.SqlClient,
  records: TurnRecords<E>,
  { botThreadId, environmentId, threadId }: Worker,
  runId: RunId,
) {
  const settled = yield* sql`
    SELECT 1 FROM nuko_open_work WHERE bot_thread_id = ${botThreadId}
      AND environment_id = ${environmentId} AND thread_id = ${threadId}
      AND ${sql.in("state", SETTLED)}
  `;
  return settled.length > 0 && (yield* typedByOwner(records, botThreadId, runId));
});

export const recordWork = Effect.fn("NukoOrders.recordWork")(function* <E>(
  sql: SqlClient.SqlClient,
  records: TurnRecords<E>,
  worker: Worker,
  runId: RunId | undefined,
  launched: boolean,
) {
  if ((yield* filedWorker(sql, worker)) !== undefined) {
    if (runId === undefined) return;
    const { asked } = yield* orderOfTurn(sql, records, worker.botThreadId, runId);
    return yield* addAskings(sql, worker, asked);
  }
  if (!launched) return yield* fileOlderWorkers(sql, records, worker.botThreadId);
  if (runId === undefined) return yield* fileWorker(sql, worker, { order: null });
  yield* fileWorker(
    sql,
    worker,
    yield* orderForLaunch(sql, records, worker.botThreadId, runId, undefined),
  );
});

const Merged = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ url: Schema.String, linkedAt: Schema.String })),
);
const encodeMerged = Schema.encodeEffect(Merged);
export const decodeMerged = Schema.decodeUnknownEffect(Merged);

export const recordLinkedParts = Effect.fn("NukoOrders.recordLinkedParts")(function* (
  sql: SqlClient.SqlClient,
  { botThreadId, environmentId, threadId }: Worker,
  read: {
    readonly waits: boolean;
    readonly merged: typeof Merged.Type | undefined;
    readonly lastTurnEndedAt: string | undefined;
  },
) {
  const json = read.merged === undefined ? null : yield* encodeMerged(read.merged);
  const waits = read.waits ? 1 : 0;
  const endedAt = read.lastTurnEndedAt ?? null;
  const changed = yield* sql`
    UPDATE nuko_order_workers
    SET waits_on_checks = ${waits}, merged_json = COALESCE(${json}, merged_json),
      last_turn_ended_at = COALESCE(${endedAt}, last_turn_ended_at)
    WHERE bot_thread_id = ${botThreadId} AND environment_id = ${environmentId}
      AND thread_id = ${threadId}
      AND (waits_on_checks <> ${waits} OR merged_json IS NOT COALESCE(${json}, merged_json)
        OR last_turn_ended_at IS NOT COALESCE(${endedAt}, last_turn_ended_at))
    RETURNING thread_id
  `;
  return changed.length > 0;
});

export const openOrders = (sql: SqlClient.SqlClient, botThreadId: ThreadId) =>
  sql<{ readonly order_id: string }>`
    SELECT DISTINCT filed.order_id FROM nuko_open_work AS work
    JOIN nuko_order_workers AS filed USING (bot_thread_id, environment_id, thread_id)
    JOIN nuko_order_names AS names USING (bot_thread_id, order_id)
    WHERE bot_thread_id = ${botThreadId}
      AND ${sql.in("state", OPEN)} AND task_body IS NULL
  `.pipe(Effect.map((rows) => rows.map((row) => row.order_id)));

export const rowsOfOrders = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  orders: ReadonlyArray<string>,
) =>
  orders.length === 0
    ? Effect.succeed([])
    : sql<CardRow>`
        SELECT work.*, filed.order_id, filed.filed_at, filed.waits_on_checks, filed.merged_json,
          filed.last_turn_ended_at
        FROM nuko_open_work AS work
        JOIN nuko_order_workers AS filed USING (bot_thread_id, environment_id, thread_id)
        WHERE bot_thread_id = ${botThreadId} AND ${sql.in("order_id", orders)}
          AND task_body IS NULL
        ORDER BY started_at
      `;
