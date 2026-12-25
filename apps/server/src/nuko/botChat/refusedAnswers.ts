import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type {
  ProjectionStoreV2Error,
  ProjectionStoreV2Shape,
  ProviderSwitchHistoryItem,
} from "../../orchestration-v2/ProjectionStore.ts";
import { nukoIsQuestionAnswerMessage } from "./answerMessage.ts";
import {
  nukoAnswerTaken,
  nukoCarriedAnswerTakenBySession,
  nukoIsSteer,
  nukoRunPromptFateDetail,
  type NukoHistorySession,
} from "./answerTaken.ts";

const ENDED: ReadonlyArray<OrchestrationV2Run["status"]> = ["failed", "interrupted", "cancelled"];

type HistoryItem = OrchestrationV2TurnItem | ProviderSwitchHistoryItem;

const isStillToCome = (item: HistoryItem) =>
  "inputIntent" in item && item.inputIntent === "queued_turn" && item.status === "pending";

export interface NukoAnswerHistoryOptions {
  readonly sameSession?: boolean;
  readonly restartedRunId?: RunId;
  readonly targetSession?: NukoHistorySession;
}

/**
 * Rebuilt history without a card answer no provider took, which would hand the Bot the answer
 * twice once the owner sends it again. An answer that a run continuing its cut turn took stays in:
 * that run's own message has no text. `sameSession` is the session those turns ran on, which got
 * the answer as that run's prompt, so there only the answer's own run counts.
 */
const nukoWithoutRefusedAnswersImpl = Effect.fn("Nuko.withoutRefusedAnswers")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "findFirstManualContinuation">,
  threadId: ThreadId,
  history: ReadonlyArray<HistoryItem>,
  options?: NukoAnswerHistoryOptions,
): Effect.fn.Return<ReadonlyArray<HistoryItem>, ProjectionStoreV2Error> {
  const items = history.some(isStillToCome)
    ? history.filter((item) => !isStillToCome(item))
    : history;
  const answers = items.flatMap((item) =>
    !("skipped" in item) &&
    !("unread" in item) &&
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
    if (
      options?.targetSession !== undefined &&
      (yield* nukoCarriedAnswerTakenBySession(
        projectionStore,
        threadId,
        run,
        options.targetSession,
      ))
    ) {
      refused.add(item.id);
      continue;
    }
    if (options?.sameSession === true) {
      if (!(yield* nukoAnswerTaken(projectionStore, threadId, item, run))) refused.add(item.id);
      continue;
    }
    // A continuation still starting has yet to send it, as its own prompt.
    const fate = yield* nukoRunPromptFateDetail(projectionStore, threadId, run);
    const taken =
      fate.fate === "taken" ||
      (fate.fate === "waiting" && fate.waitingRun?.id === options?.restartedRunId);
    if (!taken) refused.add(item.id);
  }
  return refused.size === 0 ? items : items.filter((item) => !refused.has(item.id));
});

export const nukoWithoutRefusedAnswers = <Item extends HistoryItem>(
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "findFirstManualContinuation">,
  threadId: ThreadId,
  items: ReadonlyArray<Item>,
  options?: NukoAnswerHistoryOptions,
): Effect.Effect<ReadonlyArray<Item>, ProjectionStoreV2Error> =>
  nukoWithoutRefusedAnswersImpl(projectionStore, threadId, items, options) as Effect.Effect<
    ReadonlyArray<Item>,
    ProjectionStoreV2Error
  >;
