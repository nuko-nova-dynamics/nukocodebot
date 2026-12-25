import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** Missing-table errors on a fresh DB mean no rows exist; any other SQL failure fails closed. */
const isMissingTableError = (cause: Cause.Cause<SqlError.SqlError>): boolean => {
  let current: unknown = Cause.squash(cause);
  for (let depth = 0; depth < 8 && current != null; depth += 1) {
    if (typeof current === "object") {
      const record = current as { readonly message?: unknown; readonly cause?: unknown };
      if (typeof record.message === "string" && /no such table:/iu.test(record.message)) {
        return true;
      }
      current = record.cause;
    } else {
      return /no such table:/iu.test(String(current));
    }
  }
  return /no such table:/iu.test(Cause.pretty(cause));
};

const failClosedHasRow = (
  query: Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
): Effect.Effect<boolean> =>
  query.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.length > 0),
    Effect.catchCause((cause) => Effect.succeed(!isMissingTableError(cause))),
  );

/** True when a thread has a scheduled or starting Bot reminder (`nuko_thread_reminders`). */
export const hasPendingThreadReminder = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<boolean> =>
  failClosedHasRow(
    sql`
      SELECT 1 FROM nuko_thread_reminders
      WHERE target_thread_id = ${threadId}
        AND state IN ('scheduled', 'starting')
      LIMIT 1
    `,
  );

/** True when a worker thread has a held end awaiting background work (`nuko_worker_held_ends`). */
export const hasHeldWorkerEnd = (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<boolean> =>
  failClosedHasRow(
    sql`
      SELECT 1 FROM nuko_worker_held_ends
      WHERE thread_id = ${threadId} AND held = 1
      LIMIT 1
    `,
  );

/** True when a Bot has a pending check-back waiting for this thread to finish its run. */
export const hasActiveBotWait = (
  sql: SqlClient.SqlClient,
  botThreadId: string,
  threadId: string,
): Effect.Effect<boolean> =>
  Effect.all([
    failClosedHasRow(
      sql`
        SELECT 1 FROM nuko_check_backs
        WHERE bot_thread_id = ${botThreadId}
          AND state IN ('scheduled', 'starting')
          AND json_extract(until_json, '$.type') = 'thread_idle'
          AND json_extract(until_json, '$.threadId') = ${threadId}
        LIMIT 1
      `,
    ),
    failClosedHasRow(
      sql`
        SELECT 1 FROM nuko_thread_reminders
        WHERE bot_thread_id = ${botThreadId}
          AND state IN ('scheduled', 'starting')
          AND json_extract(until_json, '$.type') = 'thread_idle'
          AND json_extract(until_json, '$.threadId') = ${threadId}
        LIMIT 1
      `,
    ),
  ]).pipe(Effect.map(([checkBackWait, reminderWait]) => checkBackWait || reminderWait));

/** An ordinary launcher's child can still wake it after this turn ends. */
export const hasLaunchClaim = (
  sql: SqlClient.SqlClient,
  threadId: string,
  ownerRuns?: readonly string[],
  orUnlinked = false,
) =>
  failClosedHasRow(
    sql`SELECT 1 FROM nuko_open_work WHERE bot_thread_id = ${threadId} AND ${sql.in("state", orUnlinked ? ["claimed", "unlinked"] : ["claimed"])} AND id LIKE 'launch:%'
    AND ${ownerRuns === undefined ? sql`1` : sql`(launch_owner_run IS NULL OR ${sql.in("launch_owner_run", ownerRuns)})`} LIMIT 1`,
  );

/** Only server code can tag a command. RPC decoding cannot construct a Symbol. */
export const finishedLaunch = Symbol("finished worker launch");

type GuardLoad<T> =
  | { readonly failClosed: true }
  | { readonly failClosed: false; readonly data: T };

const loadGuardRows = <Row>(
  query: Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError>,
): Effect.Effect<GuardLoad<ReadonlyArray<Row>>> =>
  query.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((data): GuardLoad<ReadonlyArray<Row>> => ({ failClosed: false, data })),
    Effect.catchCause((cause) =>
      Effect.succeed<GuardLoad<ReadonlyArray<Row>>>(
        isMissingTableError(cause) ? { failClosed: false, data: [] } : { failClosed: true },
      ),
    ),
  );

const botWaitPairKey = (botThreadId: string, threadId: string): string =>
  `${botThreadId}\0${threadId}`;

const hasOpenBotQuestionRow = (
  sql: SqlClient.SqlClient,
  botThreadId: string,
  threadId: string,
): Effect.Effect<boolean> =>
  failClosedHasRow(
    sql`
      SELECT 1 FROM nuko_bot_questions
      WHERE bot_thread_id = ${botThreadId}
        AND status = 'open'
        AND source_json LIKE ${`%${threadId}%`}
      LIMIT 1
    `,
  );

export const hasFreshSettleBlocker = Effect.fn("BotAutoSettle.hasFreshSettleBlocker")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: string,
  threadId: string,
  options: { readonly includeLaunchClaims: boolean },
): Effect.fn.Return<boolean> {
  const checks = [
    hasHeldWorkerEnd(sql, threadId),
    hasActiveBotWait(sql, botThreadId, threadId),
    hasPendingThreadReminder(sql, threadId),
    hasOpenBotQuestionRow(sql, botThreadId, threadId),
    ...(options.includeLaunchClaims ? [hasLaunchClaim(sql, threadId, undefined, true)] : []),
  ];
  const results = yield* Effect.all(checks);
  return results.some(Boolean);
});

