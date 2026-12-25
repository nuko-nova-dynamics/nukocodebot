import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";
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
  const delegatedBy = sql`json_extract(report.payload_json, '$.delegatedCompletion.parentRunId')`;
  return sql`WITH RECURSIVE turn(run_id) AS (
      SELECT ${start}
      UNION
      SELECT ${continued} FROM orchestration_v2_projection_runs r
      JOIN turn ON r.run_id = turn.run_id WHERE ${continued} IS NOT NULL
      UNION
      SELECT ${delegatedBy} FROM orchestration_v2_projection_messages report
      JOIN turn ON report.run_id = turn.run_id
      WHERE report.role = 'user' AND ${delegatedBy} IS NOT NULL
    )`;
};

interface Asked {
  readonly id: string;
  readonly runId: string;
  readonly text: string | null;
  readonly createdBy: string | null;
  readonly sentAt: string;
}

const askedInTurn = (sql: SqlClient.SqlClient, runId: RunId) => sql<Asked>`
  ${turnRuns(sql, sql`${runId}`)}
  SELECT a.message_id AS id, a.run_id AS "runId", json_extract(a.payload_json, '$.text') AS text,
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
  const byOwner = (yield* askedInTurn(sql, runId)).filter(({ createdBy }) => createdBy === "user");
  const ownerIsInThisTurn = byOwner.some((asked) => asked.runId === runId);
  return !ownerIsInThisTurn && byOwner.some(isPrivate(threadId, rules, nowMs));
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
