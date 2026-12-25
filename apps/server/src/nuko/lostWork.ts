import {
  CommandId,
  type EventId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { PendingOrchestrationEffectV2 } from "../orchestration-v2/EffectOutbox.ts";
import type { EventSinkV2Shape } from "../orchestration-v2/EventSink.ts";
import { delegatedTaskRuns, lostWorkList } from "../orchestration-v2/RestartBackgroundNote.ts";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { ownerGone } from "./autoSettle/launchClaims.ts";
import { askedOffTheRecord } from "./botChat/heldCards.ts";
import { nukoContinues, nukoIsSameTurn } from "./botChat/sharedTurn.ts";

type Work = OrchestrationV2RestartCancelledBackgroundWork;

export const NUKO_LEFTOVER = "leftover:";
const SUMMARY = "Background work stopped before it finished";
export const NUKO_LOST_WORK_REASONS = {
  restart: "T3 Code restarted and stopped:",
  providerExit: "The agent runtime exited and stopped:",
  sessionClosed: (detail: string | undefined) =>
    `The session closed${detail === undefined ? "" : ` (${detail.replace(/\.$/, "")})`} and stopped:`,
} as const;
const SKIPPED_CONTINUATION = "skipped-continuation";

const noticeEvent = (input: {
  readonly eventId: EventId;
  readonly key: string;
  readonly threadId: ThreadId;
  readonly run: Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "providerThreadId">;
  readonly message: string;
  readonly inBotChat?: boolean;
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent => ({
  id: input.eventId,
  type: "turn-item.updated",
  threadId: input.threadId,
  runId: input.run.id,
  providerInstanceId: input.run.providerInstanceId,
  occurredAt: input.now,
  payload: {
    id: IdAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: `nuko-lost-work:${input.key}`,
    }),
    threadId: input.threadId,
    runId: input.run.id,
    nodeId: null,
    providerThreadId: input.run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: SUMMARY,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    type: "system_notice",
    message: input.message,
    ...(input.inBotChat === true ? { level: "warning" as const, nukoBotTool: true as const } : {}),
  },
});

const ownerSees = ({ nukoVisibility }: OrchestrationV2Run) =>
  nukoVisibility !== undefined && nukoVisibility !== "private";
const hasSettled = ({ status }: OrchestrationV2Run) =>
  status === "completed" || status === "waiting";

const parentOf = (thread: OrchestrationV2AppThread) =>
  thread.lineage.relationshipToParent === "subagent" && !isProviderNativeSubagentThread(thread)
    ? thread.lineage.parentThreadId
    : null;

const COMMANDS_NAMED = 10;
const COMMAND_CHARS = 1_500;

export const nukoCommandsToStartAgain = (
  projection: {
    readonly thread: OrchestrationV2AppThread;
    readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
  work: ReadonlyArray<Work>,
): string | undefined => {
  const { thread } = projection;
  const worksAlone = nukoIsBot(thread) || parentOf(thread) !== null || thread.createdBy === "agent";
  if (!worksAlone || thread.settledOverride === "settled" || thread.archivedAt !== null)
    return undefined;
  const commands = work.flatMap(({ kind, id, label }) => {
    if (kind !== "shell" || id?.startsWith(NUKO_LEFTOVER)) return [];
    const item = projection.turnItems.find((candidate) => candidate.id === id);
    const task = projection.providerThreads
      .flatMap(({ pendingBackgroundTasks }) => pendingBackgroundTasks ?? [])
      .find(({ taskId }) => taskId === id);
    const command = item?.type === "command_execution" ? item.input : task?.command;
    return [(command ?? task?.description ?? label).slice(0, COMMAND_CHARS)];
  });
  return commands.length === 0
    ? undefined
    : [
        "The server restarted and stopped these background commands before they finished. Nothing starts them again by itself. Run each one whose result you still need again, as a background command:",
        ...commands.slice(0, COMMANDS_NAMED).map((command) => `- ${command}`),
        ...(commands.length > COMMANDS_NAMED
          ? [`- and ${commands.length - COMMANDS_NAMED} more`]
          : []),
      ].join("\n");
};

export const nukoLostWorkNotice = (input: {
  readonly recordedBy: EventId;
  readonly noticeEventId: EventId;
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly work: ReadonlyArray<Work>;
  readonly reason: string;
  readonly continues: boolean;
  readonly startAgain?: string | undefined;
  readonly tellsOwner?: boolean;
  readonly now: DateTime.Utc;
}): {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
} => {
  const threadId = input.thread.id;
  const key = input.recordedBy;
  const wakesThread = input.continues ? undefined : input.startAgain;
  const continues = input.continues || wakesThread !== undefined;
  const lostMoreThanLeftovers = input.work.some(({ id }) => !id?.startsWith(NUKO_LEFTOVER));
  const message = `${input.reason}\n${lostWorkList(input.work)}`;
  const notice = noticeEvent({
    eventId: input.noticeEventId,
    key,
    threadId,
    run: input.run,
    message,
    now: input.now,
  });
  const tellParent = {
    id: `effect:nuko-lost-work:${key}`,
    commandId: CommandId.make(`command:nuko-lost-work:${key}`),
    threadId,
    request: { type: "nuko.lost-work", key, message, continues },
  } satisfies PendingOrchestrationEffectV2;
  const tellThread =
    wakesThread === undefined
      ? []
      : [
          {
            id: `effect:nuko-lost-work:${key}:thread`,
            commandId: CommandId.make(`command:nuko-lost-work:${key}:thread`),
            threadId,
            request: {
              type: "nuko.lost-work",
              key: `${key}:thread`,
              message: wakesThread,
              continues,
              tellsThread: true,
            },
          } satisfies PendingOrchestrationEffectV2,
        ];
  const ownerSeesItGoOn = input.continues && ownerSees(input.run) && !hasSettled(input.run);
  const tellOwner =
    input.tellsOwner !== true || !nukoIsBot(input.thread) || ownerSeesItGoOn
      ? []
      : [
          {
            id: `effect:nuko-lost-work:${key}:owner`,
            commandId: CommandId.make(`command:nuko-lost-work:${key}:owner`),
            threadId,
            request: {
              type: "nuko.lost-work",
              key: `${key}:owner`,
              message: input.reason,
              continues,
              tellsOwner: { runId: input.run.id, work: input.work },
            },
          } satisfies PendingOrchestrationEffectV2,
        ];
  return {
    events: continues ? [] : [notice],
    effects: [
      ...tellThread,
      ...tellOwner,
      ...(lostMoreThanLeftovers && parentOf(input.thread) !== null ? [tellParent] : []),
    ],
  };
};

type Threads = Pick<
  ThreadManagementServiceShape,
  "getThreadShell" | "getThreadRecords" | "dispatch"
>;

type Ids = Pick<IdAllocator.IdAllocatorV2["Service"], "allocate">;

export const nukoTellParentOfLostWork = Effect.fn("Nuko.tellParentOfLostWork")(function* (
  threads: Threads,
  eventSink: Pick<EventSinkV2Shape, "write">,
  ids: Ids,
  threadId: ThreadId,
  request: {
    readonly key: string;
    readonly message: string;
    readonly continues: boolean;
    readonly tellsThread?: true | undefined;
  },
) {
  if (request.tellsThread === true) {
    const own = yield* threads.getThreadShell(threadId);
    if (
      own === null ||
      own.deletedAt !== null ||
      own.archivedAt !== null ||
      own.settledOverride === "settled"
    )
      return;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:tell-thread:nuko-lost-work:${request.key}`),
      threadId,
      messageId: MessageId.make(`message:nuko-lost-work:${request.key}`),
      text: request.message,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system" },
        outcome: "failed",
        summary: SUMMARY,
        detail: request.message,
      },
      dispatchMode: { type: "queue_after_active" },
    });
    return;
  }
  const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runStatuses: [],
    includeLatestRun: true,
  });
  const parentThreadId = parentOf(thread);
  if (parentThreadId === null) return;
  const parent = yield* threads.getThreadShell(parentThreadId);
  if (parent === null || parent.deletedAt !== null) return;
  const taskId =
    runs.at(-1)?.delegatedTaskId ??
    (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
  const records = yield* threads.getThreadRecords(parentThreadId, ["subagents", "runs"], {
    subagentIds: taskId === undefined ? [] : [taskId],
    runStatuses: ["queued"],
    includeLatestExecutedRun: true,
  });
  const task = records.subagents.find(({ id }) => id === taskId);
  const text = `The thread "${thread.title}" you delegated to lost background work. ${request.message}\n${
    request.continues
      ? "That thread was told and continues by itself."
      : `Nothing restarts it by itself. Check what finished with t3_thread_read (threadId ${threadId}), then send that thread a message with t3_thread_send if the work must run again.`
  }`;
  const wakingUndoesAStop =
    task?.completionDelivery?.state === "disposed" ||
    task?.cancelledRunId !== undefined ||
    records.runs.some(({ queueHeld }) => queueHeld === true);
  const resultWillWake = request.continues;
  if (resultWillWake || wakingUndoesAStop || ownerGone(parent)) {
    const run = records.runs.findLast(({ status }) => status !== "queued");
    if (run === undefined) return;
    yield* eventSink.write({
      events: [
        noticeEvent({
          eventId: yield* ids.allocate.event({ threadId: parentThreadId }),
          key: request.key,
          threadId: parentThreadId,
          run,
          message: text,
          now: yield* DateTime.now,
        }),
      ],
    });
    return;
  }
  const id = `nuko-lost-work:${request.key}`;
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:tell-parent:${id}`),
    threadId: parentThreadId,
    messageId: MessageId.make(`message:${id}`),
    text,
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: SUMMARY,
      detail: request.message,
      threads: [{ threadId }],
    },
    dispatchMode: { type: "queue_after_active" },
  });
});

