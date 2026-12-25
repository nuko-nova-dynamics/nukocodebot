import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

export const NUKO_UPDATE_PREFIX = "bot-wake:";

const waitsInPrivate = (run: OrchestrationV2Run) =>
  run.userMessageId.startsWith(NUKO_UPDATE_PREFIX) &&
  run.queueHeld !== true &&
  run.nukoVisibility === "private" &&
  (run.nukoAskingRuns ?? []).length === 0;

export const nukoTakesUpdates = (
  run: OrchestrationV2Run,
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "notification">,
) => waitsInPrivate(run) && message.createdBy === "agent" && message.notification !== undefined;

export const nukoWaitingUpdate = Effect.fn("Nuko.waitingUpdate")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  botThreadId: ThreadId,
) {
  const { runs } = yield* threads.getThreadRecords(botThreadId, ["runs"], {
    runStatuses: ["queued"],
  });
  const run = runs.findLast(waitsInPrivate);
  return run === undefined
    ? undefined
    : { runId: run.id, batchId: run.userMessageId.slice(NUKO_UPDATE_PREFIX.length) };
});
