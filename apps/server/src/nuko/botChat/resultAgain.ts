import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import { tellAgainPauseMs } from "../wakeNews.ts";
import { BACKUP_CHECK_AND_LIMIT_SWEEP_TAKE, type nukoLookAgain } from "./unfinishedTurn.ts";

type Result = NonNullable<OrchestrationV2ConversationMessage["delegatedCompletion"]>;

const resultsIn = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
  messages.flatMap(({ id, delegatedCompletion }) =>
    delegatedCompletion === undefined ? [] : [{ id, result: delegatedCompletion }],
  );

export const nukoTellResultsAgain = Effect.fn("Nuko.tellResultsAgain")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords" | "nukoResultAgain">,
  turn: {
    readonly botThreadId: ThreadId;
    readonly run: OrchestrationV2Run;
    readonly runIds: ReadonlyArray<RunId>;
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly sendsToThreads: ReadonlySet<string>;
  },
  look: ReturnType<typeof nukoLookAgain>,
) {
  const { botThreadId, run } = turn;
  const carried = resultsIn(turn.messages);
  if (carried.length === 0 || run.completedAt === null || threads.nukoResultAgain === undefined)
    return;
  const { turnItems } = yield* threads.getThreadRecords(botThreadId, ["turnItems"], {
    turnItemRunIds: turn.runIds,
    turnItemTypes: ["notification", "user_message", "dynamic_tool"],
  });
  const passedOnAfter = (messageId: MessageId) => {
    const itemId = IdAllocator.derive.userTurnItem({ messageId });
    const cameIn = turnItems.find(({ id }) => id === itemId)?.ordinal;
    return (
      cameIn !== undefined &&
      turnItems.some(
        (item) =>
          item.type === "dynamic_tool" &&
          item.status === "completed" &&
          item.ordinal > cameIn &&
          (sentMessageFromToolItem(item) !== undefined ||
            (turn.sendsToThreads.has(resolveT3McpToolId(item.toolName) ?? "") &&
              compactDynamicToolOutput(item.output)?.isError !== true)),
      )
    );
  };
  const everCarried = resultsIn(
    (yield* threads.getThreadRecords(botThreadId, ["messages"], {
      messageRoles: ["user"],
      delegatedTaskMessagesOnly: true,
    })).messages,
  );
  const triesOf = ({ taskIds }: Result) =>
    Math.max(
      ...taskIds.map(
        (taskId) => everCarried.filter(({ result }) => result.taskIds.includes(taskId)).length,
      ),
    );
  const now = yield* DateTime.now;
  const wasStopped = run.status === "interrupted";
  const waits: Array<DateTime.Utc> = [];
  for (const { id, result } of carried) {
    if (passedOnAfter(id)) continue;
    const lastCarrierOf = (taskId: string) =>
      everCarried.findLast((later) => later.result.taskIds.some((other) => other === taskId))?.id;
    const taskIds = result.taskIds.filter((taskId) => lastCarrierOf(taskId) === id);
    if (taskIds.length === 0) continue;
    const due = DateTime.addDuration(run.completedAt, {
      milliseconds: tellAgainPauseMs(triesOf(result) - 1, wasStopped),
    });
    if (DateTime.isGreaterThan(due, now)) waits.push(due);
    else if (
      yield* threads.nukoResultAgain(botThreadId, {
        parentRunId: result.parentRunId,
        taskIds,
        inRunIds: turn.runIds,
      })
    )
      waits.push(DateTime.addDuration(now, BACKUP_CHECK_AND_LIMIT_SWEEP_TAKE));
  }
  if (waits.length > 0) yield* look.at(waits.reduce(DateTime.min));
});
