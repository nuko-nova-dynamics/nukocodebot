import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsQuestionAnswerMessage } from "./answerMessage.ts";

// Every Stop counts, whoever pressed it: a run keeps one interrupt request, which a later
// interrupt overwrites, so it cannot say who pressed first or whether the queue was held. An
// answer kept back for an agent's interrupt only waits for Send again; it is never sent past a Stop.

/**
 * Whether a Stop was pressed on any of the Bot's turns since `sinceMs`, including one the provider
 * has not finished. Not only the latest turn: a later turn can run and complete after the Stop
 * without releasing what the Stop held.
 */
export const nukoStopRequestedSince =
  (sql: SqlClient.SqlClient) => (threadId: ThreadId, sinceMs: number) =>
    // The literal type lets SQLite use the partial stop-request index; a thread has few Stops.
    sql<{ readonly started_at: string | null }>`
      SELECT json_extract(payload_json, '$.startedAt') AS started_at
      FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
      WHERE thread_id = ${threadId} AND type = 'run_interrupt_request' AND status <> 'cancelled'
    `.pipe(
      Effect.map((rows) =>
        rows.some((row) => row.started_at !== null && Date.parse(row.started_at) >= sinceMs),
      ),
    );

/**
 * The card answers among `messages` that a Stop holds: one pressed on any of the Bot's turns since
 * the answer was queued. They wait for Send again or for the owner to resume the queue, whatever turn
 * completes in the meantime.
 */
export const nukoAnswersHeldByStop = Effect.fn("Nuko.answersHeldByStop")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "createdAt">>,
) {
  const answers = messages.filter((message) => nukoIsQuestionAnswerMessage(message.id));
  if (answers.length === 0) return new Set<string>();
  // Read only when held runs wait to be released; a thread has few Stops.
  const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["run_interrupt_request"],
  });
  const stops = turnItems.flatMap((item) =>
    item.type === "run_interrupt_request" && item.status !== "cancelled" && item.startedAt !== null
      ? [DateTime.toEpochMillis(item.startedAt)]
      : [],
  );
  return new Set(
    answers
      .filter((message) => stops.some((at) => at >= DateTime.toEpochMillis(message.createdAt)))
      .map((message) => message.id),
  );
});
