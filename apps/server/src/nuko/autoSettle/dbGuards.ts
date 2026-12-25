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
  failClosedHasRow(
    sql`
      SELECT 1 FROM nuko_check_backs
      WHERE bot_thread_id = ${botThreadId}
        AND state IN ('scheduled', 'starting')
        AND json_extract(until_json, '$.type') = 'thread_idle'
        AND json_extract(until_json, '$.threadId') = ${threadId}
      UNION ALL
      SELECT 1 FROM nuko_thread_reminders
      WHERE bot_thread_id = ${botThreadId}
        AND state IN ('scheduled', 'starting')
        AND json_extract(until_json, '$.type') = 'thread_idle'
        AND json_extract(until_json, '$.threadId') = ${threadId}
      LIMIT 1
    `,
  );

/** True when a Bot has an open question card sourced from this thread (`nuko_bot_questions`). */
export const hasOpenBotQuestion = (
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
