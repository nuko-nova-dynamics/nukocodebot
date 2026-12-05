import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export interface AlreadyVisitedPushDecision {
  readonly environmentId: EnvironmentId;
  readonly botThreadId: ThreadId;
  readonly messageAtMs: number;
  readonly observedAtMs: number;
}

const RETAIN_MS = 7 * 24 * 60 * 60 * 1_000;
const ROW_LIMIT = 1_000;
// Five bound values per row; also works with SQLite's smaller 999-variable limit.
const INSERT_BATCH = 128;

/** Records server decisions, never message contents or evidence of delivery to a device. */
export const persistAlreadyVisitedPushDecisions = (
  sql: SqlClient.SqlClient,
  decisions: ReadonlyArray<AlreadyVisitedPushDecision>,
  nowMs: number,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const cutoff = nowMs - RETAIN_MS;
      yield* sql`
        CREATE TABLE IF NOT EXISTS nuko_push_decision_audit (
          environment_id TEXT NOT NULL, bot_thread_id TEXT NOT NULL,
          message_at_ms INTEGER NOT NULL, reason TEXT NOT NULL, observed_at_ms INTEGER NOT NULL,
          PRIMARY KEY (environment_id, bot_thread_id, message_at_ms, reason)
        )
      `;
      yield* sql`
        CREATE INDEX IF NOT EXISTS nuko_push_decision_audit_retention
        ON nuko_push_decision_audit (
          observed_at_ms DESC, environment_id, bot_thread_id, message_at_ms DESC, reason
        )
      `;
      for (let start = 0; start < decisions.length; start += INSERT_BATCH) {
        const rows = decisions
          .slice(start, start + INSERT_BATCH)
          .filter((decision) => decision.observedAtMs > cutoff)
          .map((decision) => ({
            environment_id: decision.environmentId,
            bot_thread_id: decision.botThreadId,
            message_at_ms: decision.messageAtMs,
            reason: "already_visited",
            observed_at_ms: decision.observedAtMs,
          }));
        const readonlyRows: ReadonlyArray<(typeof rows)[number]> = rows;
        if (!Arr.isReadonlyArrayNonEmpty(readonlyRows)) continue;
        yield* sql`
          INSERT INTO nuko_push_decision_audit ${sql.insert(readonlyRows)}
          ON CONFLICT (environment_id, bot_thread_id, message_at_ms, reason) DO NOTHING
        `;
      }
      // A duplicate must not refresh an existing row, even if this flush also expires it.
      yield* sql`DELETE FROM nuko_push_decision_audit WHERE observed_at_ms <= ${cutoff}`;
      yield* sql`
        DELETE FROM nuko_push_decision_audit WHERE rowid IN (
          SELECT rowid FROM nuko_push_decision_audit
          ORDER BY observed_at_ms DESC, environment_id, bot_thread_id, message_at_ms DESC, reason
          LIMIT -1 OFFSET ${ROW_LIMIT}
        )
      `;
    }),
  );
