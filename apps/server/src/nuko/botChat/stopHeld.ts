import type { OrchestrationV2ConversationMessage, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsQuestionAnswerMessage } from "./answerMessage.ts";

/**
 * A Stop Julio pressed, not an agent's interrupt: `t3_thread_interrupt` records "Stopped by an
 * agent", which holds nothing of his (`agentStopReason` in OrchestratorMcpService.ts).
 */
const julioStopped = (message: string | null | undefined) =>
  message?.startsWith("Stopped by an agent") !== true;

/**
 * Whether Julio pressed Stop on any of the Bot's turns since `sinceMs`, including a Stop the
 * provider has not finished. Not only the latest turn: a wake or check-back can run its own turn
 * after the Stop without releasing what the Stop held.
 */
export const nukoStopRequestedSince =
  (sql: SqlClient.SqlClient) => (threadId: ThreadId, sinceMs: number) =>
    // The literal type lets SQLite use the partial stop-request index; a thread has few Stops.
    sql<{ readonly started_at: string | null; readonly message: string | null }>`
      SELECT json_extract(payload_json, '$.startedAt') AS started_at,
        json_extract(payload_json, '$.message') AS message
      FROM orchestration_v2_projection_turn_items
        INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
      WHERE thread_id = ${threadId} AND type = 'run_interrupt_request' AND status <> 'cancelled'
    `.pipe(
      Effect.map((rows) =>
        rows.some(
          (row) =>
            row.started_at !== null &&
            Date.parse(row.started_at) >= sinceMs &&
            julioStopped(row.message),
        ),
      ),
    );

/**
 * The messages Julio's Stop holds: those queued before a Stop he pressed on any of the Bot's turns,
 * including one the provider has not finished. They wait for Send again or for him to resume the
 * queue, whatever turn completes in the meantime.
 */
export const nukoMessagesHeldByStop = Effect.fn("Nuko.messagesHeldByStop")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "createdAt">>,
) {
  if (messages.length === 0) return new Set<string>();
  // Read only when held runs wait to be released; a thread has few Stops.
  const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["run_interrupt_request"],
  });
  const stops = turnItems.flatMap((item) =>
    item.type === "run_interrupt_request" &&
    item.status !== "cancelled" &&
    item.startedAt !== null &&
    julioStopped(item.message)
      ? [DateTime.toEpochMillis(item.startedAt)]
      : [],
  );
  return new Set(
    messages
      .filter((message) => stops.some((at) => at >= DateTime.toEpochMillis(message.createdAt)))
      .map((message) => message.id),
  );
});

/** The card answers among `messages` that Julio's Stop holds. */
export const nukoAnswersHeldByStop = (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "createdAt">>,
) =>
  nukoMessagesHeldByStop(
    projectionStore,
    threadId,
    messages.filter((message) => nukoIsQuestionAnswerMessage(message.id)),
  );
