/** Shared fixtures for BotService.test.ts and its moved regression tests. */
import { nukoStageWorkerEnds } from "../nuko/workerHeldEnds.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  EventId,
  NodeId,
  RuntimeRequestId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as ServerConfig from "../config.ts";
import type * as BotService from "./BotService.ts";
import { makeOrchestration, model } from "./BotTestkit.ts";

export const bot = { enabled: true, muteChildren: false } as const;

export const milestone = (
  id: string,
  fields:
    | {
        readonly threadId: string;
        readonly type?: "thread.run_settled" | "thread.needs_input";
        readonly requestId?: RuntimeRequestId;
        readonly kind?: "approval" | "user_input";
        /** The run whose agent step the thread is. */
        readonly stepOf?: string;
      }
    | { readonly workflowRunId: string },
): MilestoneEvent => {
  const envelope = {
    id: MilestoneId.make(id),
    occurredAt: "2026-11-20T00:00:00.000Z",
    projectId: ProjectId.make("project:a"),
    parentThreadId: null,
    actor: { type: "agent" as const },
    isSubagentChild: false,
  };
  if ("workflowRunId" in fields) {
    return {
      ...envelope,
      type: "workflow.run_ended",
      projectId: null,
      threadId: null,
      workflowRunId: fields.workflowRunId,
      workflow: "release",
      runTitle: "Release",
      parentWorkflowRunId: null,
      outcome: "completed",
      detail: null,
    };
  }
  const thread = {
    ...envelope,
    ...(fields.stepOf === undefined ? {} : { workflowRunId: fields.stepOf }),
  };
  return fields.type === "thread.needs_input"
    ? {
        ...thread,
        type: "thread.needs_input",
        threadId: ThreadId.make(fields.threadId),
        requestId: fields.requestId ?? (`request:${id}` as never),
        kind: fields.kind ?? "approval",
      }
    : {
        ...thread,
        type: "thread.run_settled",
        threadId: ThreadId.make(fields.threadId),
        runId: RunId.make(`run:${id}`),
        outcome: "completed",
      };
};

const stageCompletion = Effect.fnUntraced(function* (
  event: Extract<MilestoneEvent, { type: "thread.run_settled" }>,
  run: OrchestrationV2Run,
) {
  yield* nukoStageWorkerEnds(yield* SqlClient.SqlClient, [
    {
      sequence: run.ordinal,
      commandId: null,
      event: {
        id: EventId.make(`completion:${run.id}`),
        type: "run.updated",
        threadId: run.threadId,
        runId: event.runId,
        occurredAt: run.completedAt!,
        payload: run,
      },
    },
  ]);
});

/** A turn that ended, staged as the event transaction stages it. */
export const completeFixtureMilestone = Effect.fnUntraced(function* (
  id: string,
  thread: ThreadId,
  outcome: "completed" | "failed" | "cancelled" = "completed",
) {
  const ended = milestone(id, { threadId: thread });
  if (ended.type !== "thread.run_settled") return yield* Effect.die("expected a run settlement");
  const event = { ...ended, outcome };
  const at = DateTime.makeUnsafe(event.occurredAt);
  yield* stageCompletion(event, {
    id: event.runId,
    threadId: thread,
    ordinal: 1,
    status: outcome,
    providerInstanceId: model.instanceId,
    modelSelection: model,
    providerThreadId: null,
    rootNodeId: null,
    activeAttemptId: null,
    userMessageId: MessageId.make(`input:${id}`),
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  });
  return event;
});

let fixtureId = 0;

