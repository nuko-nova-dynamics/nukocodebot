import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2CreationSource,
  OrchestrationV2DomainEvent,
  OrchestrationV2Notification,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2RestartCancelledBackgroundWork,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { routineScheduledTasks } from "./routineTasks.ts";
import * as RoutineService from "./RoutineService.ts";

export const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5",
};
export const botId = ThreadId.make("thread:bot");
export const scratch = ProjectId.make("project:scratch");
export const acme = ProjectId.make("project:acme");

interface FakeThread {
  readonly id: ThreadId;
  title: string;
  projectId: ProjectId;
  lineage: { readonly parentThreadId: null };
  botConfig: ThreadBotConfig | null;
  groupedUnderThreadId: ThreadId | null;
  archivedAt: string | null;
  deletedAt: string | null;
  modelSelection: ModelSelection;
  runtimeMode: "full-access";
  activeRunId: RunId | null;
  pendingBackgroundTasks: Array<OrchestrationV2PendingBackgroundTask>;
  pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
}

interface FakeRun {
  readonly id: RunId;
  readonly ordinal: number;
  readonly userMessageId: MessageId;
  startedAt: DateTime.Utc | null;
  completedAt?: DateTime.Utc;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  restartContinuationOfRunId?: RunId;
  manualContinuationOfRunId?: RunId;
  usageLimitContinuationOfRunId?: RunId;
  restartCancelledBackgroundWork?: ReadonlyArray<OrchestrationV2RestartCancelledBackgroundWork>;
  modelSelection?: ModelSelection;
  rootNodeId?: string;
}

interface FakeMessage {
  readonly id: MessageId;
  readonly runId: RunId | null;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: DateTime.Utc;
  readonly createdBy: "user" | "agent";
  readonly creationSource: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly notification?: OrchestrationV2Notification;
  readonly delegatedCompletion?: { readonly parentRunId: RunId };
}

