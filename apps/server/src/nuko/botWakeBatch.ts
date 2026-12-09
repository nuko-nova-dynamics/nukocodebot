import type { EnvironmentId, OrchestrationV2Notification, ThreadId } from "@t3tools/contracts";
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

/**
 * A batch watch holds its workers' ends this long after the first one at most, so the Bot hears
 * before open work's ten-minute reminder about an unreported end.
 */
export const BATCH_WATCH_HOLD_MS = 9 * 60_000;

// Well under the 120,000 characters a dispatched message may carry.
const BATCH_MAX_CHARS = 100_000;

export const ensureBotWakeBatch = (sql: SqlClient) =>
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
      supersedable INTEGER NOT NULL DEFAULT 0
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
        created_at INTEGER NOT NULL,
        held_since INTEGER
      )
    `),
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
}

export interface WakeBatch {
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
function combineWakes(wakes: ReadonlyArray<QueuedWake>, id: string): WakeBatch {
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
}

/**
 * Drops explicitly supersedable (progress/stall) wakes that strictly predate a terminal end wake
 * for the same worker in the same batch. Non-supersedable wakes (e.g. `verifyEffect`, questions)
 * and any wake queued after the end are always preserved.
 */
const filterSupersededRows = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => {
  const latestTerminalRowIdBySubject = new Map<string, number>();
  for (const row of rows) {
    const isTerminal = (row.is_terminal ?? 0) === 1 || row.worker_key != null;
    if (!isTerminal) continue;
    const subject = row.subject_key ?? row.worker_key ?? null;
    if (subject === null) continue;
    const prev = latestTerminalRowIdBySubject.get(subject);
    if (prev === undefined || row.row_id > prev) {
      latestTerminalRowIdBySubject.set(subject, row.row_id);
    }
  }
  if (latestTerminalRowIdBySubject.size === 0) return rows;
  const kept = rows.filter((row) => {
    if ((row.supersedable ?? 0) !== 1) return true;
    const isTerminal = (row.is_terminal ?? 0) === 1 || row.worker_key != null;
    if (isTerminal) return true;
    const subject = row.subject_key ?? row.worker_key ?? null;
    if (subject === null) return true;
    const terminalRowId = latestTerminalRowIdBySubject.get(subject);
    return terminalRowId === undefined || row.row_id >= terminalRowId;
  });
  return kept.length > 0 ? kept : rows;
};

const queued = (row: Row): QueuedWake => ({
  key: row.wake_key,
  text: row.text,
  notification: decodeNotification(row.notification_json) as OrchestrationV2Notification,
});

const sameMember = (left: Member, right: BatchMember) =>
  left.environmentId === right.environmentId && left.threadId === right.threadId;

const workerKey = (member: BatchMember) => JSON.stringify([member.environmentId, member.threadId]);

/** A worker whose end was queued this recently, before its batch watch began, counts as done. */
const ENDED_BEFORE_WATCH_MS = 10 * 60_000;

/**
 * Wakes are written before they are sent, so a restart sends what a window still held. A batch is
 * named on its rows before it is sent: a send that a crash cut short is sent again under that id.
 * Sent rows keep their key, without their text, so a source that repeats a wake never sends it
 * twice.
 */
export const makeBotWakeBatch = (sql: SqlClient) => ({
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
  ) => {
    const resolvedWorkerKey = ended === undefined ? null : workerKey(ended);
    const resolvedSubjectKey = subject !== undefined ? workerKey(subject) : resolvedWorkerKey;
    const isTerminal = ended !== undefined ? 1 : 0;
    const canSupersede = supersedable && isTerminal === 0 ? 1 : 0;
    return sql`
      INSERT OR IGNORE INTO nuko_bot_wakes
        (wake_key, bot_thread_id, text, notification_json, queued_at, hold_group, worker_key, subject_key, is_terminal, supersedable)
      VALUES (${wake.key}, ${botThreadId}, ${wake.text}, ${encodeNotification(wake.notification)},
        ${at}, ${holdGroup ?? null}, ${resolvedWorkerKey}, ${resolvedSubjectKey}, ${isTerminal}, ${canSupersede})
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
             subject_key, is_terminal, supersedable
      FROM nuko_bot_wakes
      WHERE bot_thread_id = ${botThreadId} AND sent_at IS NULL AND hold_group IS NULL
      ORDER BY queued_at ASC, rowid ASC
    `).filter((row) => !skip.has(row.wake_key));
    const first = rows[0];
    if (first === undefined) return undefined;
    if (first.batch_id !== null) {
      const namedRows = rows.filter((row) => row.batch_id === first.batch_id);
      const shown = filterSupersededRows(namedRows);
      const supersededCount = Math.max(0, namedRows.length - shown.length);
      const coalescedCount = Math.max(0, shown.length - 1);
      return {
        ...combineWakes(shown.map(queued), first.batch_id),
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
  sent: (batchId: string, at: number) =>
    sql`
      UPDATE nuko_bot_wakes SET sent_at = ${at}, text = '', notification_json = '{}'
      WHERE batch_id = ${batchId}
    `.pipe(Effect.asVoid),
  /** A batch the thread refused goes out again one wake at a time. */
  split: (batchId: string) =>
    sql`
      UPDATE nuko_bot_wakes SET batch_id = NULL, solo = 1
      WHERE batch_id = ${batchId} AND sent_at IS NULL
    `.pipe(Effect.asVoid),

  /** Starts a batch watch; its members leave any other open batch of the Bot. */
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
    if (listed.every((member) => member.done)) return;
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
    at: number,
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
        SET members_json = ${encodeMembers(next)}, held_since = COALESCE(held_since, ${at})
        WHERE group_id = ${groupId}
      `;
    }
    return remaining;
  }),
  /** Lets a batch's held ends go out; returns how many there were. */
  release: Effect.fn("Nuko.releaseBotWakeGroup")(function* (groupId: string) {
    const held = yield* sql<{ n: number }>`
      SELECT count(*) AS n FROM nuko_bot_wakes WHERE hold_group = ${groupId}
    `;
    yield* sql`UPDATE nuko_bot_wakes SET hold_group = NULL WHERE hold_group = ${groupId}`;
    return held[0]?.n ?? 0;
  }),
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
  /** Batches holding an end since before `cutoff`: their held ends go out, the watch stays. */
  overdue: Effect.fn("Nuko.overdueBotWakeGroups")(function* (cutoff: number) {
    // Ends held for a batch that no longer exists go out too.
    yield* sql`
      UPDATE nuko_bot_wakes SET hold_group = NULL
      WHERE hold_group IS NOT NULL
        AND hold_group NOT IN (SELECT group_id FROM nuko_bot_wake_groups)
    `;
    const rows = yield* sql<{ group_id: string }>`
      SELECT group_id FROM nuko_bot_wake_groups WHERE held_since IS NOT NULL AND held_since <= ${cutoff}
    `;
    for (const row of rows) {
      yield* sql`UPDATE nuko_bot_wakes SET hold_group = NULL WHERE hold_group = ${row.group_id}`;
      yield* sql`UPDATE nuko_bot_wake_groups SET held_since = NULL WHERE group_id = ${row.group_id}`;
    }
  }),
});
