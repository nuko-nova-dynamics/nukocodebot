import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskWebhookFilter } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { type WatchCursor, type WatchEvent, WatchSource } from "./sources.ts";

/**
 * One watcher per routine: the outside source it reads, its filters, its daily cap, and where it
 * stopped reading. Created here rather than by a numbered migration, like the routine tables.
 */
export const ensureWatcherTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_watchers (
    task_id TEXT PRIMARY KEY,
    bot_thread_id TEXT NOT NULL,
    source_json TEXT NOT NULL,
    filters_json TEXT NOT NULL,
    daily_cap INTEGER NOT NULL,
    cursor_json TEXT,
    cap_day TEXT,
    cap_count INTEGER NOT NULL DEFAULT 0,
    last_poll_at TEXT,
    last_delivery_at TEXT,
    last_error TEXT,
    pending_json TEXT
  )
`;

interface WatcherRow {
  readonly task_id: string;
  readonly bot_thread_id: string;
  readonly source_json: string;
  readonly filters_json: string;
  readonly daily_cap: number;
  readonly cursor_json: string | null;
  readonly cap_day: string | null;
  readonly cap_count: number;
  readonly last_poll_at: string | null;
  readonly last_delivery_at: string | null;
  readonly last_error: string | null;
  readonly pending_json: string | null;
}

/**
 * A batch observed or accepted whose worker has not been seen to start. Its cursor is committed
 * only once the worker starts. Snapshot sources (`http`, `files`) also persist `events` here so a
 * retry after rejection/skip delivers the already-observed change even if the target reverts.
 */
export interface WatchPending {
  readonly deliveryId: string | null;
  /** Stable idempotency key passed as relayDeliveryId for snapshot sources (http/files). */
  readonly batchKey?: string | undefined;
  /** False while a snapshot batch has been persisted locally but not yet accepted by the routine. */
  readonly dispatched?: boolean | undefined;
  readonly cursor: WatchCursor;
  readonly at: string;
  readonly events?: ReadonlyArray<WatchEvent> | undefined;
  readonly more?: boolean | undefined;
}

export interface WatcherRecord {
  readonly taskId: ScheduledTaskId;
  readonly botThreadId: ThreadId;
  readonly source: WatchSource;
  readonly filters: ReadonlyArray<ScheduledTaskWebhookFilter>;
  readonly dailyCap: number;
  readonly cursor: WatchCursor | null;
  readonly capDay: string | null;
  readonly capCount: number;
  readonly lastPollAt: string | null;
  readonly lastDeliveryAt: string | null;
  readonly lastError: string | null;
  readonly pending: WatchPending | null;
}

const parse = <A>(text: string | null): A | null => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as A;
  } catch {
    return null;
  }
};

const decodeSource = Schema.decodeUnknownOption(Schema.fromJsonString(WatchSource));
const decodeFilters = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ScheduledTaskWebhookFilter)),
);

const fromRow = (row: WatcherRow): WatcherRecord | null => {
  const source = decodeSource(row.source_json);
  if (Option.isNone(source)) return null;
  const cursor = parse<WatchCursor>(row.cursor_json);
  return {
    taskId: ScheduledTaskId.make(row.task_id),
    botThreadId: ThreadId.make(row.bot_thread_id),
    source: source.value,
    filters: Option.getOrElse(decodeFilters(row.filters_json), () => []),
    dailyCap: row.daily_cap,
    // A cursor from another source type starts the read over.
    cursor: cursor?.type === source.value.type ? cursor : null,
    capDay: row.cap_day,
    capCount: row.cap_count,
    lastPollAt: row.last_poll_at,
    lastDeliveryAt: row.last_delivery_at,
    lastError: row.last_error,
    pending: parse<WatchPending>(row.pending_json),
  };
};

export const listWatchers = (sql: SqlClient.SqlClient) =>
  sql<WatcherRow>`SELECT * FROM nuko_watchers`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.flatMap((row) => fromRow(row) ?? [])),
  );

/**
 * The caller sets where reading starts, so events after the save are never missed. A batch still
 * waiting for its run stays; the caller refuses a source change meanwhile.
 */
export const upsertWatcher = (
  sql: SqlClient.SqlClient,
  input: {
    readonly taskId: ScheduledTaskId;
    readonly botThreadId: ThreadId;
    readonly source: WatchSource;
    readonly filters: ReadonlyArray<ScheduledTaskWebhookFilter>;
    readonly dailyCap: number;
    readonly cursor: WatchCursor;
  },
) => sql`
  INSERT INTO nuko_watchers (task_id, bot_thread_id, source_json, filters_json, daily_cap, cursor_json)
  VALUES (${input.taskId}, ${input.botThreadId}, ${JSON.stringify(input.source)},
    ${JSON.stringify(input.filters)}, ${input.dailyCap}, ${JSON.stringify(input.cursor)})
  ON CONFLICT (task_id) DO UPDATE SET
    cursor_json = excluded.cursor_json,
    bot_thread_id = excluded.bot_thread_id,
    source_json = excluded.source_json,
    filters_json = excluded.filters_json,
    daily_cap = excluded.daily_cap,
    last_error = NULL,
    pending_json = nuko_watchers.pending_json
`;

export const deleteWatcher = (sql: SqlClient.SqlClient, taskId: ScheduledTaskId) =>
  sql`DELETE FROM nuko_watchers WHERE task_id = ${taskId}`;

/** What one poll changed. Omitted fields keep their value. */
export const recordPoll = (
  sql: SqlClient.SqlClient,
  taskId: ScheduledTaskId,
  fields: {
    readonly at: string;
    readonly cursor?: WatchCursor;
    readonly capDay?: string;
    readonly capCount?: number;
    readonly deliveredAt?: string;
    /** Null clears it; omitted keeps it. */
    readonly pending?: WatchPending | null;
    readonly error: string | null;
  },
) => sql<{ task_id: string }>`
  UPDATE nuko_watchers SET
    last_poll_at = ${fields.at},
    cursor_json = COALESCE(${fields.cursor === undefined ? null : JSON.stringify(fields.cursor)}, cursor_json),
    cap_day = COALESCE(${fields.capDay ?? null}, cap_day),
    cap_count = COALESCE(${fields.capCount ?? null}, cap_count),
    last_delivery_at = COALESCE(${fields.deliveredAt ?? null}, last_delivery_at),
    last_error = ${fields.error},
    pending_json = CASE WHEN ${fields.pending === undefined ? 1 : 0} = 1 THEN pending_json
      ELSE ${fields.pending == null ? null : JSON.stringify(fields.pending)} END
  WHERE task_id = ${taskId}
  RETURNING task_id
`;
