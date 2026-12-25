import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoIsOwnerMessage } from "../ownerMessage.ts";

type Message = OrchestrationV2ConversationMessage;

const sentAt = (message: Message) => DateTime.toEpochMillis(message.createdAt);

const runsOfTurn = (runs: ReadonlyArray<OrchestrationV2Run>, first: RunId | null) => {
  const turn: Array<OrchestrationV2Run> = [];
  let next = runs.find(({ id }) => id === first);
  while (next !== undefined && !turn.includes(next)) {
    turn.push(next);
    const { id } = next;
    next = runs.find(
      (run) =>
        run.restartContinuationOfRunId === id ||
        run.usageLimitContinuationOfRunId === id ||
        run.manualContinuationOfRunId === id,
    );
  }
  return turn;
};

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
    const runIds = [...new Set(messages.flatMap(({ runId }) => (runId === null ? [] : [runId])))];
    const { runs } =
      runIds.length === 0
        ? { runs: [] }
        : yield* threads.getThreadRecords(botThreadId, ["runs"], {
            runIds,
            includeRestartContinuations: true,
          });
    const said = own.map((message) => {
      const turn = runsOfTurn(runs, message.runId);
      const isOpen = turn.some(
        ({ completedAt }) => completedAt === null || DateTime.toEpochMillis(completedAt) >= sinceMs,
      );
      return {
        message,
        turnRunIds: turn.map(({ id }) => id),
        counts: sentAt(message) >= sinceMs || isOpen,
      };
    });
    if (messages.length < limit || said[0]?.counts === false)
      return said.filter(({ counts }) => counts);
  }
});
