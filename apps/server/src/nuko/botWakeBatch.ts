import type { EnvironmentId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { NUKO_UPDATE_PREFIX } from "./waitingUpdate.ts";
import { LATER_NOTICE_WAIT_MS, toldNothing } from "./wakeNews.ts";
import { FOLDED_WORKER_REPLY_LINE } from "./workerReplies.ts";

/**
 * How long a Bot's first server wake waits for others, so a burst becomes one turn. Zero sends
 * each wake at once; the Bot service test kit uses that.
 */
export const BotWakeBatchWindowMs = Context.Reference<number>("t3/nuko/BotWakeBatchWindowMs", {
  defaultValue: () => 15_000,
});

/**
 * A batch watch holds its workers' ends this long after the first one at most, so the Bot hears
 * before open work's ten-minute reminder about an unreported end.
 */
export const BATCH_WATCH_HOLD_MS = 9 * 60_000;

// Well under the 120,000 characters a dispatched message may carry.
const BATCH_MAX_CHARS = 100_000;

const TELL_AGAIN_FIRST_MS = 2 * 60_000;
const TELL_AGAIN_MAX_MS = 4 * 60 * 60_000;

export const JOIN_COMMAND_PREFIX = "bot-wake-join:";
export const WITHDRAW_COMMAND_PREFIX = "bot-wake-withdraw:";

export const ensureBotWakeBatch = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS nuko_bot_wakes (
      wake_key TEXT NOT NULL PRIMARY KEY,
      bot_thread_id TEXT NOT NULL,
      text TEXT NOT NULL,
      notification_json TEXT NOT NULL,
      queued_at INTEGER NOT NULL,
      batch_id TEXT,
      sent_at INTEGER,
      solo INTEGER NOT NULL DEFAULT 0,
      hold_group TEXT,
      worker_key TEXT,
      subject_key TEXT,
      is_terminal INTEGER NOT NULL DEFAULT 0,
      supersedable INTEGER NOT NULL DEFAULT 0,
      origin_run_id TEXT,
      needs_you INTEGER NOT NULL DEFAULT 0,
      join_to TEXT,
      failed_tries INTEGER NOT NULL DEFAULT 0,
      told_in_run TEXT
    )
  `.pipe(
    // A table from an earlier build of this change lacks the later columns.
    Effect.andThen(sql<{ name: string }>`PRAGMA table_info(nuko_bot_wakes)`),
    Effect.flatMap((columns) => {
      const present = new Set(columns.map((column) => column.name));
      return Effect.forEach(
        [
          ["solo", "INTEGER NOT NULL DEFAULT 0"],
          ["hold_group", "TEXT"],
          ["worker_key", "TEXT"],
          ["subject_key", "TEXT"],
          ["is_terminal", "INTEGER NOT NULL DEFAULT 0"],
          ["supersedable", "INTEGER NOT NULL DEFAULT 0"],
          ["origin_run_id", "TEXT"],
          ["needs_you", "INTEGER NOT NULL DEFAULT 0"],
          ["join_to", "TEXT"],
          ["failed_tries", "INTEGER NOT NULL DEFAULT 0"],
          ["told_in_run", "TEXT"],
        ] as const,
        ([name, type]) =>
          present.has(name)
            ? Effect.void
            : sql.unsafe(`ALTER TABLE nuko_bot_wakes ADD COLUMN ${name} ${type}`),
        { discard: true },
      );
    }),
    Effect.andThen(sql`
      CREATE TABLE IF NOT EXISTS nuko_bot_wake_groups (
        group_id TEXT NOT NULL PRIMARY KEY,
        bot_thread_id TEXT NOT NULL,
        members_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `),
    Effect.andThen(
      sql`CREATE INDEX IF NOT EXISTS nuko_bot_wakes_batch ON nuko_bot_wakes (batch_id)`,
    ),
    Effect.andThen(
      sql`CREATE INDEX IF NOT EXISTS nuko_bot_wakes_unsent ON nuko_bot_wakes (bot_thread_id, queued_at) WHERE sent_at IS NULL AND hold_group IS NULL`,
    ),
    Effect.andThen(
      sql`CREATE INDEX IF NOT EXISTS nuko_bot_wakes_held ON nuko_bot_wakes (hold_group, queued_at) WHERE hold_group IS NOT NULL`,
    ),
    Effect.andThen(
      sql`CREATE INDEX IF NOT EXISTS nuko_bot_wakes_sent_text ON nuko_bot_wakes (bot_thread_id, batch_id) WHERE sent_at IS NOT NULL AND text <> ''`,
    ),
    Effect.andThen(
      sql`CREATE INDEX IF NOT EXISTS nuko_bot_wakes_join_to ON nuko_bot_wakes (join_to, bot_thread_id) WHERE join_to IS NOT NULL`,
    ),
  );

const NotificationJson = Schema.fromJsonString(Schema.Unknown);
const encodeNotification = Schema.encodeSync(NotificationJson);
const decodeNotification = Schema.decodeUnknownSync(NotificationJson);

const Members = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({ environmentId: Schema.String, threadId: Schema.String, done: Schema.Boolean }),
  ),
);
const encodeMembers = Schema.encodeSync(Members);
const decodeMembers = Schema.decodeUnknownSync(Members);
type Member = (typeof Members.Type)[number];

export interface BatchMember {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface QueuedWake {
  readonly key: string;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
  readonly needsYou?: boolean;
  readonly endedWorker?: string | null;
}

export interface WakeBatch {
  readonly alone?: true;
  readonly originRunId?: RunId;
  /** The message id the batch is sent under; a resend after a crash reuses it. */
  readonly id: string;
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
  readonly keys: ReadonlyArray<string>;
  /** Number of supersedable progress/stall wakes dropped by a terminal end wake in this batch. */
  readonly supersededCount?: number;
  /** Number of extra wakes folded into this single Bot turn (`shown.length - 1`). */
  readonly coalescedCount?: number;
}

const SUMMARY_MAX_CHARS = 300;

/** One wake keeps its own id and text, so a lone wake looks exactly as it did before batching. */
function combineWakes(arrived: ReadonlyArray<QueuedWake>, id: string): WakeBatch {
  const first = arrived[0]!;
  if (arrived.length === 1) {
    return { id: first.key, text: first.text, notification: first.notification, keys: [first.key] };
  }
  const urgent = arrived.filter((wake) => wake.needsYou === true);
  // An earlier end of the same worker stays ahead of its failure, or it reads as a recovery.
  const leads = (wake: QueuedWake, index: number) =>
    wake.needsYou === true ||
    (wake.endedWorker != null &&
      arrived
        .slice(index + 1)
        .some((later) => later.needsYou === true && later.endedWorker === wake.endedWorker));
  const leading = arrived.filter(leads);
  const wakes = [...leading, ...arrived.filter((wake) => !leading.includes(wake))];
  const order =
    urgent.length === 0
      ? ""
      : leading.length > urgent.length
        ? ` The first ${leading.length} include what failed or needs you.`
        : urgent.length === wakes.length
          ? " All of them failed or need you."
          : urgent.length === 1
            ? " The first one failed or needs you."
            : ` The first ${urgent.length} failed or need you.`;
  const text = [
    `${wakes.length} updates arrived together. Handle them in this one turn.${order}`,
    ...wakes.map((wake) => wake.text),
  ].join("\n\n");
  const outcomes = new Set(wakes.map((wake) => wake.notification.outcome));
  const summary = `${wakes.length} updates: ${wakes.map((wake) => wake.notification.summary).join("; ")}`;
  return {
    id,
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
  readonly row_id: number;
  readonly wake_key: string;
  readonly text: string;
  readonly notification_json: string;
  readonly batch_id: string | null;
  readonly solo: number;
  readonly worker_key?: string | null;
  readonly subject_key?: string | null;
  readonly is_terminal?: number | null;
  readonly supersedable?: number | null;
  readonly origin_run_id?: RunId | null;
  readonly needs_you?: number | null;
  readonly failed_tries?: number;
}

const notificationOutcomeOf = (row: Row): string | undefined => {
  try {
    const parsed = decodeNotification(row.notification_json) as { readonly outcome?: unknown };
    return typeof parsed?.outcome === "string" ? parsed.outcome : undefined;
  } catch {
    return undefined;
  }
};

const RUN_ID_IN_WAKE_KEY = /(?:^|:)run:([^@\s]+)/u;

const extractRunIdFromWakeKey = (wakeKey: string): string | null => {
  if (wakeKey.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(wakeKey);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const last = parsed.at(-1);
        if (typeof last === "string" && last.startsWith("run:")) {
          const runId = last.slice("run:".length).split("@")[0]?.trim() ?? "";
          if (runId !== "") return runId;
        }
      }
    } catch {
      // Fall through to string pattern extraction.
    }
  }
  const match = RUN_ID_IN_WAKE_KEY.exec(wakeKey);
  return match !== null && match[1] ? match[1] : null;
};

export const foldedReplyLinesOf = (text: string): ReadonlyArray<string> =>
  text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => FOLDED_WORKER_REPLY_LINE.test(line));

const baseTerminalTextOf = (text: string): string =>
  text
    .split(/\r?\n/u)
    .filter((line) => !FOLDED_WORKER_REPLY_LINE.test(line.trim()))
    .join("\n")
    .trim();

const terminalDedupeKeysOf = (
  subject: string,
  outcome: string,
  row: Row,
): ReadonlyArray<string> => {
  const runId = extractRunIdFromWakeKey(row.wake_key);
  if (runId !== null) {
    return [`${subject}\u0000${outcome}\u0000run:${runId}`];
  }
  const baseText = baseTerminalTextOf(row.text);
  return baseText === "" ? [] : [`${subject}\u0000${outcome}\u0000text:${baseText}`];
};

const withCarriedFoldedReplies = (row: Row, carriedLines: ReadonlyArray<string>): Row => {
  if (carriedLines.length === 0) return row;
  const existing = new Set(foldedReplyLinesOf(row.text));
  const missing = carriedLines.filter((line) => !existing.has(line));
  if (missing.length === 0) return row;
  const text = [row.text, ...missing].join("\n");
  let notificationJson = row.notification_json;
  try {
    const parsed = decodeNotification(row.notification_json);
    if (typeof parsed === "object" && parsed !== null) {
      notificationJson = encodeNotification({
        ...(parsed as Record<string, unknown>),
        detail: text,
      });
    }
  } catch {
    // Keep original notification_json if unreadable.
  }
  return { ...row, text, notification_json: notificationJson };
};

/**
 * Drops supersedable progress/stall wakes predating a terminal wake for the same worker, and
 * collapses duplicate terminal wakes for the same run or identical base text while preserving
 * distinct runs and carrying over folded unread-reply lines.
 */
const filterSupersededRows = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => {
  const latestTerminalRowBySubject = new Map<string, number>();
  const latestTerminalByDedupeKey = new Map<string, number>();
  for (const row of rows) {
    const isTerminal = (row.is_terminal ?? 0) === 1 || row.worker_key != null;
    if (!isTerminal) continue;
    const subject = row.subject_key ?? row.worker_key ?? null;
    if (subject === null) continue;
    const prevRowId = latestTerminalRowBySubject.get(subject);
    if (prevRowId === undefined || row.row_id > prevRowId) {
      latestTerminalRowBySubject.set(subject, row.row_id);
    }
    const outcome = notificationOutcomeOf(row);
    if (outcome !== undefined) {
      for (const dedupeKey of terminalDedupeKeysOf(subject, outcome, row)) {
        const prevDedupeRowId = latestTerminalByDedupeKey.get(dedupeKey);
        if (prevDedupeRowId === undefined || row.row_id > prevDedupeRowId) {
          latestTerminalByDedupeKey.set(dedupeKey, row.row_id);
        }
      }
    }
  }
  if (latestTerminalRowBySubject.size === 0) return rows;

  const collapsedInto = new Map<number, number>();
  const pendingFoldedByRow = new Map<number, Array<string>>();
  const kept: Array<Row> = [];
  for (const row of rows) {
    const isTerminal = (row.is_terminal ?? 0) === 1 || row.worker_key != null;
    const subject = row.subject_key ?? row.worker_key ?? null;
    if (subject === null) {
      kept.push(row);
      continue;
    }
    const latestTerminalRowId = latestTerminalRowBySubject.get(subject);
    if (latestTerminalRowId === undefined) {
      kept.push(row);
      continue;
    }
    if (isTerminal) {
      const outcome = notificationOutcomeOf(row);
      let targetRowId = -1;
      if (outcome !== undefined) {
        for (const dedupeKey of terminalDedupeKeysOf(subject, outcome, row)) {
          const candidate = latestTerminalByDedupeKey.get(dedupeKey);
          if (candidate !== undefined && candidate > targetRowId) targetRowId = candidate;
        }
      }
      if (targetRowId > row.row_id) {
        collapsedInto.set(row.row_id, targetRowId);
        const folded = foldedReplyLinesOf(row.text);
        if (folded.length > 0) {
          pendingFoldedByRow.set(row.row_id, [...folded]);
        }
        continue;
      }
      kept.push(row);
      continue;
    }
    if ((row.supersedable ?? 0) !== 1 || row.row_id >= latestTerminalRowId) {
      kept.push(row);
    }
  }
  if (kept.length === 0) return rows;
  if (pendingFoldedByRow.size === 0) return kept;
  const carriedBySurvivingRow = new Map<number, Array<string>>();
  for (const [fromRowId, lines] of pendingFoldedByRow) {
    let dest = fromRowId;
    while (collapsedInto.has(dest)) dest = collapsedInto.get(dest)!;
    const bucket = carriedBySurvivingRow.get(dest) ?? [];
    for (const line of lines) {
      if (!bucket.includes(line)) bucket.push(line);
    }
    carriedBySurvivingRow.set(dest, bucket);
  }
  return kept.map((row) => {
    const carried = carriedBySurvivingRow.get(row.row_id);
    return carried === undefined ? row : withCarriedFoldedReplies(row, carried);
  });
};

const queued = (row: Row): QueuedWake => ({
  key: row.wake_key,
  text: row.text,
  notification: decodeNotification(row.notification_json) as OrchestrationV2Notification,
  needsYou: row.needs_you === 1,
  endedWorker: row.worker_key ?? null,
});

const sameMember = (left: Member, right: BatchMember) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

const workerKey = (member: BatchMember) => JSON.stringify([member.environmentId, member.threadId]);

/** A worker whose end was queued this recently, before its batch watch began, counts as done. */
const ENDED_BEFORE_WATCH_MS = 10 * 60_000;

const heldByAFailedTurn = (sql: SqlClient.SqlClient) => sql`(
  run.status = 'queued' AND json_extract(run.payload_json, '$.queueHeld') IS 1
  AND json_extract(run.payload_json, '$.nukoHeldByRestart') IS NULL
  AND json_extract(run.payload_json, '$.nukoWorkspaceHeld') IS NULL
  AND json_extract(run.payload_json, '$.nukoHeldBy') IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items AS stop
    WHERE stop.thread_id = run.thread_id AND stop.type = 'run_interrupt_request'
      AND stop.status <> 'cancelled'
      AND json_extract(stop.payload_json, '$.startedAt') >= (
        SELECT min(held.requested_at) FROM orchestration_v2_projection_runs AS held
        WHERE held.thread_id = run.thread_id AND held.status = 'queued'
          AND json_extract(held.payload_json, '$.queueHeld') IS 1
      )
  )
)`;

/**
 * Sent batches whose turn, with the runs that continue it, has not completed. `over`: nothing will
 * complete it. An update someone took out of the queue counts as known, unless the server did it.
 * CROSS JOIN keeps the order: from the few open batches to their turns, never through all turns.
 */
export const untoldBatches = (sql: SqlClient.SqlClient, wakes = sql`wake.text <> ''`) => sql`
  WITH RECURSIVE carrying(batch_id, run_id) AS (
    SELECT wake.batch_id, message.run_id
    FROM nuko_bot_wakes AS wake
    JOIN orchestration_v2_projection_messages AS message
      ON message.message_id = ${NUKO_UPDATE_PREFIX} || wake.batch_id
    WHERE wake.sent_at IS NOT NULL AND ${wakes}
    UNION
    SELECT wake.batch_id, wake.told_in_run FROM nuko_bot_wakes AS wake
    WHERE wake.told_in_run IS NOT NULL AND wake.sent_at IS NOT NULL AND ${wakes}
    UNION
    SELECT carrying.batch_id, later.run_id
    FROM carrying
    CROSS JOIN orchestration_v2_projection_runs AS earlier
      ON earlier.run_id = carrying.run_id AND earlier.status IN ${toldNothing(sql)}
    CROSS JOIN orchestration_v2_projection_runs AS later
      ON later.thread_id = earlier.thread_id AND later.ordinal > earlier.ordinal
      AND earlier.run_id = COALESCE(
        json_extract(later.payload_json, '$.restartContinuationOfRunId'),
        json_extract(later.payload_json, '$.usageLimitContinuationOfRunId'),
        json_extract(later.payload_json, '$.manualContinuationOfRunId')
      )
  )
  SELECT carrying.batch_id,
    min(${heldByAFailedTurn(sql)} OR run.status IN ${toldNothing(sql)} AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_effect_outbox AS resume
      WHERE resume.effect_id = 'effect:restart-continuation:' || run.run_id
        AND resume.status IN ('pending', 'running')
    )) AS over,
    max(CASE WHEN ${heldByAFailedTurn(sql)} THEN run.run_id END) AS held_run_id,
    max(COALESCE(
      CASE WHEN run.status <> 'cancelled' OR json_extract(run.payload_json, '$.queueHeld') IS NOT 1
        THEN run.completed_at END,
      json_extract(run.payload_json, '$.nukoHeldSince'), run.requested_at
    )) AS ended_at,
    max(EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS stop
      WHERE stop.thread_id = run.thread_id AND stop.run_id = run.run_id
        AND stop.type = 'run_interrupt_request' AND stop.status <> 'cancelled'
    )) AS stopped
  FROM carrying
  CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = carrying.run_id
  GROUP BY carrying.batch_id
  HAVING max(run.status IN ('completed', 'rolled_back')) = 0
    AND max(
      run.status <> 'cancelled'
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS prompt
        WHERE prompt.thread_id = run.thread_id AND prompt.run_id = run.run_id
          AND prompt.type IN ('user_message', 'notification')
      )
      OR EXISTS (
        SELECT 1 FROM orchestration_command_receipts
        WHERE command_id = ${WITHDRAW_COMMAND_PREFIX} || carrying.batch_id AND status = 'accepted'
      )
    )
