import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { FROM_THE_OWNER } from "./ownerTexts.ts";

export const ensurePassedOnTable = Effect.fn("NukoConstitution.ensurePassedOnTable")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_passed_on_words (
      bot_thread_id TEXT NOT NULL,
      worker_thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (bot_thread_id, worker_thread_id, message_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_passed_on_words_message_idx
    ON nuko_passed_on_words (message_id, worker_thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS nuko_passed_on_words_worker_idx
    ON nuko_passed_on_words (worker_thread_id, bot_thread_id, message_id)
  `;
});

const SENT_SOMETHING = "";
const CARRIED = "carried:";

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

export const saveCarried = (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  workerThreadId: ThreadId,
  orderRunId: string | undefined,
  workersBehind: ReadonlyArray<string>,
) => {
  const taken =
    workersBehind.length === 0
      ? sql``
      : sql`
          UNION SELECT CASE WHEN substr(message_id, 1, ${CARRIED.length}) = ${CARRIED}
            THEN message_id ELSE ${CARRIED} || message_id END
          FROM nuko_passed_on_words
          WHERE ${sql.in("worker_thread_id", workersBehind)} AND message_id <> ${SENT_SOMETHING}
        `;
  return sql`
    INSERT OR IGNORE INTO nuko_passed_on_words (bot_thread_id, worker_thread_id, message_id)
    SELECT ${botThreadId}, ${workerThreadId}, carried.message_id FROM (
      SELECT ${CARRIED} || message_id AS message_id FROM orchestration_v2_projection_messages
      WHERE thread_id = ${botThreadId} AND run_id = ${orderRunId ?? null}
        AND ${sql.literal(FROM_THE_OWNER)}
      ${taken}
    ) AS carried
  `.pipe(Effect.asVoid);
};

export const carriersOf = (sql: SqlClient.SqlClient, messageIds: ReadonlyArray<string>) =>
  messageIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly worker: string }>`
        SELECT DISTINCT worker_thread_id AS worker FROM nuko_passed_on_words
        WHERE ${sql.in(
          "message_id",
          messageIds.flatMap((id) => [id, `${CARRIED}${id}`]),
        )}
      `.pipe(Effect.map((rows) => rows.map(({ worker }) => worker)));

export const messagesGivenTo = (sql: SqlClient.SqlClient, workerThreadIds: ReadonlyArray<string>) =>
  workerThreadIds.length === 0
    ? Effect.succeed([])
    : sql<{ readonly id: string }>`
        SELECT DISTINCT message_id AS id FROM nuko_passed_on_words
        WHERE ${sql.in("worker_thread_id", workerThreadIds)} AND message_id <> ${SENT_SOMETHING}
      `.pipe(
        Effect.map((rows) =>
          rows.map(({ id }) => (id.startsWith(CARRIED) ? id.slice(CARRIED.length) : id)),
        ),
      );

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
            byBot.set(bot, id === SENT_SOMETHING || id.startsWith(CARRIED) ? ids : ids.add(id));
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
