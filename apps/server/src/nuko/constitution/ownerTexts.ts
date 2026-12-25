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

export const ownerMessagesAmong = (
  sql: SqlClient.SqlClient,
  messageIds: ReadonlyArray<string>,
  botThreadIds: ReadonlyArray<string>,
  sinceMs: number,
) =>
  messageIds.length === 0 || !Number.isFinite(sinceMs)
    ? Effect.succeed([])
    : sql<{ readonly id: string }>`
        SELECT message_id AS id FROM orchestration_v2_projection_messages
        WHERE ${sql.in("message_id", messageIds)} AND ${sql.in("thread_id", botThreadIds)}
          AND ${sql.literal(FROM_THE_OWNER)}
          AND created_at >= ${DateTime.formatIso(DateTime.makeUnsafe(sinceMs))}
      `.pipe(Effect.map((rows) => rows.map(({ id }) => id)));

export const readBotWordsBefore = Effect.fn("NukoOwnerTexts.readBotWordsBefore")(function* (
  sql: SqlClient.SqlClient,
  messageIds: ReadonlyArray<MessageId>,
  isPrivate: (message: { readonly id: MessageId; readonly text: string }) => boolean,
) {
  if (messageIds.length === 0) return new Map<MessageId, string>();
  const found = yield* sql<{
    readonly before: MessageId;
    readonly id: MessageId;
    readonly run: string | null;
    readonly text: string;
    readonly continues: string | null;
  }>`
    SELECT owner.message_id AS before, bot.message_id AS id, bot.run_id AS run,
      json_extract(bot.payload_json, '$.text') AS text,
      (SELECT coalesce(json_extract(run.payload_json, '$.restartContinuationOfRunId'),
          json_extract(run.payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(run.payload_json, '$.manualContinuationOfRunId'))
        FROM orchestration_v2_projection_runs AS run WHERE run.run_id = bot.run_id) AS continues
    FROM orchestration_v2_projection_messages AS owner
    JOIN orchestration_v2_projection_messages AS bot ON bot.message_id = (
      SELECT message_id FROM orchestration_v2_projection_messages AS earlier
      WHERE earlier.thread_id = owner.thread_id AND earlier.role = 'assistant'
        AND earlier.created_at < owner.created_at
      ORDER BY earlier.created_at DESC, earlier.message_id DESC LIMIT 1
    )
    WHERE ${sql.in("owner.message_id", messageIds)}
  `;
  const runs = [...new Set(found.flatMap(({ run }) => run ?? []))];
  const asked =
    runs.length === 0
      ? []
      : yield* sql<{ readonly id: MessageId; readonly run: string; readonly text: string }>`
          SELECT message_id AS id, run_id AS run, json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_messages
          WHERE ${sql.in("run_id", runs)} AND role = 'user'
        `;
  const privateRuns = new Set(asked.filter(isPrivate).map(({ run }) => run));
  return new Map(
    found.flatMap((one) =>
      isPrivate(one) || one.continues !== null || (one.run !== null && privateRuns.has(one.run))
        ? []
        : [[one.before, one.text] as const],
    ),
  );
});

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