`;

/**
 * Wakes are written before they are sent, so a restart sends what a window still held. A batch is
 * named on its rows before it is sent: a send that a crash cut short is sent again under that id.
 * Sent rows keep their key, so a source that repeats a wake never sends it twice, and their text
 * until a turn that carried it completed: when that turn failed, the wake goes out again.
 */
export const makeBotWakeBatch = (sql: SqlClient.SqlClient) => ({
  hasAny: (keys: ReadonlyArray<string>) =>
    sql<{ n: number }>`
      SELECT 1 AS n FROM nuko_bot_wakes WHERE ${sql.in("wake_key", keys)} LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0)),
  /** Whether a wake with one of these keys was sent. */
  sentAny: (keys: ReadonlyArray<string>) =>
    sql<{ n: number }>`
      SELECT 1 AS n FROM nuko_bot_wakes WHERE ${sql.in("wake_key", keys)} AND sent_at IS NOT NULL
    `.pipe(Effect.map((rows) => rows.length > 0)),
  /** `ended`: the worker whose end this wake reports. `subject`: worker this wake refers to. */
  queue: (
    botThreadId: ThreadId,
    wake: QueuedWake,
    at: number,
    holdGroup?: string,
    ended?: BatchMember,
    subject?: BatchMember,
    supersedable = false,
    originRunId?: RunId,
  ) => {
    const resolvedWorkerKey = ended === undefined ? null : workerKey(ended);
    const resolvedSubjectKey = subject !== undefined ? workerKey(subject) : resolvedWorkerKey;
    const isTerminal = ended !== undefined ? 1 : 0;
    const canSupersede = supersedable && isTerminal === 0 ? 1 : 0;
    return sql`
      INSERT OR IGNORE INTO nuko_bot_wakes
        (wake_key, bot_thread_id, text, notification_json, queued_at, hold_group, worker_key, subject_key, is_terminal, supersedable, origin_run_id, solo, needs_you)
      VALUES (${wake.key}, ${botThreadId}, ${wake.text}, ${encodeNotification(wake.notification)},
        ${at}, ${holdGroup ?? null}, ${resolvedWorkerKey}, ${resolvedSubjectKey}, ${isTerminal}, ${canSupersede},
        ${originRunId ?? null}, ${originRunId === undefined ? 0 : 1},
        ${wake.needsYou === true || wake.notification.outcome === "failed" ? 1 : 0})
    `;
  },
  /** Bots whose oldest waiting wake was queued at or before `cutoff`. */
  due: (cutoff: number) =>
    sql<{ bot_thread_id: ThreadId }>`
      SELECT DISTINCT bot_thread_id FROM nuko_bot_wakes
      WHERE sent_at IS NULL AND hold_group IS NULL AND queued_at <= ${cutoff}
    `.pipe(Effect.map((rows) => rows.map((row) => row.bot_thread_id))),
  /**
   * The Bot's next batch: a named one a crash left unsent, a wake whose batch was refused, or the
   * waiting wakes in order up to the size a message may have. `skip` leaves out wakes that failed
   * in this pass.
   */
  next: Effect.fn("Nuko.nextBotWakeBatch")(function* (
    botThreadId: ThreadId,
    newId: string,
    skip: ReadonlySet<string>,
  ) {
    const rows = (yield* sql<Row>`
      SELECT rowid AS row_id, wake_key, text, notification_json, batch_id, solo, worker_key,
             subject_key, is_terminal, supersedable, origin_run_id, needs_you, failed_tries
      FROM nuko_bot_wakes
      WHERE bot_thread_id = ${botThreadId} AND sent_at IS NULL AND hold_group IS NULL
      ORDER BY queued_at ASC, rowid ASC
    `).filter((row) => !skip.has(row.wake_key));
    const first = rows[0];
    if (first === undefined) return undefined;
    const origin = {
      ...(first.origin_run_id == null ? {} : { originRunId: first.origin_run_id }),
      ...(first.solo === 0 ? {} : { alone: true as const }),
    };
    if (first.batch_id !== null) {
      const namedRows = rows.filter((row) => row.batch_id === first.batch_id);
      const shown = filterSupersededRows(namedRows);
      const supersededCount = Math.max(0, namedRows.length - shown.length);
      const coalescedCount = Math.max(0, shown.length - 1);
      return {
        ...combineWakes(shown.map(queued), first.batch_id),
        ...origin,
        id: first.batch_id,
        keys: namedRows.map((row) => row.wake_key),
        ...(supersededCount > 0 ? { supersededCount } : {}),
        ...(coalescedCount > 0 ? { coalescedCount } : {}),
      };
    }
    const taken: Array<Row> = [first];
    let chars = first.text.length;
    if (first.solo === 0) {
      for (const row of rows.slice(1)) {
        if (row.batch_id !== null || row.solo !== 0) continue;
        if (chars + row.text.length > BATCH_MAX_CHARS) break;
        taken.push(row);
        chars += row.text.length;
      }
    }
    const shown = filterSupersededRows(taken);
    const supersededCount = Math.max(0, taken.length - shown.length);
    const coalescedCount = Math.max(0, shown.length - 1);
    const allKeys = taken.map((row) => row.wake_key);
    const combined = combineWakes(shown.map(queued), `batch:${newId}`);
    const batch: WakeBatch = {
      ...combined,
      ...origin,
      ...(taken.some((row) => (row.failed_tries ?? 0) > 0) ? { id: `batch:${newId}` } : {}),
      keys: allKeys,
      ...(supersededCount > 0 ? { supersededCount } : {}),
      ...(coalescedCount > 0 ? { coalescedCount } : {}),
    };
    yield* sql`
      UPDATE nuko_bot_wakes SET batch_id = ${batch.id}
      WHERE sent_at IS NULL AND batch_id IS NULL AND ${sql.in("wake_key", allKeys)}
    `;
    return batch;
  }),
  told: Effect.fn("Nuko.toldBotWake")(function* (
    botThreadId: ThreadId,
    wake: QueuedWake,
    at: number,
    ended: BatchMember,
    inBotRun?: RunId,
  ) {
    const added = yield* sql`
      INSERT OR IGNORE INTO nuko_bot_wakes (
        wake_key, bot_thread_id, text, notification_json, queued_at, sent_at,
        worker_key, subject_key, is_terminal, told_in_run, batch_id
      ) VALUES (
        ${wake.key}, ${botThreadId}, ${inBotRun === undefined ? "" : wake.text},
        ${inBotRun === undefined ? "{}" : encodeNotification(wake.notification)}, ${at}, ${at},
        ${workerKey(ended)}, ${workerKey(ended)}, 1, ${inBotRun ?? null},
        ${inBotRun === undefined ? null : `told:${wake.key}`}
      )
      RETURNING wake_key
    `;
    yield* sql`
      UPDATE nuko_bot_wakes SET sent_at = ${at}, text = '', notification_json = '{}'
      WHERE bot_thread_id = ${botThreadId} AND sent_at IS NULL AND batch_id IS NULL
        AND supersedable = 1 AND subject_key = ${workerKey(ended)}
    `;
    return added.length > 0;
  }),
  forgetTold: Effect.fn("Nuko.forgetToldBotWakes")(function* () {
    const isKept = sql`wake.told_in_run IS NOT NULL AND wake.text <> ''`;
    const known = yield* sql<{ readonly wakeKey: string }>`
      SELECT wake.wake_key AS wakeKey FROM nuko_bot_wakes AS wake
      WHERE ${isKept}
        AND wake.batch_id NOT IN (SELECT batch_id FROM (${untoldBatches(sql, isKept)}))
    `;
    if (known.length === 0) return;
    yield* sql`
      UPDATE nuko_bot_wakes SET text = '', notification_json = '{}'
      WHERE told_in_run IS NOT NULL AND ${sql.in(
        "wake_key",
        known.map(({ wakeKey }) => wakeKey),
      )}
    `;
  }),
  holdTold: (key: string, group: string) =>
    sql`
      UPDATE nuko_bot_wakes SET hold_group = ${group}
      WHERE wake_key = ${key} AND told_in_run IS NOT NULL
    `.pipe(Effect.asVoid),
  sent: (batchId: string, at: number) =>
    sql`UPDATE nuko_bot_wakes SET sent_at = ${at} WHERE batch_id = ${batchId}`.pipe(Effect.asVoid),
  forgetSentExcept: (botThreadId: ThreadId, waitingId: string | undefined) =>
    sql`
      UPDATE nuko_bot_wakes SET text = '', notification_json = '{}'
      WHERE bot_thread_id = ${botThreadId} AND sent_at IS NOT NULL AND text <> ''
        AND batch_id IS NOT ${waitingId ?? null}
        AND COALESCE(batch_id, '') NOT IN (SELECT batch_id FROM (${untoldBatches(sql)}))
    `.pipe(Effect.asVoid),
  toTellAgain: Effect.fn("Nuko.wakesToTellAgain")(function* (now: number) {
    const wakes = yield* sql<{
      readonly botThreadId: ThreadId;
      readonly batchId: string;
      readonly heldRunId: RunId | null;
      readonly tries: number;
      readonly endedAt: string;
      readonly stopped: number;
      readonly resumesAt: string | null;
    }>`
      SELECT wake.bot_thread_id AS botThreadId, untold.batch_id AS batchId,
        untold.held_run_id AS heldRunId, wake.failed_tries AS tries,
        untold.ended_at AS endedAt, untold.stopped AS stopped,
        (
          SELECT json_extract(thread.payload_json, '$.limitRecovery.resetAt')
          FROM orchestration_v2_projection_threads AS thread
          JOIN orchestration_v2_projection_runs AS limited
            ON limited.run_id = json_extract(thread.payload_json, '$.limitRecovery.runId')
          WHERE thread.thread_id = wake.bot_thread_id
            AND json_extract(thread.payload_json, '$.limitRecovery.autoResume') IS 1
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS newer
              WHERE newer.thread_id = limited.thread_id AND newer.ordinal > limited.ordinal
                AND newer.status NOT IN ('queued', 'cancelled')
            )
        ) AS resumesAt
      FROM (${untoldBatches(sql)}) AS untold
      -- CROSS JOIN keeps this order: from every wake ever sent, each one read its Bot's whole run history.
      CROSS JOIN nuko_bot_wakes AS wake ON wake.batch_id = untold.batch_id
      WHERE untold.over = 1 AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS busy
        WHERE busy.thread_id = wake.bot_thread_id AND (
          busy.status IN ('preparing', 'starting', 'running', 'waiting')
          OR (busy.status = 'queued' AND json_extract(busy.payload_json, '$.queueHeld') IS NOT 1)
        )
      )
      GROUP BY untold.batch_id, wake.failed_tries
    `;
    return wakes.filter(({ tries, endedAt, stopped, resumesAt }) => {
      const pause = Math.min(TELL_AGAIN_FIRST_MS * 2 ** tries, TELL_AGAIN_MAX_MS);
      const pauseAfterStop = Math.max(pause, LATER_NOTICE_WAIT_MS);
      const since = Math.max(Date.parse(endedAt), resumesAt === null ? 0 : Date.parse(resumesAt));
      return now >= since + (stopped === 1 ? pauseAfterStop : pause);
    });
  }),
  tellAgain: (batchId: string, tries: number) =>
    sql`
      UPDATE nuko_bot_wakes AS wake SET
        failed_tries = failed_tries + 1, batch_id = NULL, told_in_run = NULL,
        sent_at = CASE WHEN supersedable = 1 AND EXISTS (
          SELECT 1 FROM nuko_bot_wakes AS ended
          WHERE ended.bot_thread_id = wake.bot_thread_id AND ended.is_terminal = 1
            AND ended.subject_key = wake.subject_key AND ended.rowid > wake.rowid
        ) THEN sent_at END
      WHERE batch_id = ${batchId} AND failed_tries = ${tries} AND batch_id IN (
        SELECT batch_id FROM (${untoldBatches(sql)}) WHERE over = 1 AND held_run_id IS NULL
      )
    `.pipe(Effect.asVoid),
  extended: Effect.fn("Nuko.extendedBotWakeBatch")(function* (waitingId: string, batchId: string) {
    const rows = yield* sql<Row>`
      SELECT rowid AS row_id, wake_key, text, notification_json, batch_id, solo, worker_key,
             subject_key, is_terminal, supersedable, origin_run_id, needs_you
      FROM nuko_bot_wakes
      WHERE batch_id IN (${waitingId}, ${batchId})
      ORDER BY queued_at ASC, rowid ASC
    `;
    const waits = rows.filter((row) => row.batch_id === waitingId);
    if (waits.length === 0 || waits.some((row) => row.text === "")) return undefined;
    const extended = combineWakes(filterSupersededRows(rows).map(queued), waitingId);
    return extended.text.length > BATCH_MAX_CHARS ? undefined : extended;
  }),
  delivers: (batchId: string) =>
    sql<Row>`
      SELECT rowid AS row_id, wake_key, text, notification_json, batch_id, solo, worker_key,
             subject_key, is_terminal, supersedable, origin_run_id, needs_you
      FROM nuko_bot_wakes WHERE batch_id = ${batchId} OR join_to = ${batchId}
      ORDER BY queued_at ASC, rowid ASC
    `.pipe(
      Effect.map((rows) =>
        filterSupersededRows(rows).map((row) => ({
          key: row.wake_key,
          worker: row.worker_key ?? null,
        })),
      ),
    ),
  joins: (batchId: string, waitingId: string) =>
    sql`UPDATE nuko_bot_wakes SET join_to = ${waitingId} WHERE batch_id = ${batchId}`.pipe(
      Effect.asVoid,
    ),
  settleJoins: (botThreadId: ThreadId, at: number) =>
    sql`
      UPDATE nuko_bot_wakes SET sent_at = ${at}, batch_id = join_to, join_to = NULL
      WHERE bot_thread_id = ${botThreadId} AND join_to IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM orchestration_command_receipts
          WHERE command_id = ${JOIN_COMMAND_PREFIX} || batch_id AND status = 'accepted'
        )
    `.pipe(
      Effect.andThen(sql`
        UPDATE nuko_bot_wakes SET join_to = NULL
        WHERE bot_thread_id = ${botThreadId} AND join_to IS NOT NULL
      `),
      Effect.asVoid,
    ),
  /** A batch the thread refused goes out again one wake at a time. */
  split: (batchId: string) =>
    sql`
      UPDATE nuko_bot_wakes SET batch_id = NULL, solo = 1
      WHERE batch_id = ${batchId} AND sent_at IS NULL
    `.pipe(Effect.asVoid),

  /** Starts a batch watch; its members, with their held ends, leave any other batch of the Bot. */
  watch: Effect.fn("Nuko.watchBotWakeGroup")(function* (
    botThreadId: ThreadId,
    groupId: string,
    members: ReadonlyArray<BatchMember>,
    at: number,
    /** Workers known to be running now; an earlier end does not make them done. */
    running: ReadonlyArray<BatchMember> = [],
  ) {
    const open = yield* sql<{ group_id: string; members_json: string }>`
      SELECT group_id, members_json FROM nuko_bot_wake_groups WHERE bot_thread_id = ${botThreadId}
    `;
    for (const group of open) {
      const kept = decodeMembers(group.members_json).filter(
        (member) => !members.some((wanted) => sameMember(member, wanted)),
      );
      yield* sql`UPDATE nuko_bot_wake_groups SET members_json = ${encodeMembers(kept)}
        WHERE group_id = ${group.group_id}`;
    }
    // A worker that ended just before the watch began is done already.
    const ended = new Set(
      (yield* sql<{ worker_key: string }>`
        SELECT worker_key FROM nuko_bot_wakes
        WHERE bot_thread_id = ${botThreadId} AND worker_key IS NOT NULL
          AND queued_at >= ${at - ENDED_BEFORE_WATCH_MS}
      `).map((row) => row.worker_key),
    );
    const isRunning = new Set(running.map(workerKey));
    const listed = members.map((member) => ({
      ...member,
      done: !isRunning.has(workerKey(member)) && ended.has(workerKey(member)),
    }));
    const allDone = listed.every((member) => member.done);
    yield* sql`
      UPDATE nuko_bot_wakes SET hold_group = ${allDone ? null : groupId}
      WHERE bot_thread_id = ${botThreadId} AND hold_group IS NOT NULL
        AND ${sql.in("worker_key", members.map(workerKey))}
    `;
    if (allDone) return;
    yield* sql`
      INSERT INTO nuko_bot_wake_groups (group_id, bot_thread_id, members_json, created_at)
      VALUES (${groupId}, ${botThreadId}, ${encodeMembers(listed)}, ${at})
    `;
  }),
  /** The open batch watch a worker's end belongs to, with how many of its workers are not done. */
  groupOf: Effect.fn("Nuko.botWakeGroupOf")(function* (botThreadId: ThreadId, member: BatchMember) {
    const open = yield* sql<{ group_id: string; members_json: string }>`
      SELECT group_id, members_json FROM nuko_bot_wake_groups WHERE bot_thread_id = ${botThreadId}
    `;
    for (const group of open) {
      const members = decodeMembers(group.members_json);
      const found = members.find((candidate) => sameMember(candidate, member));
      if (found === undefined || found.done) continue;
      return { groupId: group.group_id, members };
    }
    return undefined;
  }),
  /** Marks a worker done; returns how many workers of the batch still run. */
  markDone: Effect.fn("Nuko.botWakeGroupDone")(function* (
    groupId: string,
    members: ReadonlyArray<Member>,
    member: BatchMember,
  ) {
    const next = members.map((candidate) =>
      sameMember(candidate, member) ? { ...candidate, done: true } : candidate,
    );
    const remaining = next.filter((candidate) => !candidate.done).length;
    if (remaining === 0) {
      yield* sql`DELETE FROM nuko_bot_wake_groups WHERE group_id = ${groupId}`;
    } else {
      yield* sql`
        UPDATE nuko_bot_wake_groups
        SET members_json = ${encodeMembers(next)}
        WHERE group_id = ${groupId}
      `;
    }
    return remaining;
  }),
  /** Lets a batch's held ends go out; returns how many there were. */
  release: Effect.fn("Nuko.releaseBotWakeGroup")(function* (groupId: string) {
    const held = yield* sql<{ n: number }>`
      SELECT count(*) AS n FROM nuko_bot_wakes WHERE hold_group = ${groupId} AND sent_at IS NULL
    `;
    yield* sql`UPDATE nuko_bot_wakes SET hold_group = NULL WHERE hold_group = ${groupId}`;
    return held[0]?.n ?? 0;
  }),
  releaseWorker: (botThreadId: ThreadId, member: BatchMember) =>
    sql`
      UPDATE nuko_bot_wakes SET hold_group = NULL
      WHERE bot_thread_id = ${botThreadId} AND hold_group IS NOT NULL
        AND worker_key = ${workerKey(member)}
      RETURNING sent_at
    `.pipe(Effect.map((rows) => rows.filter((row) => row.sent_at === null).length)),
  /** Lets every held end of the Bot go out, as a question does. */
  releaseBot: (botThreadId: ThreadId) =>
    sql`
      UPDATE nuko_bot_wakes SET hold_group = NULL
      WHERE bot_thread_id = ${botThreadId} AND hold_group IS NOT NULL
    `.pipe(Effect.asVoid),
  /** The open batch watch a worker belongs to, done or not. */
  groupWith: Effect.fn("Nuko.botWakeGroupWith")(function* (
    botThreadId: ThreadId,
    member: BatchMember,
  ) {
    const open = yield* sql<{ group_id: string; members_json: string }>`
      SELECT group_id, members_json FROM nuko_bot_wake_groups WHERE bot_thread_id = ${botThreadId}
    `;
    return open.find((group) =>
      decodeMembers(group.members_json).some((candidate) => sameMember(candidate, member)),
    )?.group_id;
  }),
  /** Ends every batch watch of the Bot and lets their held ends go out. */
  endGroups: (botThreadId: ThreadId) =>
    sql`DELETE FROM nuko_bot_wake_groups WHERE bot_thread_id = ${botThreadId}`.pipe(
      Effect.andThen(
        sql`UPDATE nuko_bot_wakes SET hold_group = NULL WHERE bot_thread_id = ${botThreadId}`,
      ),
      Effect.asVoid,
    ),
  /**
   * Ends batches in which nobody runs any more, and lets out what no batch holds. A batch that held
   * an end since before `cutoff` lets its held ends go out too, and its watch stays.
   */
  overdue: (cutoff: number) =>
    sql`
      DELETE FROM nuko_bot_wake_groups WHERE NOT EXISTS (
        SELECT 1 FROM json_each(members_json) AS member
        WHERE json_extract(member.value, '$.done') = 0
      )
    `.pipe(
      Effect.andThen(sql`
        UPDATE nuko_bot_wakes SET hold_group = NULL
        WHERE hold_group IS NOT NULL AND (
          hold_group NOT IN (SELECT group_id FROM nuko_bot_wake_groups)
          OR hold_group IN (
            SELECT hold_group FROM nuko_bot_wakes
            WHERE hold_group IS NOT NULL AND sent_at IS NULL AND queued_at <= ${cutoff}
          )
        )
      `),
      Effect.asVoid,
    ),
});
