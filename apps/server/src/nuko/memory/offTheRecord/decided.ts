import type * as SqlClient from "effect/sql/SqlClient";

import { botDecidesOffTheRecord } from "./switch.ts";
import { wasLeftUndecided } from "./undecided.ts";
import { wasNotRead } from "./unread.ts";

type Fragment = ReturnType<SqlClient.SqlClient["literal"]>;

const THE_BOT_DECIDES_SINCE = "2026-12-26T00:00:00.000Z";

const RUNS = "orchestration_v2_projection_runs";

export const continuesRunOf = (payload: string) => `COALESCE(
  json_extract(${payload}, '$.restartContinuationOfRunId'),
  json_extract(${payload}, '$.usageLimitContinuationOfRunId'),
  json_extract(${payload}, '$.manualContinuationOfRunId')
)`;

export const ENDED_EARLY = "('interrupted', 'failed', 'cancelled')";

export const aTurnCompleted = (message: string) => `EXISTS (
  SELECT 1 FROM ${RUNS} own
  WHERE own.run_id = ${message}.run_id AND (
    own.status = 'completed'
    OR (own.status IN ${ENDED_EARLY} AND EXISTS (
      SELECT 1 FROM ${RUNS} later
      WHERE later.thread_id = own.thread_id AND later.ordinal > own.ordinal
        AND +later.status = 'completed'
    ))
  )
)`;

const ownerMessageIsDecidedSql = (message: string) =>
  botDecidesOffTheRecord()
    ? `((${message}.created_at < '${THE_BOT_DECIDES_SINCE}' OR ${message}.run_id IS NULL
        OR ${aTurnCompleted(message)})
        AND NOT ${wasLeftUndecided(message)} AND NOT ${wasNotRead(message)})`
    : "1 = 1";

export const ownerMessageIsDecided = (sql: SqlClient.SqlClient, message: string): Fragment =>
  sql.literal(ownerMessageIsDecidedSql(message));

export const messageIsDecided = (sql: SqlClient.SqlClient, message: string): Fragment =>
  sql.literal(`(${message}.role <> 'user'
    OR json_extract(${message}.payload_json, '$.createdBy') IS NOT 'user'
    OR ${ownerMessageIsDecidedSql(message)})`);
