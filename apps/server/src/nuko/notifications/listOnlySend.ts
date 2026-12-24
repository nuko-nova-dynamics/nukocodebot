import { OrchestratorMcpFailure, type RunId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import {
  isIncognitoActiveForTurn,
  isMessageSuppressedByControlRules,
  loadActiveControlRulesReadOnly,
} from "../memory/controlRules.ts";
import { holdsSecret } from "../memory/secrets.ts";
import { renderOwnerText } from "../owner.ts";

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

const askedInTurn = (sql: SqlClient.SqlClient, runId: RunId) => sql<{
  readonly id: string;
  readonly text: string | null;
  readonly createdBy: string | null;
}>`${turnRuns(sql, sql`${runId}`)}
  SELECT a.message_id AS id, json_extract(a.payload_json, '$.text') AS text,
    json_extract(a.payload_json, '$.createdBy') AS "createdBy"
  FROM orchestration_v2_projection_messages a
  WHERE a.role = 'user' AND a.run_id IN (SELECT run_id FROM turn)`;

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message: renderOwnerText(message) });

export const nukoGuardListOnlySend = Effect.fn("Nuko.guardListOnlySend")(function* (
  message: string,
) {
  const { thread, nukoCallerRun } = yield* McpInvocationContext.McpInvocationContext;
  if (thread?.bot !== true) return;
  if (holdsSecret(message))
    return yield* refuse("Not sent: it holds a secret. Send it again without the value.");
  const { threadId } = thread;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const nowMs = yield* Clock.currentTimeMillis;
  const rules = yield* loadActiveControlRulesReadOnly(sql, threadId, { nowMs });
  const asked =
    sql === undefined || nukoCallerRun == null
      ? []
      : yield* askedInTurn(sql, nukoCallerRun.id).pipe(
          Effect.mapError(() => refuse("Not sent: Nuko could not read this turn. Try again.")),
        );
  const isPrivate =
    isMessageSuppressedByControlRules(rules, undefined, message, undefined, nowMs) ||
    asked.some(
      ({ id, text, createdBy }) =>
        isMessageSuppressedByControlRules(rules, id, text ?? "", undefined, nowMs) ||
        (createdBy === "user" && isIncognitoActiveForTurn(threadId, text ?? "", nowMs, rules)),
    );
  if (isPrivate)
    return yield* refuse(
      "Not sent: {{owner}} asked for this off the record, or to forget or withhold it. If your reply reaches {{them}}, say it there; otherwise leave it out.",
    );
});
