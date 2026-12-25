import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nukoClip } from "./botChat/clip.ts";
import { ownerWords } from "./owner.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

const WORDS_QUOTED = 300;

const unreadInEndedTurns = (sql: SqlClient.SqlClient, run: OrchestrationV2Run) => sql<{
  readonly id: MessageId;
}>`
  SELECT json_extract(item.payload_json, '$.messageId') AS id
  FROM orchestration_v2_projection_turn_items AS item
  JOIN orchestration_v2_projection_runs AS ended ON ended.run_id = item.run_id
  WHERE item.thread_id = ${run.threadId} AND item.type = 'user_message'
    AND item.status = 'pending' AND item.run_id <> ${run.id}
    AND ended.status IN ('completed', 'failed', 'interrupted', 'cancelled')
  ORDER BY item.ordinal
`;

export const nukoOwnerWordsLeftBehind = Effect.fn("Nuko.ownerWordsLeftBehind")(
  function* <E>(
    sql: SqlClient.SqlClient,
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    messagesOf: (
      ids: ReadonlyArray<MessageId>,
    ) => Effect.Effect<ReadonlyArray<OrchestrationV2ConversationMessage>, E>,
  ) {
    if (!nukoIsBot(thread)) return "";
    const unread = yield* unreadInEndedTurns(sql, run);
    if (unread.length === 0) return "";
    const messages = (yield* messagesOf(unread.map(({ id }) => id))).filter(nukoIsOwnerMessage);
    if (messages.length === 0) return "";
    const { name, Name } = ownerWords();
    return [
      `Note: ${Name} also wrote what follows, and the server could not save it for a turn yet. It keeps trying, and the message will reach you by itself. When you write to ${name} in this turn, say that it still waits.`,
      ...messages.map(({ text }) => `"${nukoClip(text, WORDS_QUOTED)}"`),
    ].join("\n\n");
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell a Bot which message of its owner still waits", {
      cause,
    }).pipe(Effect.as("")),
  ),
);
