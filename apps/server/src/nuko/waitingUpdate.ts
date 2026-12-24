import type { OrchestrationV2ConversationMessage, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

const NUKO_UPDATE_PREFIX = "bot-wake:";

export const nukoIsUpdate = (
  message: Pick<OrchestrationV2ConversationMessage, "id" | "createdBy" | "notification">,
) =>
  message.id.startsWith(NUKO_UPDATE_PREFIX) &&
  message.createdBy === "agent" &&
  message.notification !== undefined;

export const nukoWaitingUpdate = Effect.fn("Nuko.waitingUpdate")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  botThreadId: ThreadId,
) {
  const { runs } = yield* threads.getThreadRecords(botThreadId, ["runs"], {
    runStatuses: ["queued"],
  });
  const run = runs.find(
    ({ userMessageId, queueHeld, nukoAskingRuns }) =>
      userMessageId.startsWith(NUKO_UPDATE_PREFIX) &&
      queueHeld !== true &&
      nukoAskingRuns === undefined,
  );
  return run === undefined
    ? undefined
    : { runId: run.id, batchId: run.userMessageId.slice(NUKO_UPDATE_PREFIX.length) };
});