const turnOf = Effect.fnUntraced(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  last: OrchestrationV2Run,
) {
  const turn = [last];
  for (let run = last; ;) {
    const earlierId = nukoContinues(run);
    if (earlierId === undefined || turn.some(({ id }) => id === earlierId)) return turn;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [earlierId] });
    const earlier = runs.find(({ id }) => id === earlierId);
    if (earlier === undefined || !nukoIsSameTurn(earlier, run)) return turn;
    turn.push(earlier);
    run = earlier;
  }
});

const startedOffTheRecord = Effect.fn("Nuko.lostWorkStartedOffTheRecord")(
  function* (
    sql: SqlClient.SqlClient,
    threads: Pick<Threads, "getThreadRecords">,
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const turn = yield* turnOf(threads, threadId, run);
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRunIds: turn.map(({ id }) => id),
      messageRoles: ["user"],
    });
    const now = yield* DateTime.now;
    const times = turn.flatMap((part) => [
      part.startedAt ?? part.requestedAt,
      part.completedAt ?? now,
    ]);
    for (const at of times)
      if (yield* askedOffTheRecord(sql, threadId, DateTime.formatIso(at), messages)) return true;
    return false;
  },
  Effect.catchCause((cause) =>
    Effect.logError("Could not read whether stopped work was off the record.", { cause }).pipe(
      Effect.as(true),
    ),
  ),
);

