import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const MAX_ARMED_WAITS_PER_BOT = 10;
export const WAIT_MIN_TTL_MINUTES = 1;
export const WAIT_MAX_TTL_MINUTES = 7 * 24 * 60; // 7 days
export const WAIT_DEFAULT_TTL_MINUTES = 24 * 60; // 24 hours

export const WaitCondition = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("url_contains"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  }),
  Schema.Struct({
    type: Schema.Literal("url_missing"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  }),
  Schema.Struct({
    type: Schema.Literal("file_exists"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  }),
  Schema.Struct({
    type: Schema.Literal("file_missing"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  }),
  Schema.Struct({
    type: Schema.Literal("file_changed"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  }),
  Schema.Struct({
    type: Schema.Literal("process_running"),
    pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_194_304 })),
  }),
  Schema.Struct({
    type: Schema.Literal("process_gone"),
    pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_194_304 })),
  }),
  Schema.Struct({
    type: Schema.Literal("bot_idle"),
    targetBotThreadId: ThreadId,
  }),
]);
export type WaitCondition = typeof WaitCondition.Type;

export interface WaitBaseline {
  readonly sawText?: boolean | undefined;
  readonly sawFile?: boolean | undefined;
  readonly sawBusy?: boolean | undefined;
  readonly fileSha256?: string | null | undefined;
  readonly fileMtimeMs?: number | null | undefined;
  readonly fileSize?: number | null | undefined;
}

export type WaitState = "armed" | "matched" | "expired" | "cancelled";
export type WaitWakeState = "none" | "pending" | "sent" | "dropped";
export type WaitSetBy = "julio" | "bot";

export interface BotWaitRecord {
  readonly waitId: string;
  readonly botThreadId: ThreadId;
  readonly condition: WaitCondition;
  readonly label: string;
  readonly onMatch: string;
  readonly state: WaitState;
  readonly setBy: WaitSetBy;
  readonly notifyOnExpiry: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastCheckedAt: string | null;
  readonly lastError: string | null;
  readonly baseline: WaitBaseline;
  readonly wakeId: string;
  readonly wakeState: WaitWakeState;
  readonly wakeText: string | null;
  readonly settledAt: string | null;
}

interface BotWaitRow {
  readonly wait_id: string;
  readonly bot_thread_id: string;
  readonly condition_json: string;
  readonly label: string;
  readonly on_match: string;
  readonly state: string;
  readonly set_by: string;
  readonly notify_on_expiry: number;
  readonly created_at: string;
  readonly expires_at: string;
  readonly last_checked_at: string | null;
  readonly last_error: string | null;
  readonly baseline_json: string | null;
  readonly wake_id: string;
  readonly wake_state: string;
  readonly wake_text: string | null;
  readonly settled_at: string | null;
}

export const ensureWaitsTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_bot_waits (
    wait_id TEXT PRIMARY KEY,
    bot_thread_id TEXT NOT NULL,
    condition_json TEXT NOT NULL,
    label TEXT NOT NULL,
    on_match TEXT NOT NULL,
    state TEXT NOT NULL,
    set_by TEXT NOT NULL,
    notify_on_expiry INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_checked_at TEXT,
    last_error TEXT,
    baseline_json TEXT,
    wake_id TEXT NOT NULL,
    wake_state TEXT NOT NULL DEFAULT 'none',
    wake_text TEXT,
    settled_at TEXT
  )
