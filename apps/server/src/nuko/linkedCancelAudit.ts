import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlClient } from "effect/sql/SqlClient";

export interface SuppressedLinkedCancel {
  readonly botThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cancelledRunId: RunId;
  readonly replacementRunId: RunId;
  readonly cancelledAtMs: number;
  readonly reason: "superseded_by_newer_observed_run";
}

export const LINKED_CANCEL_AUDIT_DRAIN = "30 seconds";
export const LINKED_CANCEL_AUDIT_AGE_MS = 7 * 24 * 60 * 60_000;
export const LINKED_CANCEL_AUDIT_CAP = 1_000;
export const LINKED_CANCEL_PENDING_CAP = 256;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const IDLE_REAP_INTERVAL_MS = 60 * 60_000;

const encodeAuditBatch = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const key = (entry: SuppressedLinkedCancel) =>
  JSON.stringify([entry.botThreadId, entry.environmentId, entry.threadId, entry.cancelledRunId]);

/** Best effort: a process stop, a full buffer, or an outage past retention can lose evidence. */
export const makeLinkedCancelAudit = (sql: SqlClient) => {
  const pending = new Map<string, SuppressedLinkedCancel>();
  let overflow = 0;
  let initialized = false;
  let stalled = false;
  let nextIdleReapAt = 0;

  const initialize = Effect.gen(function* () {
    if (initialized) return;
    yield* sql`CREATE TABLE IF NOT EXISTS nuko_linked_cancel_audit (
      bot_thread_id TEXT NOT NULL, environment_id TEXT NOT NULL, thread_id TEXT NOT NULL,
      cancelled_run_id TEXT NOT NULL, replacement_run_id TEXT NOT NULL,
      cancelled_at_ms INTEGER NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY (bot_thread_id, environment_id, thread_id, cancelled_run_id)
    )`;
    yield* sql`CREATE INDEX IF NOT EXISTS nuko_linked_cancel_audit_age
      ON nuko_linked_cancel_audit (cancelled_at_ms, bot_thread_id, environment_id, thread_id, cancelled_run_id)`;
    initialized = true;
  });

  // The watch path only offers data. A single scoped drain owns SQL and never rereads the peer.
  const offer = (batch: ReadonlyArray<SuppressedLinkedCancel>) => {
    for (const entry of batch) {
      const id = key(entry);
      if (pending.has(id)) continue;
      if (pending.size >= LINKED_CANCEL_PENDING_CAP) overflow++;
      else pending.set(id, entry);
    }
  };

  const flush = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cutoff = now - LINKED_CANCEL_AUDIT_AGE_MS;
    const latest = now + MAX_CLOCK_SKEW_MS;
    let expired = 0;
    for (const [id, entry] of pending) {
      if (entry.cancelledAtMs >= cutoff && entry.cancelledAtMs <= latest) continue;
      pending.delete(id);
      expired++;
    }
    // Freeze exactly the validated entries before yielding. Later offers stay for the next drain.
    const batch = [...pending];
    if (expired + overflow > 0) {
      const droppedOffers = overflow;
      overflow = 0;
      yield* Effect.logWarning("Linked cancellation audit dropped observations", {
        expiredOrInvalid: expired,
        overflowOffers: droppedOffers,
      });
    }
    if (batch.length === 0 && now < nextIdleReapAt) return;
    yield* initialize;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM nuko_linked_cancel_audit WHERE cancelled_at_ms < ${cutoff}`;
        if (batch.length === 0) return;
        const encodedBatch = yield* encodeAuditBatch(batch.map(([, entry]) => entry));
        // Reject records below the retained frontier before inserting so stale replays do not
        // continually insert and delete rows. The key breaks ties even at one timestamp.
        yield* sql`WITH frontier AS MATERIALIZED (
          SELECT cancelled_at_ms, bot_thread_id, environment_id, thread_id, cancelled_run_id
          FROM nuko_linked_cancel_audit ORDER BY 1 DESC, 2 DESC, 3 DESC, 4 DESC, 5 DESC
          LIMIT 1 OFFSET ${LINKED_CANCEL_AUDIT_CAP - 1}
        ), candidates(at, bot, env, thread, cancelled, replacement, reason) AS (
          SELECT json_extract(value, '$.cancelledAtMs'), json_extract(value, '$.botThreadId'),
            json_extract(value, '$.environmentId'), json_extract(value, '$.threadId'),
            json_extract(value, '$.cancelledRunId'), json_extract(value, '$.replacementRunId'),
            json_extract(value, '$.reason')
          FROM json_each(${encodedBatch})
        )
        INSERT OR IGNORE INTO nuko_linked_cancel_audit (
          cancelled_at_ms, bot_thread_id, environment_id, thread_id, cancelled_run_id,
          replacement_run_id, reason
        )
        SELECT at, bot, env, thread, cancelled, replacement, reason FROM candidates
        WHERE at BETWEEN ${cutoff} AND ${latest}
          AND (NOT EXISTS (SELECT 1 FROM frontier)
            OR (at, bot, env, thread, cancelled) > (SELECT * FROM frontier))`;
        yield* sql`DELETE FROM nuko_linked_cancel_audit WHERE rowid IN (
          SELECT rowid FROM nuko_linked_cancel_audit ORDER BY cancelled_at_ms DESC,
            bot_thread_id DESC, environment_id DESC, thread_id DESC, cancelled_run_id DESC
          LIMIT -1 OFFSET ${LINKED_CANCEL_AUDIT_CAP}
        )`;
      }),
    );
    for (const [id] of batch) pending.delete(id);
    stalled = false;
    nextIdleReapAt = now + IDLE_REAP_INTERVAL_MS;
  }).pipe(
    Effect.catch(() => {
      if (stalled) return Effect.void;
      stalled = true;
      return Effect.logWarning(
        "Linked cancellation audit unavailable; buffered observations will retry",
      );
    }),
  );

  return { offer, flush };
};
