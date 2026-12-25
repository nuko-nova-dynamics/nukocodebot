import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { StandbyError } from "@t3tools/contracts/nuko/standby";
import { StandbyHandBack, StandbyExchange } from "@t3tools/contracts/nuko/standbyChat";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { handBackContext, handBackEntries } from "./handBackPrompt.ts";

const RecordJson = Schema.fromJsonString(StandbyHandBack);
const encodeRecord = Schema.encodeSync(RecordJson);
const decodeRecord = Schema.decodeSync(RecordJson);
const encodeExchange = Schema.encodeSync(Schema.fromJsonString(StandbyExchange));
const HISTORY_BYTES = 1024 * 1024;

// The database remains authoritative. The index keeps bot turns with no pending import off the SQL path.
const pendingByDatabase = new WeakMap<SqlClient.SqlClient, Map<ThreadId, number>>();
export const hasPendingHandBack = (sql: SqlClient.SqlClient, bot: ThreadId) =>
  pendingByDatabase.get(sql)?.has(bot) === true;

export function acknowledgeStandbyContext(
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  through: number,
) {
  const pending = pendingByDatabase.get(sql);
  const latest = pending?.get(bot);
  if (latest !== undefined && latest <= through) pending?.delete(bot);
}

export const ensureHandBackTables = Effect.fn("Standby.ensureHandBackTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`CREATE TABLE IF NOT EXISTS nuko_standby_hand_backs (
    seq INTEGER PRIMARY KEY, bot TEXT NOT NULL, hand_back_id TEXT NOT NULL,
    record_json TEXT NOT NULL, UNIQUE (bot, hand_back_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_standby_hand_backs_bot
    ON nuko_standby_hand_backs(bot, seq)`;
  yield* sql`CREATE TABLE IF NOT EXISTS nuko_standby_history_parts (
    seq INTEGER PRIMARY KEY, bot TEXT NOT NULL, quoted TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_standby_history_parts_bot
    ON nuko_standby_history_parts(bot, seq)`;
  yield* sql`CREATE TABLE IF NOT EXISTS nuko_standby_received_context (
    bot TEXT PRIMARY KEY, through INTEGER NOT NULL
  )`;
  yield* sql`DROP TRIGGER IF EXISTS nuko_standby_record_receipt`;
  if (pendingByDatabase.has(sql)) return;
  const pending = yield* sql<{ bot: ThreadId; latest: number }>`
    SELECT history.bot, max(history.seq) AS latest FROM nuko_standby_history_parts AS history
    LEFT JOIN nuko_standby_received_context AS receipt ON receipt.bot=history.bot
    WHERE history.seq>coalesce(receipt.through,0) GROUP BY history.bot
  `;
  pendingByDatabase.set(sql, new Map(pending.map(({ bot, latest }) => [bot, latest])));
});

/** Called while applying the same transaction as the successful, fenced terminal event. */
export const recordStandbyReceipt = (
  sql: SqlClient.SqlClient,
  run: Pick<OrchestrationV2Run, "status" | "threadId" | "nukoStandbyThrough">,
) =>
  run.status !== "completed" || run.nukoStandbyThrough === undefined
    ? Effect.void
    : sql`INSERT INTO nuko_standby_received_context(bot,through)
      VALUES (${run.threadId},${run.nukoStandbyThrough})
      ON CONFLICT(bot) DO UPDATE SET through=max(through,excluded.through)`.pipe(Effect.asVoid);

export const importHandBack = Effect.fn("Standby.importHandBack")(function* (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  record: StandbyHandBack,
) {
  const json = encodeRecord(record);
  if (Buffer.byteLength(json) > HISTORY_BYTES)
    return yield* new StandbyError({ message: "The standby chat record exceeds 1 MiB." });
  const latest = yield* sql.withTransaction(
    Effect.gen(function* () {
      const inserted = yield* sql`INSERT INTO nuko_standby_hand_backs(bot,hand_back_id,record_json)
      VALUES(${bot},${record.handBackId},${json}) ON CONFLICT(bot,hand_back_id) DO NOTHING RETURNING seq`;
      if (!inserted.length) {
        const [match] = yield* sql`SELECT 1 FROM nuko_standby_hand_backs
        WHERE bot=${bot} AND hand_back_id=${record.handBackId} AND record_json=${json}`;
        if (!match)
          return yield* new StandbyError({
            message: "Home already received a different record for this hand-back.",
          });
        return undefined;
      }
      const quoted = Array.from(handBackEntries(record), (entry) => ({ bot, quoted: entry }));
      let through = 0;
      for (const chunk of Arr.chunksOf(quoted, 128)) {
        const parts = yield* sql<{ seq: number }>`
          INSERT INTO nuko_standby_history_parts ${sql.insert(chunk)} RETURNING seq
        `;
        through = Math.max(through, ...parts.map(({ seq }) => seq));
      }
      return through;
    }),
  );
  if (latest !== undefined) {
    const pending = pendingByDatabase.get(sql);
    pending?.set(bot, Math.max(pending.get(bot) ?? 0, latest));
  }
}, Effect.uninterruptible);

export const readHandBackHistory = Effect.fn("Standby.readHandBackHistory")(function* (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
) {
  let before = Number.MAX_SAFE_INTEGER;
  let remaining = HISTORY_BYTES - 2;
  const exchanges: StandbyExchange[] = [];
  while (remaining > 0) {
    const rows = yield* sql<{ seq: number; record_json: string }>`
      WITH candidates AS (
        SELECT seq, octet_length(record_json) AS bytes FROM nuko_standby_hand_backs
        WHERE bot=${bot} AND seq<${before} ORDER BY seq DESC LIMIT 32
      ), sized AS (
        SELECT seq, sum(bytes) OVER (ORDER BY seq DESC) - bytes AS preceding FROM candidates
      )
      SELECT h.seq,h.record_json FROM sized JOIN nuko_standby_hand_backs AS h USING(seq)
      WHERE sized.preceding<${remaining} ORDER BY h.seq DESC
    `.pipe(NodeSqliteClient.readOnly);
    if (!rows.length) break;
    for (const row of rows) {
      before = row.seq;
      const record = decodeRecord(row.record_json);
      for (let i = record.exchanges.length - 1; i >= 0; i--) {
        const exchange = record.exchanges[i]!;
        remaining -= Buffer.byteLength(encodeExchange(exchange)) + 1;
        if (remaining < 0) break;
        exchanges.push(exchange);
      }
      if (remaining <= 0) break;
    }
  }
  return exchanges.reverse();
});

const historyRowsAfter = (sql: SqlClient.SqlClient, bot: ThreadId, through: number) =>
  sql<{ seq: number; quoted: string }>`SELECT seq,quoted FROM nuko_standby_history_parts
    WHERE bot=${bot} AND seq>${through} ORDER BY seq LIMIT 64`.pipe(NodeSqliteClient.readOnly);

function fitHistory(
  rows: readonly { seq: number; quoted: string }[],
  through: number,
  room: number,
) {
  const entries: string[] = [];
  for (const row of rows) {
    const bytes = Buffer.byteLength(row.quoted) + 1;
    if (bytes > room) break;
    entries.push(row.quoted);
    room -= bytes;
    through = row.seq;
  }
  return { entries, through };
}

export const readHandBackBatch = Effect.fn("Standby.readHandBackBatch")(function* (
  sql: SqlClient.SqlClient,
  bot: ThreadId,
  through: number,
  room: number,
) {
  return fitHistory(yield* historyRowsAfter(sql, bot, through), through, room);
});

export const readHandBackPrompt = Effect.fn("Standby.readHandBackPrompt")(
  function* <E>(
    sql: SqlClient.SqlClient,
    bot: ThreadId,
    userText: string,
    context: readonly string[],
    budget: Effect.Effect<number, E>,
  ) {
    const pending = pendingByDatabase.get(sql);
    const version = pending?.get(bot);
    if (version === undefined) return undefined;
    const [last] = yield* sql<{
      through: number;
    }>`SELECT through FROM nuko_standby_received_context WHERE bot=${bot}`.pipe(
      NodeSqliteClient.readOnly,
    );
    const through = last?.through ?? 0;
    const rows = yield* historyRowsAfter(sql, bot, through);
    if (!rows.length) {
      if (pending?.get(bot) === version) pending.delete(bot);
      return undefined;
    }
    // Computing the model's remaining window can read the native chat history. Wait until there is imported text.
    const room = Math.min(
      16_000,
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS - userText.length,
      yield* budget,
    );
    const batch = fitHistory(
      rows,
      through,
      context.reduce((left, text) => left - Buffer.byteLength(text), room - 320),
    );
    if (!batch.entries.length) return undefined;
    return { context: handBackContext(batch.entries), through: batch.through };
  },
  (effect, _sql, threadId) =>
    effect.pipe(
      Effect.catch(() =>
        Effect.logWarning("Could not read local standby chat history", { threadId }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
);
