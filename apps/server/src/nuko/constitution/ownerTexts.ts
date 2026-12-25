import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const OWNER_MESSAGES_INDEX = "nuko_owner_messages_idx";

export const FROM_THE_OWNER =
  "role = 'user' AND json_valid(payload_json) AND json_extract(payload_json, '$.createdBy') = 'user'";

export const ensureOwnerMessagesIndex = (sql: SqlClient.SqlClient) => sql`
  CREATE INDEX IF NOT EXISTS nuko_owner_messages_idx
  ON orchestration_v2_projection_messages(thread_id, created_at)
  WHERE ${sql.literal(FROM_THE_OWNER)}
`;

export const readBotWordsBefore = (
  sql: SqlClient.SqlClient,
  messageIds: ReadonlyArray<MessageId>,
) =>
  messageIds.length === 0
    ? Effect.succeed(new Map<MessageId, string>())
    : sql<{ readonly id: MessageId; readonly before: string | null }>`
        SELECT owner.message_id AS id, (
          SELECT json_extract(bot.payload_json, '$.text')
          FROM orchestration_v2_projection_messages AS bot
          WHERE bot.thread_id = owner.thread_id AND bot.role = 'assistant'
            AND bot.created_at < owner.created_at
          ORDER BY bot.created_at DESC, bot.message_id DESC LIMIT 1
        ) AS before
        FROM orchestration_v2_projection_messages AS owner
        WHERE ${sql.in("owner.message_id", messageIds)}
      `.pipe(
        Effect.map(
          (rows) =>
            new Map(rows.flatMap(({ id, before }) => (before === null ? [] : [[id, before]]))),
        ),
      );

export const readOwnerTexts = (sql: SqlClient.SqlClient, botThreadId: ThreadId, before: number) =>
  sql<{ readonly id: MessageId; readonly text: string; readonly created_at: string }>`
    SELECT message_id AS id, json_extract(payload_json, '$.text') AS text, created_at
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${botThreadId} AND ${sql.literal(FROM_THE_OWNER)}
      AND created_at < ${DateTime.formatIso(DateTime.makeUnsafe(before))}
  `.pipe(
    Effect.map((rows) =>
      rows.map(({ id, text, created_at }) => ({ id, text, sentAtMs: Date.parse(created_at) })),
    ),
  );