export interface SweepAuxLocks {
  readonly hasHeldEnd: (threadId: string) => boolean;
  readonly hasActiveBotWait: (botThreadId: string, threadId: string) => boolean;
  readonly hasPendingReminder: (threadId: string) => boolean;
  readonly hasOpenBotQuestion: (botThreadId: string, threadId: string) => boolean;
  readonly hasLaunchClaim: (threadId: string) => boolean;
  readonly markLaunchClaimOwner: (ownerThreadId: string) => void;
}

export const loadSweepAuxLocks = Effect.fn("BotAutoSettle.loadSweepAuxLocks")(function* (
  sql: SqlClient.SqlClient,
): Effect.fn.Return<SweepAuxLocks> {
  const [heldEndRows, reminderRows, checkBackRows, openQuestionRows, launchClaimRows] =
    yield* Effect.all([
      loadGuardRows(
        sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM nuko_worker_held_ends WHERE held = 1
        `,
      ),
      loadGuardRows(
        sql<{
          readonly bot_thread_id: string;
          readonly target_thread_id: string;
          readonly until_type: string | null;
          readonly wait_thread_id: string | null;
        }>`
          SELECT
            bot_thread_id,
            target_thread_id,
            json_extract(until_json, '$.type') AS until_type,
            json_extract(until_json, '$.threadId') AS wait_thread_id
          FROM nuko_thread_reminders
          WHERE state IN ('scheduled', 'starting')
        `,
      ),
      loadGuardRows(
        sql<{ readonly bot_thread_id: string; readonly wait_thread_id: string | null }>`
          SELECT
            bot_thread_id,
            json_extract(until_json, '$.threadId') AS wait_thread_id
          FROM nuko_check_backs
          WHERE state IN ('scheduled', 'starting')
            AND json_extract(until_json, '$.type') = 'thread_idle'
        `,
      ),
      loadGuardRows(
        sql<{ readonly bot_thread_id: string; readonly source_json: string | null }>`
          SELECT bot_thread_id, source_json
          FROM nuko_bot_questions
          WHERE status = 'open' AND source_json IS NOT NULL
        `,
      ),
      loadGuardRows(
        sql<{ readonly bot_thread_id: string }>`
          SELECT DISTINCT bot_thread_id
          FROM nuko_open_work
          WHERE state IN ('claimed', 'unlinked') AND id LIKE 'launch:%'
        `,
      ),
    ]);

  const heldEndIds = heldEndRows.failClosed
    ? null
    : new Set(heldEndRows.data.map((row) => row.thread_id));

  const pendingReminderTargets = reminderRows.failClosed ? null : new Set<string>();
  const reminderBotWaits = reminderRows.failClosed ? null : new Set<string>();
  if (!reminderRows.failClosed) {
    for (const row of reminderRows.data) {
      pendingReminderTargets!.add(row.target_thread_id);
      if (row.until_type === "thread_idle" && row.wait_thread_id !== null) {
        reminderBotWaits!.add(botWaitPairKey(row.bot_thread_id, row.wait_thread_id));
      }
    }
  }

  const checkBackBotWaits = checkBackRows.failClosed ? null : new Set<string>();
  if (!checkBackRows.failClosed) {
    for (const row of checkBackRows.data) {
      if (row.wait_thread_id !== null) {
        checkBackBotWaits!.add(botWaitPairKey(row.bot_thread_id, row.wait_thread_id));
      }
    }
  }

  const openQuestionsByBot = openQuestionRows.failClosed ? null : new Map<string, Array<string>>();
  if (!openQuestionRows.failClosed) {
    for (const row of openQuestionRows.data) {
      if (row.source_json === null) continue;
      const list = openQuestionsByBot!.get(row.bot_thread_id) ?? [];
      list.push(row.source_json.toLowerCase());
      openQuestionsByBot!.set(row.bot_thread_id, list);
    }
  }

  const launchClaimOwners = launchClaimRows.failClosed
    ? null
    : new Set(launchClaimRows.data.map((row) => row.bot_thread_id));

  return {
    hasHeldEnd: (threadId) => heldEndIds === null || heldEndIds.has(threadId),
    hasPendingReminder: (threadId) =>
      pendingReminderTargets === null || pendingReminderTargets.has(threadId),
    hasActiveBotWait: (botThreadId, threadId) => {
      if (checkBackBotWaits === null || reminderBotWaits === null) return true;
      const key = botWaitPairKey(botThreadId, threadId);
      return checkBackBotWaits.has(key) || reminderBotWaits.has(key);
    },
    hasOpenBotQuestion: (botThreadId, threadId) => {
      if (openQuestionsByBot === null) return true;
      const sources = openQuestionsByBot.get(botThreadId);
      if (sources === undefined) return false;
      const needle = threadId.toLowerCase();
      return sources.some((source) => source.includes(needle));
    },
    hasLaunchClaim: (threadId) => launchClaimOwners === null || launchClaimOwners.has(threadId),
    markLaunchClaimOwner: (ownerThreadId) => {
      launchClaimOwners?.add(ownerThreadId);
    },
  };
});
