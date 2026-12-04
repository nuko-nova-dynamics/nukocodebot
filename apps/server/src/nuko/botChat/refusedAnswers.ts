import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsQuestionAnswerMessage } from "./answerMessage.ts";

const ENDED: ReadonlyArray<OrchestrationV2Run["status"]> = ["failed", "interrupted", "cancelled"];

/**
 * History a turn rebuilds for the provider (missed input, a fresh session's summary, a provider
 * switch) without a card answer whose turn ended before the provider took it. The card says that
 * answer did not reach the Bot and Send again is its only resend, so history carrying it too would
 * hand the Bot the answer twice.
 */
export const nukoWithoutRefusedAnswers = Effect.fn("Nuko.withoutRefusedAnswers")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const answerRunIds = new Set(
    items.flatMap((item) =>
      item.type === "user_message" &&
      item.runId !== null &&
      nukoIsQuestionAnswerMessage(item.messageId)
        ? [item.runId]
        : [],
    ),
  );
  if (answerRunIds.size === 0) return items;
  const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
    runIds: [...answerRunIds],
  });
  const ended = runs.filter((run) => answerRunIds.has(run.id) && ENDED.includes(run.status));
  if (ended.length === 0) return items;
  const { providerTurns } = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
    providerTurnAttemptIds: ended.flatMap((run) =>
      run.activeAttemptId === null ? [] : [run.activeAttemptId],
    ),
  });
  const taken = new Set(
    providerTurns.filter(isDeliveredProviderTurn).map((turn) => turn.runAttemptId),
  );
  const refused = new Set(
    ended
      .filter((run) => run.activeAttemptId === null || !taken.has(run.activeAttemptId))
      .map((run) => run.id),
  );
  return refused.size === 0
    ? items
    : items.filter((item) => item.runId === null || !refused.has(item.runId));
});
