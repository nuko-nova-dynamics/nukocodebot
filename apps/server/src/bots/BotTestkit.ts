import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotService from "./BotService.ts";
import { BotWakeBatchWindowMs } from "../nuko/botWakeBatch.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";

export const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
};

export interface SentMessage {
  readonly threadId: ThreadId;
  readonly commandId: string;
  readonly text: string;
}

/** The thread fields Bots read; tests change them in place. */
export interface FakeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: "full-access";
  readonly lineage: { readonly parentThreadId: ThreadId | null };
  botConfig: ThreadBotConfig | null;
  groupedUnderThreadId: ThreadId | null;
  activeRunId: RunId | null;
  latestRunId?: RunId;
  pendingBackgroundTasks?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  pullRequests?: OrchestrationV2AppThread["pullRequests"];
  settledOverride: "settled" | null;
  archivedAt: string | null;
  deletedAt: string | null;
}

export interface LaunchedThread {
  readonly creationSource: ThreadLaunchService.ThreadLaunchInput["creationSource"];
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly text: string | undefined;
}

/** The orchestration Bots drive, recording what they were asked to do. */
export const makeOrchestration = () => {
  const threads = new Map<ThreadId, FakeThread>();
  const dispatched: Array<OrchestrationV2ServerCommand & { readonly threadId?: ThreadId }> = [];
  const sent: Array<SentMessage> = [];
  /** `failures`: how many sends fail before any is recorded, like a wake lost to a write error. */
  const onSend = { notify: Effect.void, failures: 0 };
  const launched: Array<LaunchedThread> = [];
  const subagents = new Map<ThreadId, ReadonlyArray<OrchestrationV2Subagent>>();
  const runtimeRequests = new Map<string, OrchestrationV2RuntimeRequest>();
  /** Runs a person or Bot pressed Stop on. */
  const stops = new Set<RunId>();
  const workerRuns = new Map<
    RunId,
    {
      threadId: ThreadId;
      run: Pick<
        OrchestrationV2Run,
        | "id"
        | "userMessageId"
        | "startedAt"
        | "completedAt"
        | "ordinal"
        | "delegatedCompletion"
        | "status"
        | "providerInstanceId"
        | "queueHeld"
        | "restartContinuationOfRunId"
        | "restartCancelledBackgroundWork"
      >;
      messages: ReadonlyArray<Partial<OrchestrationV2ConversationMessage>>;
      turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    }
  >();

  const addThread = (id: string, fields: Partial<Omit<FakeThread, "id">> = {}): FakeThread => {
    const thread: FakeThread = {
      id: ThreadId.make(id),
      projectId: ProjectId.make("project:a"),
      title: id,
      modelSelection: model,
      runtimeMode: "full-access",
      lineage: { parentThreadId: null },
      botConfig: null,
      groupedUnderThreadId: null,
      activeRunId: null,
      settledOverride: null,
      archivedAt: null,
      deletedAt: null,
      ...fields,
    };
    threads.set(thread.id, thread);
    return thread;
  };
  const asAppThread = (thread: FakeThread | undefined) =>
    (thread ?? null) as OrchestrationV2AppThread | null;

  const runsFor = (threadId: ThreadId) =>
    [...workerRuns.values()]
      .filter((entry) => entry.threadId === threadId)
      .sort((a, b) => b.run.ordinal - a.run.ordinal);

  const layer = Layer.mergeAll(
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.sync(() => {
          const threadId = input.threadId!;
          addThread(threadId, {
            projectId: input.projectId,
            title: input.title,
            botConfig: input.botConfig ?? null,
          });
          launched.push({
            threadId,
            projectId: input.projectId,
            text: input.initialMessage?.text,
            creationSource: input.creationSource,
          });
          return { threadId } as ThreadLaunchService.ThreadLaunchResult;
        }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed((threads.get(threadId) ?? null) as never),
      getThreadRecords: (_threadId, _fields, filter) => {
        const ids = filter?.runIds ?? filter?.messageRunIds;
        const result = runsFor(_threadId).filter(
          ({ run }) => ids === undefined || ids.includes(run.id),
        );
        return Effect.succeed({
          runs: result.map(({ run }) => run),
          messages: result.flatMap(({ messages }) => messages),
        } as never);
      },
      getThreadProjection: (threadId) => {
        const thread = threads.get(threadId);
        return thread === undefined
          ? Effect.die(`no thread ${threadId}`)
          : Effect.succeed({ thread, runs: [], attempts: [] } as never);
      },
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command as never);
          if (command.type === "thread.metadata.update" && command.groupedUnderThreadId) {
            threads.get(command.threadId)!.groupedUnderThreadId = command.groupedUnderThreadId;
          }
          return { sequence: dispatched.length, storedEvents: [] };
        }),
      sendToThread: (input) =>
        Effect.suspend(() => {
          if (onSend.failures > 0) {
            onSend.failures -= 1;
            return Effect.die(new Error("send failed"));
          }
          sent.push({ threadId: input.threadId, commandId: input.commandId, text: input.text });
          return Effect.succeed({} as ThreadManagementService.ThreadManagementSendResult);
        }).pipe(Effect.tap(() => onSend.notify)),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      findThread: (threadId) => Effect.succeed(asAppThread(threads.get(threadId))),
      getThread: (threadId) => {
        const thread = asAppThread(threads.get(threadId));
        return thread === null ? Effect.die(`no thread ${threadId}`) : Effect.succeed(thread);
      },
      getThreadShell: (threadId) => Effect.succeed((threads.get(threadId) ?? null) as never),
      getRuntimeRequest: (threadId, requestId) =>
        Effect.succeed(runtimeRequests.get(`${threadId}:${requestId}`)),
      listGroupedWorkerIds: (threadId) =>
        Effect.succeed(
          [...threads.values()]
            .filter((thread) => thread.groupedUnderThreadId === threadId)
            .map((thread) => thread.id),
        ),
      listWorkingThreadIds: () =>
        Effect.succeed(
          new Set(
            [...threads.values()]
              .filter((thread) => thread.activeRunId !== null)
              .map((thread) => thread.id),
          ),
        ),
      getThreadRecords: (threadId, _fields, filter) => {
        const runs = runsFor(threadId);
        return Effect.succeed({
          runs: runs
            .filter(({ run }) => filter?.runIds === undefined || filter.runIds.includes(run.id))
            .map(({ run }) => run),
          subagents: (subagents.get(threadId) ?? []).filter(
            (task) =>
              filter?.subagentRunIds === undefined ||
              (task.runId !== null && filter.subagentRunIds.includes(task.runId)),
          ),
          turnItems: runs
            .flatMap(({ turnItems }) => turnItems ?? [])
            .filter(
              (item) => filter?.turnItemRunId === undefined || item.runId === filter.turnItemRunId,
            ),
          providerThreads: [],
          providerTurns: [],
          messages: runs
            .flatMap(({ messages }) => messages)
            .filter(
              (message) =>
                filter?.messageIds !== undefined &&
                message.id !== undefined &&
                filter.messageIds.includes(message.id),
            ),
        } as never);
      },
      getMessagesById: (threadId, ids) =>
        Effect.succeed(
          new Map(
            ids.flatMap((id) => {
              const saved = runsFor(threadId)
                .flatMap(({ messages }) => messages)
                .find((message) => message.id === id);
              if (saved !== undefined)
                return [[id, saved as OrchestrationV2ConversationMessage] as const];
              return sent.some(
                (message) => message.threadId === threadId && message.commandId === id,
              )
                ? [[MessageId.make(id), {} as OrchestrationV2ConversationMessage] as const]
                : [];
            }),
          ),
        ),
      getRun: (threadId, runId) =>
        Effect.succeed(runsFor(threadId).find(({ run }) => run.id === runId)?.run as never),
      getRunMessage: () => Effect.undefined,
      hasRunInterruptRequest: (_threadId, runId) => Effect.succeed(stops.has(runId)),
      listApprovalQuestions: () =>
        Effect.succeed(
          [...threads.values()].flatMap((thread) =>
            (thread.botConfig?.approvalQuestions ?? [])
              .filter((asked) => asked.environmentId === undefined)
              .map((asked) => ({
                ...asked,
                botId: thread.id,
              })),
          ),
        ),
      listBots: () =>
        Effect.succeed(
          [...threads.values()]
            .filter((thread) => thread.botConfig != null && thread.archivedAt === null)
            .map((thread) => ({ threadId: thread.id, title: thread.title })),
        ),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/unused",
      ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("project:scratch") }),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env:here")),
    }),
  );
  return {
    threads,
    dispatched,
    sent,
    launched,
    addThread,
    layer,
    workerRuns,
    subagents,
    runtimeRequests,
    stops,
    onSend,
  };
};

/** Wakes go out one by one, as they did before batching; batching tests set a window. */
export const botLayer = (orchestration: ReturnType<typeof makeOrchestration>, wakeWindowMs = 0) =>
  BotService.layer.pipe(
    Layer.provideMerge(orchestration.layer),
    Layer.provide(Layer.succeed(BotWakeBatchWindowMs, wakeWindowMs)),
  );

/** The Bot service over one fake orchestration and a fresh base directory. */
export const provideBots = (
  orchestration: ReturnType<typeof makeOrchestration>,
  wakeWindowMs = 0,
) =>
  Effect.provide(
    botLayer(orchestration, wakeWindowMs).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-bots-test-" })),
      Layer.provideMerge(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SqlitePersistence.layerMemory),
      ),
    ),
  );
