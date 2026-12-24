import type { OrchestrationV2ConversationMessage, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";

type Message = OrchestrationV2ConversationMessage;

const sentAt = (message: Message) => DateTime.toEpochMillis(message.createdAt);

const FIRST_READ = 256;

export const ownerMessagesSince = Effect.fn("NukoOwnerMessages.messagesSince")(function* (
  threads: Pick<ThreadManagementService.ThreadManagementServiceShape, "getThreadRecords">,
  botThreadId: ThreadId,
  sinceMs: number,
) {
  for (let limit = FIRST_READ; ; limit *= 4) {
    const { messages } = yield* threads.getThreadRecords(botThreadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: limit,
    });
    const own = messages
      .filter(nukoIsOwnerMessage)
      .toSorted((left, right) => sentAt(left) - sentAt(right));
    const early = own.filter((message) => sentAt(message) < sinceMs);
    const runIds = [...new Set(early.flatMap(({ runId }) => (runId === null ? [] : [runId])))];
    const { runs } =
      runIds.length === 0
        ? { runs: [] }
        : yield* threads.getThreadRecords(botThreadId, ["runs"], { runIds });
    const open = new Set(
      runs
        .filter(
          ({ completedAt }) =>
            completedAt === null || DateTime.toEpochMillis(completedAt) >= sinceMs,
        )
        .map(({ id }) => id),
    );
    const counts = (message: Message) =>
      sentAt(message) >= sinceMs || (message.runId !== null && open.has(message.runId));
    if (messages.length < limit || (own[0] !== undefined && !counts(own[0])))
      return own.filter(counts);
  }
});