const startedInHisPart = Effect.fn("Nuko.lostWorkStartedInHisPart")(function* (
  threads: Pick<Threads, "getThreadRecords">,
  threadId: ThreadId,
  run: OrchestrationV2Run,
  { id }: Work,
) {
  if (run.nukoOwnerJoinedItemId === undefined) return run.nukoVisibility === "owner";
  const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunIds: [run.id],
  });
  const joined = turnItems.find((item) => item.id === run.nukoOwnerJoinedItemId);
  const started = turnItems.find((item) => item.id === id);
  return joined !== undefined && started !== undefined && started.ordinal > joined.ordinal;
});

export const nukoTellOwnerOfLostWork = Effect.fn("Nuko.tellOwnerOfLostWork")(function* (
  sql: SqlClient.SqlClient,
  threads: Threads,
  eventSink: Pick<EventSinkV2Shape, "write">,
  ids: Ids,
  threadId: ThreadId,
  request: { readonly key: string; readonly message: string },
  lost: { readonly runId: RunId; readonly work: ReadonlyArray<Work> },
) {
  const bot = yield* threads.getThreadShell(threadId);
  if (!nukoIsBot(bot) || bot.deletedAt !== null || bot.archivedAt !== null) return;
  const launchedIn = lost.work.flatMap(({ runId }) => (runId === undefined ? [] : [runId]));
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
    runIds: [...new Set([lost.runId, ...launchedIn])],
  });
  const run = runs.find(({ id }) => id === lost.runId);
  if (run === undefined) return;
  const work = (yield* Effect.forEach(lost.work, (stopped) =>
    Effect.gen(function* () {
      const launcher = runs.find(({ id }) => id === stopped.runId);
      if (launcher === undefined || !ownerSees(launcher)) return [];
      if (!(yield* startedInHisPart(threads, threadId, launcher, stopped))) return [];
      return (yield* startedOffTheRecord(sql, threads, threadId, launcher))
        ? [{ kind: stopped.kind, label: "off the record" }]
        : [stopped];
    }),
  )).flat();
  if (work.length === 0) return;
  yield* eventSink.write({
    events: [
      noticeEvent({
        eventId: yield* ids.allocate.event({ threadId }),
        key: request.key,
        threadId,
        run,
        message: `${request.message}\n${lostWorkList(work)}`,
        inBotChat: true,
        now: yield* DateTime.now,
      }),
    ],
  });
});

