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

export const savePassedOn = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  messageIds: ReadonlyArray<MessageId>,
) => {
  const rows = messageIds.map((messageId): Record<string, unknown> => ({
    bot_thread_id: botThreadId,
    worker_thread_id: workerThreadId,
    message_id: messageId,
  }));
  return Arr.isReadonlyArrayNonEmpty(rows)
    ? sql`INSERT OR IGNORE INTO nuko_passed_on_words ${sql.insert(rows)}`.pipe(Effect.asVoid)
    : Effect.void;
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
          for (const { bot_thread_id: bot, message_id: id } of rows)
            byBot.set(bot, (byBot.get(bot) ?? new Set()).add(id));
          return byBot as ReadonlyMap<string, ReadonlySet<string>>;
        }),
      );
