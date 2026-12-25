import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ConversationMessageJson } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { messageIsDecided } from "./offTheRecord/decided.ts";

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

/**
 * The last messages before `messageId`, oldest first. A turn's own context holds only its message,
 * and memory needs the exchange before it: the owner's previous message and the Bot's reply to it.
 */
export const recentMessagesBefore = Effect.fn("NukoMemory.recentMessagesBefore")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, messageId: MessageId, limit = 20) {
    const rows = yield* sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM (
        SELECT payload_json, created_at, message_id FROM orchestration_v2_projection_messages
        WHERE ${messageIsDecided(sql, "orchestration_v2_projection_messages")}
          AND thread_id = ${threadId} AND created_at <= (
          SELECT created_at FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId} AND message_id = ${messageId}
        )
        ORDER BY created_at DESC, message_id DESC
        LIMIT ${limit}
      ) ORDER BY created_at ASC, message_id ASC
    `;
    return yield* Effect.forEach(rows, ({ payload_json }) => decodeMessage(payload_json));
  },
  // Memory never fails a turn; without history it learns only the message itself.
  (effect) => effect.pipe(Effect.orElseSucceed(() => [])),
);
