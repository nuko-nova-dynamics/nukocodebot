import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  addMemoryControlRule,
  isIncognitoActiveForTurn,
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
  type MemoryControlRule,
} from "./memory/controlRules.ts";

export const turnRuns = (
  sql: SqlClient.SqlClient,
  start: ReturnType<SqlClient.SqlClient["literal"]>,
) => {
  const continued = sql`COALESCE(
    json_extract(r.payload_json, '$.restartContinuationOfRunId'),
    json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
    json_extract(r.payload_json, '$.manualContinuationOfRunId'),
    json_extract(r.payload_json, '$.backgroundContinuationOfRunId')
  )`;
  return sql`WITH RECURSIVE turn(run_id) AS (
      SELECT ${start}
      UNION
      SELECT ${continued} FROM orchestration_v2_projection_runs r
      JOIN turn ON r.run_id = turn.run_id WHERE ${continued} IS NOT NULL
    )`;
};

export const nukoAskedPrivately = Effect.fn("Nuko.askedPrivately")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  rules: ReadonlyArray<MemoryControlRule>,
  nowMs: number,
) {
  const asked = yield* sql<{
    readonly id: string;
    readonly text: string | null;
    readonly createdBy: string | null;
  }>`${turnRuns(sql, sql`${runId}`)}
    SELECT a.message_id AS id, json_extract(a.payload_json, '$.text') AS text,
      json_extract(a.payload_json, '$.createdBy') AS "createdBy"
    FROM orchestration_v2_projection_messages a
    WHERE a.role = 'user' AND a.run_id IN (SELECT run_id FROM turn)`;
  return asked.some(
    ({ id, text, createdBy }) =>
      isMessageSuppressedByControlRules(rules, id, text ?? "", undefined, nowMs) ||
      (createdBy === "user" && isIncognitoActiveForTurn(threadId, text ?? "", nowMs, rules)),
  );
});

export const nukoWithholdPrivateWake = Effect.fn("Nuko.withholdPrivateWake")(
  function* (
    sql: SqlClient.SqlClient,
    thread: {
      readonly id: ThreadId;
      readonly botConfig?: { readonly enabled: boolean } | null | undefined;
    },
    messageId: MessageId,
    sources: ReadonlyArray<{ readonly runId: RunId }>,
  ) {
    const runIds = [...new Set(sources.map((source) => source.runId))];
    if (runIds.length < 2 || thread.botConfig?.enabled !== true) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const rules = yield* loadActiveControlRulesReadOnly(sql, thread.id, { nowMs });
    for (const runId of runIds) {
      if (!(yield* nukoAskedPrivately(sql, thread.id, runId, rules, nowMs))) continue;
      yield* addMemoryControlRule(
        {
          botThreadId: thread.id,
          mode: "withhold",
          excludedMessageIds: [messageId],
          createdBy: "owner",
          reason: "Wake reports on a private turn",
          createdAtMs: nowMs,
        },
        sql,
      );
      return;
    }
  },
  Effect.ignoreCause({ log: true }),
);
