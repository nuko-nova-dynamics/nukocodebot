import type { OrchestrationV2Run, OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsQuestionAnswerMessage } from "./answerMessage.ts";
import { nukoAnswerTaken, nukoIsSteer, nukoRunPromptFate } from "./answerTaken.ts";

const ENDED: ReadonlyArray<OrchestrationV2Run["status"]> = ["failed", "interrupted", "cancelled"];

/**
 * Rebuilt history without a card answer no provider took, which would hand the Bot the answer
 * twice once the owner sends it again. An answer that a run continuing its cut turn took stays in:
 * that run's own message has no text. `sameSession` is the session those turns ran on, which got
 * the answer as that run's prompt, so there only the answer's own run counts.
 */
export const nukoWithoutRefusedAnswers = Effect.fn("Nuko.withoutRefusedAnswers")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "findFirstManualContinuation">,
  threadId: ThreadId,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: { readonly sameSession?: boolean },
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
    // A prompt is only history once its run ended.
    if (!ENDED.includes(run.status)) continue;
    const taken =
      options?.sameSession === true
        ? yield* nukoAnswerTaken(projectionStore, threadId, item, run)
        : // A continuation still starting has yet to send it, as its own prompt.
          (yield* nukoRunPromptFate(projectionStore, threadId, run)) === "taken";
    if (!taken) refused.add(item.id);
  }
  return refused.size === 0 ? items : items.filter((item) => !refused.has(item.id));
});
