import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const ensurePassedOnTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_passed_on_words (
    bot_thread_id TEXT NOT NULL,
    worker_thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (bot_thread_id, worker_thread_id, message_id)
  )
`;

const SENT_SOMETHING = "";
const ORDER = "order:";

export const savePassedOn = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  messageIds: ReadonlyArray<MessageId>,
) => {
  const rows = Arr.map([SENT_SOMETHING, ...messageIds] as const, (messageId) => ({
    bot_thread_id: botThreadId,
    worker_thread_id: workerThreadId,
    message_id: messageId,
  }));
  return sql`INSERT OR IGNORE INTO nuko_passed_on_words ${sql.insert(rows)}`.pipe(Effect.asVoid);
};

export const saveOrders = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  order: string,
  workersBehind: ReadonlyArray<string>,
) => {
  const inherited =
    workersBehind.length === 0
      ? sql``
      : sql`
          UNION SELECT behind.message_id FROM nuko_passed_on_words AS behind
          JOIN nuko_passed_on_words AS same
            ON same.bot_thread_id = behind.bot_thread_id
              AND same.worker_thread_id = behind.worker_thread_id
          WHERE behind.bot_thread_id = ${botThreadId}
            AND ${sql.in("behind.worker_thread_id", workersBehind)}
            AND substr(behind.message_id, 1, ${ORDER.length}) = ${ORDER}
            AND same.message_id = ${`${ORDER}${order}`}
        `;
  return sql`
    INSERT OR IGNORE INTO nuko_passed_on_words (bot_thread_id, worker_thread_id, message_id)
    SELECT ${botThreadId}, ${workerThreadId}, orders.message_id FROM (
      SELECT ${`${ORDER}${order}`} AS message_id
      UNION SELECT ${ORDER} || message.run_id FROM nuko_passed_on_words AS passed
      JOIN orchestration_v2_projection_messages AS message
        ON message.message_id = passed.message_id
      WHERE passed.bot_thread_id = ${botThreadId} AND passed.worker_thread_id = ${workerThreadId}
        AND message.run_id IS NOT NULL
      ${inherited}
    ) AS orders
  `.pipe(Effect.asVoid);
};

export const inheritOrders = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  workersBehind: ReadonlyArray<string>,
) =>
  workersBehind.length === 0
    ? Effect.void
    : sql`
        INSERT OR IGNORE INTO nuko_passed_on_words (bot_thread_id, worker_thread_id, message_id)
        SELECT DISTINCT bot_thread_id, ${workerThreadId}, message_id FROM nuko_passed_on_words
        WHERE bot_thread_id = ${botThreadId} AND ${sql.in("worker_thread_id", workersBehind)}
          AND substr(message_id, 1, ${ORDER.length}) = ${ORDER}
      `.pipe(Effect.asVoid);

export const isOrderCarriedBy = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadIds: ReadonlyArray<string>,
  order: string,
) =>
  workerThreadIds.length === 0
    ? Effect.succeed(false)
    : sql`
        SELECT 1 FROM nuko_passed_on_words
        WHERE bot_thread_id = ${botThreadId} AND ${sql.in("worker_thread_id", workerThreadIds)}
          AND message_id = ${`${ORDER}${order}`}
        LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0));

export const carriersOfTheSameOrders = (
  sql: SqlClient.SqlClient,
  workerThreadIds: ReadonlyArray<string>,
) =>
  workerThreadIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly worker: string }>`
        SELECT DISTINCT other.worker_thread_id AS worker
        FROM nuko_passed_on_words AS own
        JOIN nuko_passed_on_words AS other
          ON other.bot_thread_id = own.bot_thread_id AND other.message_id = own.message_id
        WHERE ${sql.in("own.worker_thread_id", workerThreadIds)}
          AND substr(own.message_id, 1, ${ORDER.length}) = ${ORDER}
      `.pipe(Effect.map((rows) => rows.map(({ worker }) => worker)));

export const textsPassedTo = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
) =>
  sql<{ readonly text: string }>`
    SELECT json_extract(message.payload_json, '$.text') AS text
    FROM nuko_passed_on_words AS passed
    JOIN orchestration_v2_projection_messages AS message
      ON message.message_id = passed.message_id
    WHERE passed.bot_thread_id = ${botThreadId} AND passed.worker_thread_id = ${workerThreadId}
  `.pipe(Effect.map((rows) => rows.map(({ text }) => text)));

export const readPassedOn = (sql: SqlClient.SqlClient, workerThreadIds: ReadonlyArray<string>) =>
  workerThreadIds.length === 0
    ? Effect.succeed(new Map<string, ReadonlySet<string>>())
    : sql<{ readonly bot_thread_id: string; readonly message_id: string }>`
        SELECT bot_thread_id, message_id FROM nuko_passed_on_words
        WHERE ${sql.in("worker_thread_id", workerThreadIds)}
      `.pipe(
        Effect.map((rows) => {
          const byBot = new Map<string, Set<string>>();
          for (const { bot_thread_id: bot, message_id: id } of rows) {
            const ids = byBot.get(bot) ?? new Set();
            byBot.set(bot, id === SENT_SOMETHING || id.startsWith(ORDER) ? ids : ids.add(id));
          }
          return byBot as ReadonlyMap<string, ReadonlySet<string>>;
        }),
      );

export const botsThatWroteTo = (sql: SqlClient.SqlClient, workerThreadIds: ReadonlyArray<string>) =>
  workerThreadIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly bot: string | null; readonly environment: string | null }>`
        SELECT DISTINCT json_extract(payload_json, '$.senderThreadId') AS bot,
          json_extract(payload_json, '$.linkedSender.environmentId') AS environment
        FROM orchestration_v2_projection_messages
        WHERE ${sql.in("thread_id", workerThreadIds)} AND role = 'user'
          AND json_extract(payload_json, '$.nukoBotTurn') IS NOT NULL
      `;
