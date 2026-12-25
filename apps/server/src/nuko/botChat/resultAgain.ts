import type { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { compactDynamicToolOutput, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoOwnerStopped } from "../ownerRunsNext.ts";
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
  const sendsSomething = (item: OrchestrationV2TurnItem) =>
    item.type === "dynamic_tool" &&
    item.status === "completed" &&
    (sentMessageFromToolItem(item) !== undefined ||
      (turn.sendsToThreads.has(resolveT3McpToolId(item.toolName) ?? "") &&
        compactDynamicToolOutput(item.output)?.isError !== true));
  const { turnItems } = yield* threads.getThreadRecords(botThreadId, ["turnItems"], {
    turnItemRunIds: turn.runIds,
    turnItemTypes: [
      "notification",
      "user_message",
      "dynamic_tool",
      "run_interrupt_request",
      "run_interrupt_result",
    ],
  });
  if (nukoOwnerStopped(turnItems.filter(({ runId }) => runId === run.id))) return;
  const cameInAt = new Map(turnItems.map(({ id, ordinal }) => [id, ordinal]));
  const passedOn = new Set<string>();
  const open = new Set<string>();
  const happened = [
    ...carried.flatMap(({ id, result }) => {
      const at = cameInAt.get(IdAllocator.derive.userTurnItem({ messageId: id }));
      return at === undefined ? [] : [{ at, brings: result.taskIds }];
    }),
    ...turnItems.flatMap((item) =>
      sendsSomething(item) ? [{ at: item.ordinal, brings: [] }] : [],
    ),
  ].toSorted((left, right) => left.at - right.at);
  for (const { brings } of happened) {
    for (const taskId of brings) open.add(taskId);
    if (brings.length > 0 || open.size !== 1) continue;
    for (const taskId of open) passedOn.add(taskId);
    open.clear();
  }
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
  const again = new Map<RunId, ReadonlyArray<NodeId>>();
  for (const { id, result } of carried) {
    const lastCarrierOf = (taskId: string) =>
      everCarried.findLast((later) => later.result.taskIds.some((other) => other === taskId))?.id;
    const taskIds = result.taskIds.filter(
      (taskId) => !passedOn.has(taskId) && lastCarrierOf(taskId) === id,
    );
    if (taskIds.length === 0) continue;
    const due = DateTime.addDuration(run.completedAt, {
      milliseconds: tellAgainPauseMs(triesOf(result) - 1, wasStopped),
    });
    if (DateTime.isGreaterThan(due, now)) waits.push(due);
    else again.set(result.parentRunId, [...(again.get(result.parentRunId) ?? []), ...taskIds]);
  }
  for (const [parentRunId, taskIds] of again)
    if (
      yield* threads.nukoResultAgain(botThreadId, { parentRunId, taskIds, inRunIds: turn.runIds })
    )
      waits.push(DateTime.addDuration(now, BACKUP_CHECK_AND_LIMIT_SWEEP_TAKE));
  if (waits.length > 0) yield* look.at(waits.reduce(DateTime.min));
});
