import type { RsiImprovement } from "@t3tools/contracts/nuko/rsi";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { verifierNeverAnswered } from "./experimentLedger.ts";
import { saveImprovement } from "./store.ts";

const RETRY_AFTER_MS = 3_600_000;

export const dueForVerdict = (item: RsiImprovement, nowMs: number): boolean =>
  item.verifierNotes === null || nowMs - Date.parse(item.updatedAt) >= RETRY_AFTER_MS;

export const keepWaiting = Effect.fn("NukoRsi.keepWaiting")(function* (
  sql: SqlClient.SqlClient,
  item: RsiImprovement,
  input: { readonly reason: string; readonly model: string | null; readonly nowIso: string },
) {
  const waiting: RsiImprovement = {
    ...item,
    stage: "evaluated",
    verifierThreadId: null,
    verifierModel: input.model,
    verifierVerdict: "pending",
    verifierNotes: input.reason,
    decisionReason: input.reason,
    updatedAt: input.nowIso,
    decidedAt: null,
  };
  yield* saveImprovement(sql, waiting);
  yield* sql`UPDATE nuko_rsi_improvements SET verifier_run_id = NULL
    WHERE id = ${item.id} AND bot_thread_id = ${item.botThreadId}`;
  return waiting;
});

const unjudged = (sql: SqlClient.SqlClient) => sql`(
  stage = 'rejected' AND holdout_passed = 1 AND verifier_verdict = 'pending'
  AND ${verifierNeverAnswered(sql, "decision_reason")})`;

export const requeueUnjudged = Effect.fn("NukoRsi.requeueUnjudged")(function* (
  sql: SqlClient.SqlClient,
  nowIso: string,
) {
  const back = yield* sql<{ readonly id: string }>`
    UPDATE nuko_rsi_improvements SET stage = 'evaluated', verifier_thread_id = NULL,
      verifier_run_id = NULL, verifier_model = NULL, verifier_notes = NULL,
      decision_reason = NULL, decided_at = NULL, updated_at = ${nowIso}
    WHERE id IN (
      SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (
          PARTITION BY bot_thread_id, target_artifact, title ORDER BY created_at DESC, id DESC
        ) AS place
        FROM nuko_rsi_improvements WHERE ${unjudged(sql)}
      ) WHERE place = 1
    ) AND NOT EXISTS (
      SELECT 1 FROM nuko_rsi_improvements other
      WHERE other.bot_thread_id = nuko_rsi_improvements.bot_thread_id
        AND other.target_artifact = nuko_rsi_improvements.target_artifact
        AND other.title = nuko_rsi_improvements.title
        AND other.id NOT IN (SELECT id FROM nuko_rsi_improvements WHERE ${unjudged(sql)})
    )
    RETURNING id
  `;
  return back.length;
});
