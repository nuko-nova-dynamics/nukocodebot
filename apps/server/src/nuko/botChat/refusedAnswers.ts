import type { OrchestrationV2Run, OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsQuestionAnswerMessage } from "./answerMessage.ts";
import { nukoAnswerTaken, nukoIsSteer, nukoRunPromptFate } from "./answerTaken.ts";

const ENDED: ReadonlyArray<OrchestrationV2Run["status"]> = ["failed", "interrupted", "cancelled"];

/**
 * History a turn rebuilds for the provider (missed input, a fresh session's summary, a provider
 * switch) without a card answer no provider took. The card says that answer did not reach the Bot
 * and Send again is its only resend, so history carrying it too would hand the Bot the answer
 * twice. Only the answer's own message is left out; the rest of its run stays.
 */
export const nukoWithoutRefusedAnswers = Effect.fn("Nuko.withoutRefusedAnswers")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const answers = items.flatMap((item) =>
    item.type === "user_message" &&
    item.runId !== null &&
    nukoIsQuestionAnswerMessage(item.messageId)
      ? [item]
      : [],
  );
  if (answers.length === 0) return items;
  const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
    runIds: [...new Set(answers.flatMap((item) => (item.runId === null ? [] : [item.runId])))],
  });
  const refused = new Set<string>();
  for (const item of answers) {
    const run = runs.find((candidate) => candidate.id === item.runId);
    if (run === undefined) continue;
    // A steer is decided by its own item.
    if (nukoIsSteer(item)) {
      if (!(yield* nukoAnswerTaken(projectionStore, threadId, item, run))) refused.add(item.id);
      continue;
    }
    // A prompt is only history once its run ended, and a run continuing it may still carry it.
    if (!ENDED.includes(run.status)) continue;
    if ((yield* nukoRunPromptFate(projectionStore, threadId, run)) === "lost") refused.add(item.id);
  }
  return refused.size === 0 ? items : items.filter((item) => !refused.has(item.id));
});
