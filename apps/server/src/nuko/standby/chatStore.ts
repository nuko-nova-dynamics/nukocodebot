import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { StandbyExchange } from "@t3tools/contracts/nuko/standbyChat";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { Enrollment } from "./peerCopy.ts";

const ExchangeJson = Schema.fromJsonString(StandbyExchange);
const decode = Schema.decodeEffect(ExchangeJson);
const encode = Schema.encodeEffect(ExchangeJson);

export const ensureChatTables = Effect.fn("StandbyChat.ensureTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_chat (
      enrollment_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      hand_back_id TEXT NOT NULL,
      home_revision INTEGER NOT NULL,
      local_thread_id TEXT NOT NULL,
      status TEXT NOT NULL,
      sealed INTEGER NOT NULL DEFAULT 0,
      received_at TEXT NOT NULL,
      exchange_json TEXT NOT NULL,
      PRIMARY KEY (enrollment_id, message_id)
    )
  `;
  yield* sql`DROP INDEX IF EXISTS nuko_standby_chat_enrollment`;
  yield* sql`CREATE TABLE IF NOT EXISTS nuko_standby_chat_retiring (enrollment_id TEXT PRIMARY KEY)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_chat_protocol (
      enrollment_id TEXT PRIMARY KEY
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_standby_chat_returned (
      enrollment_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (enrollment_id, message_id)
    )
  `;
  yield* sql`CREATE TABLE IF NOT EXISTS nuko_standby_chat_returned_owners (
    enrollment_id TEXT PRIMARY KEY, home TEXT NOT NULL, bot TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS nuko_standby_chat_returned_owners_bot
    ON nuko_standby_chat_returned_owners (home, bot)`;
  yield* sql`INSERT OR IGNORE INTO nuko_standby_chat_returned_owners (enrollment_id, home, bot)
    SELECT DISTINCT copy.enrollment_id, copy.home, copy.bot
    FROM nuko_standby_chat_returned AS returned JOIN nuko_standby_copy AS copy USING (enrollment_id)`;
});

export const saveChatSupport = (
  sql: SqlClient.SqlClient,
  enrollmentId: string,
  supported: boolean,
) =>
  supported
    ? sql`INSERT OR IGNORE INTO nuko_standby_chat_protocol (enrollment_id) VALUES (${enrollmentId})`
    : sql`DELETE FROM nuko_standby_chat_protocol WHERE enrollment_id = ${enrollmentId}`;

interface JournalRow {
  readonly hand_back_id: string;
  readonly local_thread_id: string;
  readonly home_revision: number;
  readonly exchange_json: string;
  readonly sealed: number;
}

export const readJournal = Effect.fn("StandbyChat.readJournal")(function* (
  sql: SqlClient.SqlClient,
  enrollmentId: string,
) {
  const rows = yield* sql<JournalRow>`
    SELECT hand_back_id, home_revision, local_thread_id, sealed, exchange_json FROM nuko_standby_chat
    WHERE enrollment_id = ${enrollmentId} ORDER BY rowid
  `;
  return yield* Effect.forEach(rows, (row) =>
    decode(row.exchange_json).pipe(
      Effect.map((exchange) => ({
        handBackId: row.hand_back_id,
        homeRevision: row.home_revision,
        localThreadId: row.local_thread_id,
        sealed: row.sealed !== 0,
        exchange,
      })),
    ),
  );
});

export const wasReturned = Effect.fn("StandbyChat.wasReturned")(function* (
  sql: SqlClient.SqlClient,
  pair: Enrollment,
  messageId: MessageId,
) {
  const [row] = yield* sql<{ readonly acknowledged: number }>`
    SELECT 1 AS acknowledged FROM nuko_standby_chat_returned AS receipt
    JOIN nuko_standby_chat_returned_owners AS owner USING (enrollment_id)
    WHERE owner.home = ${pair.home} AND owner.bot = ${pair.bot} AND receipt.message_id = ${messageId}
    LIMIT 1
  `;
  return row !== undefined;
});

export const addExchange = Effect.fn("StandbyChat.addExchange")(function* (
  sql: SqlClient.SqlClient,
  enrollmentId: string,
  handBackId: string,
  homeRevision: number,
  localThreadId: string,
  exchange: StandbyExchange,
) {
  const json = yield* encode(exchange);
  yield* sql`
    INSERT INTO nuko_standby_chat
      (enrollment_id, message_id, hand_back_id, home_revision, local_thread_id, status, received_at, exchange_json)
    VALUES (${enrollmentId}, ${exchange.messageId}, ${handBackId}, ${homeRevision}, ${localThreadId},
      ${exchange.status}, ${exchange.receivedAt}, ${json})
  `;
});

export const finishExchange = Effect.fn("StandbyChat.finishExchange")(function* (
  sql: SqlClient.SqlClient,
  enrollmentId: string,
  exchange: StandbyExchange,
) {
  const json = yield* encode(exchange);
  yield* sql`
    UPDATE nuko_standby_chat SET exchange_json = ${json}, status = ${exchange.status}
    WHERE enrollment_id = ${enrollmentId} AND message_id = ${exchange.messageId}
      AND status = 'pending'
  `;
});

export const interruptPendingExchanges = Effect.fn("StandbyChat.interruptPending")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    UPDATE nuko_standby_chat
    SET exchange_json = json_set(exchange_json, '$.status', 'interrupted'), status = 'interrupted'
    WHERE status = 'pending'
  `;
});

export const sealOpenJournal = (sql: SqlClient.SqlClient, enrollmentId: string) =>
  sql`UPDATE nuko_standby_chat SET sealed = 1 WHERE enrollment_id = ${enrollmentId} AND sealed = 0`;

export const clearReturnedJournal = Effect.fn("StandbyChat.clearReturned")(function* (
  sql: SqlClient.SqlClient,
  pair: Enrollment,
  handBackId: string,
) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT OR IGNORE INTO nuko_standby_chat_returned_owners (enrollment_id, home, bot)
        VALUES (${pair.enrollmentId}, ${pair.home}, ${pair.bot})`;
      yield* sql`
      INSERT OR IGNORE INTO nuko_standby_chat_returned (enrollment_id, message_id)
      SELECT enrollment_id, message_id FROM nuko_standby_chat
      WHERE enrollment_id = ${pair.enrollmentId} AND hand_back_id = ${handBackId}
    `;
      yield* sql`
      DELETE FROM nuko_standby_chat
      WHERE enrollment_id = ${pair.enrollmentId} AND hand_back_id = ${handBackId}
    `;
    }),
  );
});