/** Threads, runs and messages the routine code reads and writes, kept in memory. */
export const makeRoutineWorld = () => {
  const threads = new Map<ThreadId, FakeThread>();
  const runs = new Map<ThreadId, Array<FakeRun>>();
  const messages = new Map<ThreadId, Array<FakeMessage>>();
  const turnItems = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>();
  const launched: Array<ThreadLaunchService.ThreadLaunchInput> = [];
  const sent: Array<{
    readonly commandId: string;
    readonly text: string;
    readonly createdBy: string;
  }> = [];
  const posted = new Map<string, { readonly threadId: ThreadId; readonly text: string }>();
  const deletedProjects = new Set<ProjectId>();
  /** Commands the routine service dispatched to the orchestrator. */
  const dispatched: Array<{ readonly type: string } & Record<string, unknown>> = [];
  /** Domain events the routine service follows once the server is up. */
  const domainEvents = Effect.runSync(Queue.unbounded<OrchestrationV2DomainEvent>());
  /** Offered each time the service asks for its next domain event, so after the last one ended. */
  const domainEventsIdle = Effect.runSync(Queue.unbounded<void>());
  /** Each sent text, so a test can await a send made by a background fiber. */
  const sentTexts = Effect.runSync(Queue.unbounded<string>());
  const visited: Array<ThreadId> = [];
  const settledThreads: Array<ThreadId> = [];
  /** Called after each launch, so a test can await one it did not start itself. */
  const onLaunch: Array<() => void> = [];
  let clock = 1;
  /** When false, a wake or a posted message is lost before it reaches the Bot's thread. */
  let deliverWakes = true;
  let failBotProjections = 0;
  let failProjectRead = false;
  /** When set, every launch fails creating its thread with this cause. */
  let launchFailure: unknown = null;
  let launchHold: Promise<void> | null = null;
  let launchesHang = false;
  const threadShellFaults = new Map<ThreadId, { limit: number; used: number }>();

  const addThread = (id: ThreadId, fields: Partial<Omit<FakeThread, "id">> = {}) => {
    const thread: FakeThread = {
      id,
      title: String(id),
      projectId: scratch,
      lineage: { parentThreadId: null },
      botConfig: null,
      groupedUnderThreadId: null,
      archivedAt: null,
      deletedAt: null,
      modelSelection: model,
      runtimeMode: "full-access",
      activeRunId: null,
      pendingBackgroundTasks: [],
      ...fields,
    };
    threads.set(id, thread);
    return thread;
  };
  const bot = addThread(botId, {
    title: "Scout",
    botConfig: { enabled: true, muteChildren: false },
  });

  const addMessage = (threadId: ThreadId, message: Omit<FakeMessage, "createdAt">) => {
    const list = messages.get(threadId) ?? [];
    list.push({ ...message, createdAt: DateTime.makeUnsafe(clock++) });
    messages.set(threadId, list);
  };

  /** A worker's latest turn ends with `reply`, without anyone being told yet. */
  const restartHolds = new Map<RunId, { readonly done: Promise<void> }>();
  const finishRun = (
    threadId: ThreadId,
    status: FakeRun["status"],
    reply: string | null,
  ): FakeRun => {
    const run = (runs.get(threadId) ?? []).at(-1)!;
    run.status = status;
    const thread = threads.get(threadId);
    if (thread?.activeRunId === run.id) thread.activeRunId = null;
    if (reply !== null) {
      addMessage(threadId, {
        id: MessageId.make(`reply:${threadId}:${clock}`),
        runId: run.id,
        role: "assistant",
        text: reply,
        createdBy: "agent",
        creationSource: "provider",
      });
    }
    return run;
  };

  /**
   * Background work reports back into the worker and starts its next turn; "delegated" is an
   * async delegate's completion, which carries no notification.
   */
  const startReportRun = (
    threadId: ThreadId,
    source: OrchestrationV2Notification["source"] | "delegated" = { kind: "command" },
  ): FakeRun => {
    const list = runs.get(threadId)!;
    const messageId = MessageId.make(`report:${threadId}:${clock}`);
    const run: FakeRun = {
      id: RunId.make(`run:${threadId}:${list.length + 1}`),
      ordinal: list.length + 1,
      userMessageId: messageId,
      startedAt: DateTime.makeUnsafe(clock),
      status: "running",
    };
    list.push(run);
    threads.get(threadId)!.activeRunId = run.id;
    addMessage(threadId, {
      id: messageId,
      runId: run.id,
      role: "user",
      text: "Command finished",
      createdBy: "agent",
      creationSource: "server",
      ...(source === "delegated"
        ? { delegatedCompletion: { parentRunId: list[0]!.id } }
        : { notification: { source, outcome: "completed", summary: "Command finished" } }),
    });
    return run;
  };

  const baseLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
    launch: (input) =>
      Effect.suspend(() => {
        if (launchFailure !== null) {
          return Effect.fail(
            new ThreadLaunchService.ThreadLaunchError({
              operation: "create-thread",
              commandId: input.commandId,
              projectId: input.projectId,
              cause: launchFailure,
            }),
          );
        }
        if (launchesHang) return Effect.never;
        const launch = Effect.sync(() => launchSync(input));
        const hold = launchHold;
        return hold === null ? launch : Effect.promise(() => hold).pipe(Effect.andThen(launch));
      }),
    isNonGitProject: () => Effect.succeed(false),
  });

  const launchSync = (input: ThreadLaunchService.ThreadLaunchInput) => {
    const threadId = input.threadId!;
    launched.push(input);
    if (!threads.has(threadId)) {
      addThread(threadId, {
        title: input.title,
        projectId: input.projectId,
        groupedUnderThreadId: input.groupedUnderThreadId ?? null,
      });
      const messageId = input.initialMessage!.messageId!;
      const runId = RunId.make(`run:${threadId}`);
      runs.set(threadId, [
        {
          id: runId,
          ordinal: 1,
          userMessageId: messageId,
          startedAt: DateTime.makeUnsafe(clock),
          status: "running",
        },
      ]);
      addMessage(threadId, {
        id: messageId,
        runId,
        role: "user",
        text: input.initialMessage!.text,
        createdBy: input.createdBy === "user" ? "user" : "agent",
        creationSource: input.creationSource,
        ...(input.initialMessage!.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: input.initialMessage!.scheduledTaskId }),
      });
    }
    for (const listener of onLaunch.splice(0)) listener();
    return { threadId } as ThreadLaunchService.ThreadLaunchResult;
  };

  const threadManagement = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.suspend(() => {
        const fault = threadShellFaults.get(threadId);
        if (fault !== undefined) {
          fault.used += 1;
          if (fault.used >= fault.limit) threadShellFaults.delete(threadId);
          return Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId }));
        }
        return Effect.succeed((threads.get(threadId) ?? null) as never);
      }),
    // The scheduler's own follow-up of a run finds nothing to report.
    getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
    getThreadRecords: (threadId, fields, filter) =>
      Effect.sync(() => {
        if (fields.includes("turnItems" as never)) {
          return {
            turnItems: (turnItems.get(threadId) ?? []).filter(
              (item) =>
                (filter?.turnItemRunId === undefined || item.runId === filter.turnItemRunId) &&
                (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(item.type)) &&
                (filter?.turnItemStatuses === undefined ||
                  filter.turnItemStatuses.includes(item.status)),
            ),
          } as never;
        }
        if (fields.includes("runs" as never)) {
          const all = runs.get(threadId) ?? [];
          return {
            runs:
              filter?.runIds === undefined
                ? all
                : all.filter((run) => filter.runIds!.includes(run.id)),
          } as never;
        }
        const all = messages.get(threadId) ?? [];
        return {
          messages: all.filter(
            (message) =>
              (filter?.messageIds === undefined || filter.messageIds.includes(message.id)) &&
              (filter?.messageRunIds === undefined ||
                (message.runId !== null && filter.messageRunIds.includes(message.runId))) &&
              (filter?.messageRoles === undefined || filter.messageRoles.includes(message.role)),
          ),
        } as never;
      }),
    dispatch: (command) =>
      Effect.sync(() => {
        if (command.type === "thread.visit") visited.push(command.threadId);
        if (command.type === "thread.settle" || command.type === "thread.auto-settle") {
          settledThreads.push(command.threadId);
        }
        return { sequence: visited.length + settledThreads.length, storedEvents: [] } as never;
      }),
    sendToThread: (input) =>
      Effect.sync(() => {
        sent.push({ commandId: input.commandId, text: input.text, createdBy: input.createdBy });
        if (
          deliverWakes &&
          !(messages.get(input.threadId) ?? []).some((m) => m.id === input.messageId)
        ) {
          addMessage(input.threadId, {
            id: input.messageId,
            runId: null,
            role: "user",
            text: input.text,
            createdBy: input.createdBy === "user" ? "user" : "agent",
            creationSource: input.creationSource,
          });
        }
        return {} as ThreadManagementService.ThreadManagementSendResult;
      }).pipe(Effect.tap(() => Queue.offer(sentTexts, input.text))),
  });

  const projectedRuns = (threadId: ThreadId) =>
    (runs.get(threadId) ?? []).map((run) => ({
      completedAt: null,
      ...run,
      activeAttemptId: `attempt:${run.id}`,
    }));
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    findThread: (threadId) =>
      Effect.suspend(() => {
        if (threadId === botId && failBotProjections > 0) {
          failBotProjections -= 1;
          return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
        }
        return Effect.succeed((threads.get(threadId) ?? null) as never);
      }),
    listBots: () =>
      Effect.sync(() =>
        [...threads.values()]
          .filter((thread) => thread.botConfig !== null)
          .map((thread) => ({ threadId: thread.id, title: thread.title })),
      ),
    getRun: (threadId, runId) =>
      Effect.sync(() => projectedRuns(threadId).find((run) => run.id === runId) as never),
    getMessagesById: () => Effect.succeed(new Map()),
    hasRunInterruptRequest: () => Effect.succeed(false),
    getThreadRecords: (threadId) =>
      Effect.sync(
        () =>
          ({
            runs: projectedRuns(threadId),
            providerTurns: projectedRuns(threadId)
              .filter((run) => run.startedAt !== null)
              .map((run) => ({ runAttemptId: run.activeAttemptId, status: "completed" })),
            turnItems: turnItems.get(threadId) ?? [],
            subagents: [],
          }) as never,
      ),
  });

  const eventSink = Layer.mock(EventSink.EventSinkV2)({
    commitCommand: ({ commandId, threadId, events }) =>
      Effect.suspend(() => {
        if (!deliverWakes) return Effect.die(new Error("the event store is busy"));
        const committed = !posted.has(commandId);
        for (const event of committed ? events : []) {
          if (event.type !== "turn-item.updated" || event.payload.type !== "dynamic_tool") continue;
          const text = sentMessageFromToolItem(event.payload);
          if (text !== undefined) posted.set(commandId, { threadId, text });
        }
        return Effect.succeed({ committed, storedEvents: [] } as never);
      }),
  });

  const dependencies = Layer.mergeAll(
    baseLaunch,
    eventSink,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
    threadManagement,
    NodeCrypto.layer,
    Scheduler.layer,
    ManagedPolicy.layerTest(),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      ensureScratchProject: Effect.succeed({ projectId: scratch }),
      isScratchProject: (projectId) => Effect.succeed(projectId === scratch),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (projectId) =>
        Effect.suspend(() => {
          if (failProjectRead) {
            failProjectRead = false;
            return Effect.fail(
              new ProjectService.ProjectOperationError({
                operation: "read-project",
                projectId,
                cause: new Error("transient project read error"),
              }),
            );
          }
          return Effect.succeed(
            deletedProjects.has(projectId)
              ? Option.none()
              : Option.some({ id: projectId } as never),
          );
        }),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env:here")),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromEffectRepeat(
        Queue.offer(domainEventsIdle, undefined).pipe(Effect.andThen(Queue.take(domainEvents))),
      ),
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command as never);
          return { sequence: dispatched.length, storedEvents: [] } as never;
        }),
      awaitRestartContinuation: (run) => {
        const hold = restartHolds.get(run.id);
        return hold === undefined ? Effect.void : Effect.promise(() => hold.done);
      },
    }),
    projections,
    Layer.mock(EffectOutbox.EffectOutboxV2)({
      get: (effectId) =>
        Effect.sync(() =>
          restartHolds.has(RunId.make(effectId.replace("effect:restart-continuation:", "")))
            ? Option.some({ status: "pending" } as never)
            : Option.none(),
        ),
      enqueue: () => Effect.void,
    }),
    Layer.mock(SecretRequests.SecretRequests)({}),
  );

  /** The routine service over the real scheduled-task service and its routine decorator. */
  const layer = RoutineService.layer.pipe(
    Layer.provideMerge(routineScheduledTasks(ScheduledTaskService.layer, projections)),
    Layer.provideMerge(dependencies),
  );

  return {
    threads,
    runs,
    messages,
    turnItems,
    launched,
    sent,
    posted,
    /** Takes the next sent text, waiting for it. */
    nextSent: Queue.take(sentTexts),
    deletedProjects,
    visited,
    settledThreads,
    dispatched,
    /** Waits until the service follows domain events, once the server is up. */
    domainEventsStarted: Queue.take(domainEventsIdle),
    /** Hands the service a domain event and waits until it has handled it. */
    deliverDomainEvent: (event: OrchestrationV2DomainEvent) =>
      Queue.offer(domainEvents, event).pipe(Effect.andThen(Queue.take(domainEventsIdle))),
    onLaunch,
    bot,
    addThread,
    finishRun,
    startReportRun,
    failContinuationStart: (
      threadId: ThreadId,
      source: FakeRun,
      failure: { readonly class: string; readonly message: string },
    ) => {
      const failed = startReportRun(threadId, { kind: "system" });
      failed.restartContinuationOfRunId = source.id;
      failed.startedAt = null;
      finishRun(threadId, "failed", null);
      turnItems.set(threadId, [
        {
          type: "error",
          status: "failed",
          id: `error:${failed.id}`,
          runId: failed.id,
          ordinal: 1,
          updatedAt: DateTime.makeUnsafe(clock++),
          failure,
        } as never,
      ]);
      return failed;
    },
    /** A restart's continuation of this run stays pending until `release` (started or declined). */
    holdRestart: (runId: RunId) => {
      let release = () => {};
      const done = new Promise<void>((resolve) => {
        release = () => {
          restartHolds.delete(runId);
          resolve();
        };
      });
      restartHolds.set(runId, { done });
      return release;
    },
    setDeliverWakes: (value: boolean) => {
      deliverWakes = value;
    },
    failNextBotProjectionRead: (count = 1) => {
      failBotProjections = count;
    },
    failLaunches: (cause: unknown) => {
      launchFailure = cause;
    },
    holdLaunches: () => {
      let release = () => {};
      launchHold = new Promise((resolve) => {
        release = () => {
          launchHold = null;
          resolve();
        };
      });
      return release;
    },
    hangLaunches: (hang: boolean) => {
      launchesHang = hang;
    },
    failNextProjectRead: () => {
      failProjectRead = true;
    },
    failThreadShellReads: (threadId: ThreadId, limit = 1) => {
      const fault = { limit, used: 0 };
      threadShellFaults.set(threadId, fault);
      return () => fault.used;
    },
    layer,
  };
};

export const commandFor = (taskId: ScheduledTaskId, suffix: string) =>
  CommandId.make(`scheduled-task:${taskId}:${suffix}`);