export const nukoNoticeForSkippedContinuation = Effect.fn("Nuko.noticeForSkippedContinuation")(
  function* (
    threads: Threads,
    eventSink: Pick<EventSinkV2Shape, "write">,
    ids: Ids,
    threadId: ThreadId,
    runId: RunId,
    reason: string,
  ) {
    const messageId = MessageId.make(`message:restart-continuation:${runId}`);
    const { runs, messages } = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [runId],
      messageIds: [messageId],
    });
    const run = runs.find(({ id }) => id === runId);
    const work = run?.restartCancelledBackgroundWork ?? [];
    if (run === undefined || work.length === 0 || messages.some(({ id }) => id === messageId))
      return;
    yield* eventSink.write({
      events: [
        noticeEvent({
          eventId: yield* ids.allocate.event({ threadId }),
          key: SKIPPED_CONTINUATION,
          threadId,
          run,
          message: `${reason}\n${lostWorkList(work)}`,
          now: yield* DateTime.now,
        }),
      ],
    });
  },
);

export function nukoWorkOfTask<T extends { readonly runId?: RunId | undefined }>(
  child: Parameters<typeof delegatedTaskRuns>[0],
  taskId: NodeId,
  work: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const ids = (id: NodeId) => delegatedTaskRuns(child, id).map((run) => run.id);
  const own = new Set(ids(taskId));
  const others = new Set(
    child.runs.flatMap(({ delegatedTaskId }) =>
      delegatedTaskId === undefined || delegatedTaskId === taskId ? [] : ids(delegatedTaskId),
    ),
  );
  return work.filter((task) => {
    const runId = task.runId ?? latestExecutedRun(child.runs)?.id;
    if (runId === undefined) return true;
    return own.size > 0 ? own.has(runId) : !others.has(runId);
  });
}
