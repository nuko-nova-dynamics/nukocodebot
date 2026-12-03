import type { OrchestrationV2Notification, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlClient } from "effect/sql/SqlClient";

/**
 * How long a Bot's first server wake waits for others, so a burst becomes one turn. Zero sends
 * each wake at once; the Bot service test kit uses that.
 */
export const BotWakeBatchWindowMs = Context.Reference<number>("t3/nuko/BotWakeBatchWindowMs", {
  defaultValue: () => 15_000,
});

/** Sent wakes are kept this long, so a repeat of one is recognized and not sent again. */
const SENT_KEPT_MS = 7 * 24 * 60 * 60_000;

export const ensureBotWakeBatch = (sql: SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_bot_wakes (
    wake_key TEXT NOT NULL PRIMARY KEY,
    bot_thread_id TEXT NOT NULL,
    text TEXT NOT NULL,
    notification_json TEXT NOT NULL,
    queued_at INTEGER NOT NULL,
    batch_id TEXT,
    sent_at INTEGER
  )
`;

const NotificationJson = Schema.fromJsonString(Schema.Unknown);
const encodeNotification = Schema.encodeSync(NotificationJson);
const decodeNotification = Schema.decodeUnknownSync(NotificationJson);

export interface QueuedWake {
  readonly key: string;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

export interface WakeBatch {
  /** The message id the batch is sent under; a resend after a crash reuses it. */
  readonly id: string;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
  readonly keys: ReadonlyArray<string>;
}

const SUMMARY_MAX_CHARS = 300;

/** One wake keeps its own id and text, so a lone wake looks exactly as it did before batching. */
function combineWakes(wakes: ReadonlyArray<QueuedWake>): WakeBatch {
  const first = wakes[0]!;
  if (wakes.length === 1) {
    return { id: first.key, text: first.text, notification: first.notification, keys: [first.key] };
  }
  const text = [
    `${wakes.length} updates arrived together. Handle them in this one turn.`,
    ...wakes.map((wake) => wake.text),
  ].join("\n\n");
  const outcomes = new Set(wakes.map((wake) => wake.notification.outcome));
  const summary = `${wakes.length} updates: ${wakes.map((wake) => wake.notification.summary).join("; ")}`;
  return {
    id: `batch:${first.key}`,
    text,
    notification: {
      source: { kind: "system" },
      outcome: outcomes.size === 1 ? first.notification.outcome : "updated",
      summary:
        summary.length <= SUMMARY_MAX_CHARS
          ? summary
          : `${summary.slice(0, SUMMARY_MAX_CHARS - 1)}…`,
      detail: text,
    },
    keys: wakes.map((wake) => wake.key),
  };
}

interface Row {
  readonly wake_key: string;
  readonly text: string;
  readonly notification_json: string;
  readonly batch_id: string | null;
}

const queued = (row: Row): QueuedWake => ({
  key: row.wake_key,
  text: row.text,
  notification: decodeNotification(row.notification_json) as OrchestrationV2Notification,
});

/**
 * Wakes are written before they are sent, so a restart sends what a window still held. A batch is
 * named on its rows before it is sent: a send that a crash cut short is sent again under that id.
 */
export const makeBotWakeBatch = (sql: SqlClient) => ({
  /** Whether a wake with one of these keys was sent within the kept window. */
  sentAny: (keys: ReadonlyArray<string>) =>
    sql<{ n: number }>`
      SELECT 1 AS n FROM nuko_bot_wakes WHERE ${sql.in("wake_key", keys)} AND sent_at IS NOT NULL
    `.pipe(Effect.map((rows) => rows.length > 0)),
  queue: (botThreadId: ThreadId, wake: QueuedWake, at: number) => sql`
    INSERT OR IGNORE INTO nuko_bot_wakes
      (wake_key, bot_thread_id, text, notification_json, queued_at)
    VALUES (${wake.key}, ${botThreadId}, ${wake.text}, ${encodeNotification(wake.notification)}, ${at})
  `,
  /** Bots whose oldest waiting wake was queued at or before `cutoff`. */
  due: (cutoff: number) =>
    sql<{ bot_thread_id: ThreadId }>`
      SELECT DISTINCT bot_thread_id FROM nuko_bot_wakes
      WHERE sent_at IS NULL AND queued_at <= ${cutoff}
    `.pipe(Effect.map((rows) => rows.map((row) => row.bot_thread_id))),
  /** The Bot's next batch: a named one a crash left unsent, otherwise every waiting wake. */
  next: Effect.fn("Nuko.nextBotWakeBatch")(function* (botThreadId: ThreadId) {
    const rows = yield* sql<Row>`
      SELECT wake_key, text, notification_json, batch_id FROM nuko_bot_wakes
      WHERE bot_thread_id = ${botThreadId} AND sent_at IS NULL
      ORDER BY queued_at ASC, rowid ASC
    `;
    if (rows.length === 0) return undefined;
    const named = rows[0]!.batch_id;
    if (named !== null) {
      const batch = combineWakes(rows.filter((row) => row.batch_id === named).map(queued));
      return { ...batch, id: named };
    }
    const batch = combineWakes(rows.map(queued));
    yield* sql`
      UPDATE nuko_bot_wakes SET batch_id = ${batch.id}
      WHERE sent_at IS NULL AND batch_id IS NULL AND ${sql.in("wake_key", batch.keys)}
    `;
    return batch;
  }),
  sent: (batchId: string, at: number) =>
    sql`UPDATE nuko_bot_wakes SET sent_at = ${at} WHERE batch_id = ${batchId}`.pipe(
      Effect.andThen(
        sql`DELETE FROM nuko_bot_wakes WHERE sent_at IS NOT NULL AND sent_at < ${at - SENT_KEPT_MS}`,
      ),
      Effect.asVoid,
    ),
});
