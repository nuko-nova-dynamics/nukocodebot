import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const UNDECIDED_MESSAGES_TABLE = "nuko_undecided_messages";

export const ensureUndecidedMessages = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS nuko_undecided_messages (
    message_id TEXT PRIMARY KEY,
    was_seen INTEGER NOT NULL
  ) WITHOUT ROWID
`;

export const leaveUndecided = (
  sql: SqlClient.SqlClient,
  messageIds: ReadonlyArray<string>,
  wasSeen: boolean,
) =>
  Effect.forEach(
    messageIds,
    (id) => sql`
      INSERT OR IGNORE INTO nuko_undecided_messages (message_id, was_seen)
      VALUES (${id}, ${wasSeen ? 1 : 0})
    `,
    { discard: true },
  );

export const wasLeftUndecided = (message: string) => `EXISTS (
  SELECT 1 FROM ${UNDECIDED_MESSAGES_TABLE} undecided
  WHERE undecided.message_id = ${message}.message_id
)`;

export const answeringTurnNeverSaw = (message: string) => `EXISTS (
  SELECT 1 FROM ${UNDECIDED_MESSAGES_TABLE} unseen
  WHERE unseen.message_id = ${message}.message_id AND unseen.was_seen = 0
)`;