export const setupWorker = (leaderTitle?: string) => {
  const key = fixtureId++;
  const orchestration = makeOrchestration();
  const leader = orchestration.addThread(`bot-local-progress-${key}`, {
    botConfig: bot,
    ...(leaderTitle === undefined ? {} : { title: leaderTitle }),
  });
  const worker = orchestration.addThread(`worker-local-progress-${key}`, {
    groupedUnderThreadId: leader.id,
    pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
  });
  const recorded = new Map<RunId, OrchestrationV2Run>();
  const record = Effect.fn("test.recordWorkerRun")(function* (
    ordinal: number,
    origin: "owner" | "monitor" | "delegated" | ThreadId,
    text = "The build still has work to do.",
    staged = true,
    /** How the turn ended. A restart that cuts a turn ends it as cancelled. */
    outcome: "completed" | "failed" | "cancelled" | "interrupted" = "completed",
  ) {
    const event = milestone(`worker-${ordinal}`, { threadId: worker.id });
    if (event.type !== "thread.run_settled") return yield* Effect.die("expected a settled run");
    const now = yield* DateTime.now;
    const inputId = MessageId.make(`worker-input-${ordinal}`);
    const run: OrchestrationV2Run = {
      id: event.runId,
      threadId: worker.id,
      ordinal,
      status: outcome,
      providerInstanceId: model.instanceId,
      userMessageId: inputId,
      startedAt: now,
      completedAt: now,
      modelSelection: model,
      providerThreadId: null,
      rootNodeId: null,
      activeAttemptId: null,
      requestedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    };
    recorded.set(event.runId, run);
    if (staged) yield* stageCompletion(event, run);
    orchestration.workerRuns.set(event.runId, {
      threadId: worker.id,
      run,
      messages: [
        {
          id: inputId,
          role: "user",
          createdBy: origin === "owner" ? "user" : "agent",
          creationSource: origin === "owner" ? "web" : "server",
          ...(origin === "monitor"
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "CI still running",
                },
              }
            : origin === "delegated"
              ? {
                  delegatedCompletion: {
                    parentRunId: RunId.make("worker-1"),
                    generation: ordinal,
                    taskIds: [NodeId.make(`task-${ordinal}`)],
                  },
                }
              : origin !== "owner"
                ? { senderThreadId: origin }
                : {}),
        },
        { role: "assistant", streaming: false, text },
      ],
    });
    worker.latestRunId = event.runId;
    return { ...event, outcome, occurredAt: DateTime.formatIso(now) };
  });
  /** The continuation recovery dispatched for the cut run `source`: `run` is its turn. */
  const continues = (source: RunId, run: RunId, fields: Partial<OrchestrationV2Run> = {}) => {
    const cut = orchestration.workerRuns.get(source)!;
    cut.messages = [
      ...cut.messages,
      { id: MessageId.make(`message:restart-continuation:${source}`), runId: run },
    ];
    const entry = orchestration.workerRuns.get(run)!;
    entry.run = { ...entry.run, restartContinuationOfRunId: source, ...fields };
  };
  /** The event transaction stages a turn's end as the turn ends. */
  const stage = (event: Extract<MilestoneEvent, { type: "thread.run_settled" }>) =>
    stageCompletion(event, recorded.get(event.runId)!);
  return { orchestration, leader, worker, record, continues, stage };
};

export const restartTestServices = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-bot-recovery-",
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

export const releaseWorkerEnd = (bots: BotService.BotService["Service"], threadId: ThreadId) =>
  bots
    .settledAfterBackgroundWork({
      type: "provider-thread.updated",
      threadId,
    } as OrchestrationV2DomainEvent)
    .pipe(
      Effect.flatMap((event) =>
        event === undefined ? Effect.void : bots.handleMilestone(event, true),
      ),
    );

export const recoverEnds = (bots: BotService.BotService["Service"]) =>
  bots.recoverWorkerEnds((event) => bots.handleMilestone(event, true));

export const completionTask = (
  worker: ThreadId,
  runId: RunId,
  at: DateTime.Utc,
  status: OrchestrationV2Subagent["status"],
  state: "pending" | "claimed",
): OrchestrationV2Subagent => ({
  id: NodeId.make("review"),
  origin: "app_owned",
  createdBy: "agent",
  threadId: worker,
  runId,
  parentNodeId: NodeId.make("review"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: model.instanceId,
  providerThreadId: null,
  childThreadId: ThreadId.make("child"),
  nativeTaskRef: null,
  prompt: "Review the change",
  title: null,
  model: null,
  status,
  result: "Review result",
  startedAt: at,
  completedAt: at,
  updatedAt: at,
  completionWake: "settled_only",
  completionDelivery: { state, observedByRunId: null },
});