`;

const decodeCondition = Schema.decodeUnknownOption(Schema.fromJsonString(WaitCondition));

const parseBaseline = (raw: string | null): WaitBaseline => {
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as WaitBaseline)
      : {};
  } catch {
    return {};
  }
};

const fromRow = (row: BotWaitRow): BotWaitRecord | null => {
  const condition = decodeCondition(row.condition_json);
  if (Option.isNone(condition)) return null;
  return {
    waitId: row.wait_id,
    botThreadId: ThreadId.make(row.bot_thread_id),
    condition: condition.value,
    label: row.label,
    onMatch: row.on_match,
    state: row.state as WaitState,
    setBy: row.set_by === "julio" ? "julio" : "bot",
    notifyOnExpiry: row.notify_on_expiry === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastCheckedAt: row.last_checked_at,
    lastError: row.last_error,
    baseline: parseBaseline(row.baseline_json),
    wakeId: row.wake_id,
    wakeState: row.wake_state as WaitWakeState,
    wakeText: row.wake_text,
    settledAt: row.settled_at,
  };
};

/** Atomic cap check + insert so concurrent tool calls can never exceed MAX_ARMED_WAITS_PER_BOT. */
export const insertWaitIfUnderCap = (
  sql: SqlClient.SqlClient,
  input: {
    readonly waitId: string;
    readonly botThreadId: ThreadId;
    readonly condition: WaitCondition;
    readonly label: string;
    readonly onMatch: string;
    readonly setBy: WaitSetBy;
    readonly notifyOnExpiry: boolean;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly baseline: WaitBaseline;
    readonly wakeId: string;
  },
) =>
  sql<{ readonly wait_id: string }>`
    INSERT INTO nuko_bot_waits (
      wait_id, bot_thread_id, condition_json, label, on_match, state, set_by, notify_on_expiry,
      created_at, expires_at, baseline_json, wake_id, wake_state
    )
    SELECT
      ${input.waitId}, ${input.botThreadId}, ${JSON.stringify(input.condition)},
      ${input.label}, ${input.onMatch}, 'armed', ${input.setBy}, ${input.notifyOnExpiry ? 1 : 0},
      ${input.createdAt}, ${input.expiresAt}, ${JSON.stringify(input.baseline)}, ${input.wakeId}, 'none'
    WHERE (
      SELECT COUNT(*) FROM nuko_bot_waits
      WHERE bot_thread_id = ${input.botThreadId} AND state = 'armed'
    ) < ${MAX_ARMED_WAITS_PER_BOT}
    RETURNING wait_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const listBotWaits = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  includeSettled = false,
) =>
  (includeSettled
    ? sql<BotWaitRow>`
        SELECT * FROM nuko_bot_waits
        WHERE bot_thread_id = ${botThreadId}
        ORDER BY created_at DESC LIMIT 30
      `
    : sql<BotWaitRow>`
        SELECT * FROM nuko_bot_waits
        WHERE bot_thread_id = ${botThreadId} AND state = 'armed'
        ORDER BY created_at ASC
      `
  ).pipe(Effect.map((rows) => rows.flatMap((row) => fromRow(row) ?? [])));

export const listActiveOrPendingWaits = (sql: SqlClient.SqlClient) =>
  sql<BotWaitRow>`
    SELECT * FROM nuko_bot_waits
    WHERE state = 'armed' OR wake_state = 'pending'
    ORDER BY created_at ASC
  `.pipe(Effect.map((rows) => rows.flatMap((row) => fromRow(row) ?? [])));

export const cancelWait = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  waitId: string,
  at: string,
) =>
  sql<{ readonly wait_id: string }>`
    UPDATE nuko_bot_waits
    SET state = 'cancelled', settled_at = ${at}
    WHERE wait_id = ${waitId} AND bot_thread_id = ${botThreadId} AND state = 'armed'
    RETURNING wait_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const updateWaitCheck = (
  sql: SqlClient.SqlClient,
  waitId: string,
  fields: {
    readonly at: string;
    readonly baseline?: WaitBaseline | undefined;
    readonly error: string | null;
  },
) => sql`
  UPDATE nuko_bot_waits
  SET last_checked_at = ${fields.at},
      baseline_json = COALESCE(${fields.baseline === undefined ? null : JSON.stringify(fields.baseline)}, baseline_json),
      last_error = ${fields.error}
  WHERE wait_id = ${waitId} AND state = 'armed'
`;

export const settleWait = (
  sql: SqlClient.SqlClient,
  waitId: string,
  input: {
    readonly state: "matched" | "expired";
    readonly at: string;
    readonly wakeState: "none" | "pending";
    readonly wakeText: string | null;
  },
) =>
  sql<{ readonly wait_id: string }>`
    UPDATE nuko_bot_waits
    SET state = ${input.state},
        last_checked_at = ${input.at},
        settled_at = ${input.at},
        wake_state = ${input.wakeState},
        wake_text = ${input.wakeText},
        last_error = NULL
    WHERE wait_id = ${waitId} AND state = 'armed'
    RETURNING wait_id
  `.pipe(Effect.map((rows) => rows.length > 0));

export const markWaitWakeState = (
  sql: SqlClient.SqlClient,
  waitId: string,
  wakeState: "sent" | "dropped",
) => sql`
  UPDATE nuko_bot_waits SET wake_state = ${wakeState}
  WHERE wait_id = ${waitId} AND wake_state = 'pending'
`;

/** O(1) active-run check across all non-terminal run states; propagates SQL errors instead of returning false. */
export const isThreadBusyInSql = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly busy: number }>`
    SELECT 1 AS busy FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId}
      AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));
