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

export const saveOrder = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  order: string,
) =>
  sql`
    INSERT OR IGNORE INTO nuko_passed_on_words (bot_thread_id, worker_thread_id, message_id)
    VALUES (${botThreadId}, ${workerThreadId}, ${`${ORDER}${order}`})
  `.pipe(Effect.asVoid);

export const carriersOf = (
  sql: SqlClient.SqlClient,
  botThreadIds: ReadonlyArray<string>,
  orders: ReadonlyArray<string | undefined>,
) => {
  const keys = orders.flatMap((order) => (order === undefined ? [] : [`${ORDER}${order}`]));
  return keys.length === 0
    ? Effect.succeed([])
    : sql<{ readonly worker: string }>`
        SELECT DISTINCT worker_thread_id AS worker FROM nuko_passed_on_words
        WHERE ${sql.in("bot_thread_id", botThreadIds)} AND ${sql.in("message_id", keys)}
      `.pipe(Effect.map((rows) => rows.map(({ worker }) => worker)));
};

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
