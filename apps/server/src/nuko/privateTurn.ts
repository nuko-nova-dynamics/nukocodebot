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

const resumedBy = (sql: SqlClient.SqlClient) => sql`COALESCE(
  json_extract(r.payload_json, '$.restartContinuationOfRunId'),
  json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
  json_extract(r.payload_json, '$.manualContinuationOfRunId')
)`;

const goesOnWithItsTurn = (sql: SqlClient.SqlClient) => sql`(
  ${resumedBy(sql)} IS NOT NULL
  AND json_extract(r.payload_json, '$.restartBackgroundWorkOnly') IS NOT 1
)`;

export const turnRuns = (
  sql: SqlClient.SqlClient,
  start: ReturnType<SqlClient.SqlClient["literal"]>,
  goesOn = sql`1 = 1`,
) => {
  const continued = sql`COALESCE(
    ${resumedBy(sql)}, json_extract(r.payload_json, '$.backgroundContinuationOfRunId')
  )`;
  const delegatedBy = sql`json_extract(report.payload_json, '$.delegatedCompletion.parentRunId')`;
  return sql`WITH RECURSIVE turn(run_id, is_this_turn) AS (
      SELECT ${start}, 1
      UNION
      SELECT ${continued}, turn.is_this_turn AND ${goesOnWithItsTurn(sql)}
      FROM orchestration_v2_projection_runs r
      JOIN turn ON r.run_id = turn.run_id WHERE ${continued} IS NOT NULL
      UNION
      SELECT ${delegatedBy}, 0 FROM orchestration_v2_projection_messages report
      JOIN turn ON report.run_id = turn.run_id
      WHERE report.role = 'user' AND ${delegatedBy} IS NOT NULL AND ${goesOn}
    )`;
};

interface Asked {
  readonly id: string;
  readonly inThisTurn: number;
  readonly text: string | null;
  readonly createdBy: string | null;
  readonly sentAt: string;
}

const upToTheOwnersLastTurn = (sql: SqlClient.SqlClient) => sql`(
  turn.is_this_turn = 1 OR NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages own
    WHERE own.role = 'user' AND json_extract(own.payload_json, '$.createdBy') = 'user'
      AND own.run_id IN (
        WITH RECURSIVE whole_turn(run_id) AS (
          SELECT turn.run_id
          UNION
          SELECT ${resumedBy(sql)} FROM orchestration_v2_projection_runs r
          JOIN whole_turn ON r.run_id = whole_turn.run_id WHERE ${goesOnWithItsTurn(sql)}
        )
        SELECT run_id FROM whole_turn
      )
  )
)`;

const askedInTurn = (
  sql: SqlClient.SqlClient,
  runId: RunId,
  goesOn?: ReturnType<typeof upToTheOwnersLastTurn>,
) => sql<Asked>`
  ${turnRuns(sql, sql`${runId}`, goesOn)}
  SELECT a.message_id AS id, json_extract(a.payload_json, '$.text') AS text,
    a.run_id IN (SELECT run_id FROM turn WHERE is_this_turn = 1) AS "inThisTurn",
    json_extract(a.payload_json, '$.createdBy') AS "createdBy", a.created_at AS "sentAt"
  FROM orchestration_v2_projection_messages a
  WHERE a.role = 'user' AND a.run_id IN (SELECT run_id FROM turn)`;

const isPrivate =
  (threadId: ThreadId, rules: ReadonlyArray<MemoryControlRule>, nowMs: number) =>
  ({ id, text, createdBy, sentAt }: Asked) => {
    const rulesWhenSent = rules.filter((rule) => rule.createdAtMs <= Date.parse(sentAt));
    return (
      isMessageSuppressedByControlRules(rules, id, text ?? "", undefined, nowMs) ||
      (createdBy === "user" && isIncognitoActiveForTurn(threadId, text ?? "", nowMs, rulesWhenSent))
    );
  };

export const nukoAskedPrivately = Effect.fn("Nuko.askedPrivately")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  rules: ReadonlyArray<MemoryControlRule>,
  nowMs: number,
) {
  return (yield* askedInTurn(sql, runId)).some(isPrivate(threadId, rules, nowMs));
});

export const nukoReportsPrivateWork = Effect.fn("Nuko.reportsPrivateWork")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  runId: RunId,
  rules: ReadonlyArray<MemoryControlRule>,
  nowMs: number,
) {
  const askedEarlier = (yield* askedInTurn(sql, runId, upToTheOwnersLastTurn(sql))).filter(
    (asked) => asked.createdBy === "user" && asked.inThisTurn === 0,
  );
  return askedEarlier.some(isPrivate(threadId, rules, nowMs));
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
    if (runIds.length === 0 || thread.botConfig?.enabled !== true) return;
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
