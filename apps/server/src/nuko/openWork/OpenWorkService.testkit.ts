/** Shared fixtures for OpenWorkService.test.ts and its moved regression tests. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import {
  NUKO_BOT_CHAT_WS_METHODS,
  NukoListedOpenWorkDismissInput,
} from "@t3tools/contracts/nuko/botChat";
import type { NukoOpenWorkItem } from "@t3tools/contracts/nuko/openWork";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as BotService from "../../bots/BotService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { nukoBotChatRpcHandlers } from "../botChat/rpc.ts";
import * as OpenWork from "./OpenWorkService.ts";

export const bot = ThreadId.make("thread-bot");

export const other = ThreadId.make("thread-other-bot");

export const worker = ThreadId.make("thread-worker");

export const botRun = RunId.make("run-bot-1");

export const workerRun = RunId.make("run-worker-1");

export const remote = EnvironmentId.make("env-remote");

export const MINUTE = 60_000;

export const START = Date.UTC(2026, 10, 29, 14);

export const iso = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

export interface Shell {
  id: ThreadId;
  title: string;
  lineage: { parentThreadId: null };
  botConfig: {
    enabled: true;
    reportsTo?: ThreadId;
    chief?: true;
    openWork?: ReadonlyArray<NukoOpenWorkItem>;
    openWorkHidden?: number;
  } | null;
  archivedAt: string | null;
  deletedAt: string | null;
  activeRunId: RunId | null;
  pendingRuntimeRequest?: { readonly id: string } | null;
}

export interface Start {
  text: string;
  createdBy: "user" | "agent";
  creationSource: "web" | "server";
  senderThreadId?: ThreadId;
}

export const world = (chats?: Layer.Layer<ThreadManagementService.ThreadManagementService>) => {
  const shells = new Map<ThreadId, Shell>([
    [
      bot,
      {
        lineage: { parentThreadId: null },
        id: bot,
        title: "Nico",
        botConfig: { enabled: true },
        archivedAt: null,
        deletedAt: null,
        activeRunId: botRun,
      },
    ],
    [
      other,
      {
        lineage: { parentThreadId: null },
        id: other,
        title: "Ana",
        botConfig: { enabled: true },
        archivedAt: null,
        deletedAt: null,
        activeRunId: null,
      },
    ],
    [
      worker,
      {
        lineage: { parentThreadId: null },
        id: worker,
        title: "Fix flaky login test",
        botConfig: null,
        archivedAt: null,
        deletedAt: null,
        activeRunId: workerRun,
      },
    ],
  ]);
  const runs = new Map<
    string,
    {
      ordinal: number;
      status: string;
      restartContinuationOfRunId?: RunId;
      startedAt?: null;
      completedAt?: DateTime.Utc;
      queueHeld?: boolean;
      restartCancelledBackgroundWork?: ReadonlyArray<{ kind: string }>;
    }
  >([[`${worker}:${workerRun}`, { ordinal: 1, status: "running" }]]);
  const starts = new Map<string, Start>([
    [
      `${bot}:${botRun}`,
      { text: "Fix the login test and tell me", createdBy: "user", creationSource: "web" },
    ],
  ]);
  const continuations = new Map<RunId, RunId>();
  const stops = new Set<RunId>();
  const sent = new Map<string, Array<{ text: string; at: number }>>();
  const replies = new Map<string, Array<{ text: string; at: number }>>();
  const wakes: Array<BotService.BotWake> = [];
  const messaged: Array<{ threadId: ThreadId; kind: unknown }> = [];
  const refuseWakes = { now: false };
  const ownerRuns = new Set<string>();
  const wakeRuns = new Set<string>();
  /** Delegated tasks on each Bot thread, and the completion notices that carried their results. */
  const tasks = new Map<
    ThreadId,
    Array<{
      id: string;
      childThreadId: ThreadId;
      completionDelivery: { state: string; observedByRunId: RunId | null };
    }>
  >();
  const notices = new Map<
    ThreadId,
    Array<{ runId: RunId; delegatedCompletion: { taskIds: ReadonlyArray<string> } }>
  >();
  const runUserMessages = new Map<
    string,
    Array<{
      id: MessageId;
      role: "user";
      text: string;
      createdBy: "user" | "agent";
      creationSource: "web" | "server" | "mcp";
      senderThreadId?: ThreadId;
      at: number;
    }>
  >();
  const steeredOwnerRuns = new Set<RunId>();

  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed((shells.get(threadId) ?? null) as never),
    getThreadRecords: ((
      threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      filter: { messageRunIds?: ReadonlyArray<RunId> } = {},
    ) => {
      const run = filter.messageRunIds?.[0];
      const woken = run !== undefined && wakeRuns.has(run);
      const steered = run !== undefined && steeredOwnerRuns.has(run);
      if (run === undefined || (!ownerRuns.has(run) && !woken && !steered))
        return Effect.succeed({ runs: [], turnItems: [], messages: [] } as never);
      return Effect.succeed({
        runs: [
          { id: run, ordinal: 1, startedAt: DateTime.makeUnsafe(START - 2), completedAt: null },
        ],
        turnItems: [
          { type: "user_message", inputIntent: "turn_start", messageId: `m-${run}`, ordinal: 0 },
          ...(steered
            ? [
                {
                  type: "user_message",
                  inputIntent: "steer",
                  messageId: `m-${run}-steer`,
                  ordinal: 1,
                },
              ]
            : []),
        ],
        messages: [
          {
            id: `m-${run}`,
            threadId,
            runId: run,
            role: "user",
            createdBy: woken || steered ? "agent" : "user",
            creationSource: woken || steered ? "server" : "web",
            text: "How did it go?",
            attachments: [],
            createdAt: DateTime.makeUnsafe(START - 2),
          },
          ...(steered
            ? [
                {
                  id: `m-${run}-steer`,
                  threadId,
                  runId: run,
                  role: "user",
                  createdBy: "user",
                  creationSource: "web",
                  text: "Report on that task too.",
                  attachments: [],
                  createdAt: DateTime.makeUnsafe(START - 1),
                },
              ]
            : []),
        ],
      } as never);
    }) as never,
    dispatch: ((command: {
      threadId: ThreadId;
      botMessagedAt?: string;
      nukoBotChain?: { openWork?: unknown; openWorkHidden?: unknown; messagedKind?: unknown };
    }) =>
      Effect.sync(() => {
        const shell = shells.get(command.threadId);
        if (command.botMessagedAt !== undefined)
          messaged.push({ threadId: command.threadId, kind: command.nukoBotChain?.messagedKind });
        const openWork = command.nukoBotChain?.openWork;
        if (shell?.botConfig != null && openWork !== undefined) {
          const { openWork: _old, ...rest } = shell.botConfig;
          shell.botConfig =
            openWork === null
              ? rest
              : { ...rest, openWork: openWork as ReadonlyArray<NukoOpenWorkItem> };
        }
        return {} as never;
      })) as never,
  });
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    findThread: (id) => Effect.succeed((shells.get(id) ?? null) as never),
    listBots: () =>
      Effect.succeed(
        [...shells.values()]
          .filter((shell) => shell.botConfig != null && shell.archivedAt === null)
          .map((shell) => ({ threadId: shell.id, title: shell.title })),
      ),
    getRun: (threadId, runId) => {
      const run = runs.get(`${threadId}:${runId}`);
      // A run's userMessageId is required; it names the message getRunMessage returns.
      return Effect.succeed(
        (run === undefined
          ? undefined
          : { id: runId, userMessageId: MessageId.make(`start-${runId}`), ...run }) as never,
      );
    },
    hasRunInterruptRequest: (_threadId, runId) => Effect.succeed(stops.has(runId)),
    getMessagesById: (_threadId, ids) =>
      Effect.succeed(
        new Map(
          ids.flatMap((id) => {
            const source = id.replace("message:restart-continuation:", "") as RunId;
            const runId = continuations.get(source);
            return runId === undefined ? [] : [[id, { id, runId } as never] as const];
          }),
        ),
      ),
    getRunMessage: (threadId, runId) => {
      const entry = starts.get(`${threadId}:${runId}`);
      return Effect.succeed(
        (entry === undefined
          ? undefined
          : { id: MessageId.make(`start-${runId}`), ...entry }) as never,
      );
    },
    getThreadRecords: ((
      threadId: ThreadId,
      fields: ReadonlyArray<string>,
      filter: {
        turnItemRunId?: RunId;
        messageRunIds?: ReadonlyArray<RunId>;
        messageRoles?: ReadonlyArray<string>;
        messageIds?: ReadonlyArray<MessageId>;
        runIds?: ReadonlyArray<RunId>;
        subagentChildThreadIds?: ReadonlyArray<ThreadId>;
        delegatedTaskMessagesOnly?: true;
      } = {},
    ) =>
      Effect.succeed(
        (fields.includes("subagents")
          ? {
              subagents: (tasks.get(threadId) ?? []).filter((task) =>
                filter.subagentChildThreadIds?.includes(task.childThreadId),
              ),
            }
          : filter.delegatedTaskMessagesOnly === true
            ? { messages: notices.get(threadId) ?? [] }
            : fields.includes("runs")
              ? {
                  runs: [...runs]
                    .filter(([key]) => key.startsWith(`${threadId}:`))
                    .map(([key, run]) => {
                      const id = key.slice(threadId.length + 1);
                      return { id, userMessageId: MessageId.make(`start-${id}`), ...run };
                    })
                    .filter((run) => filter.runIds?.includes(run.id as RunId) ?? true),
                  providerTurns: [],
                  turnItems: [],
                }
              : fields.includes("turnItems")
                ? {
                    turnItems: (sent.get(`${threadId}:${filter.turnItemRunId}`) ?? []).map(
                      (entry) => ({
                        type: "dynamic_tool",
                        toolName: "mcp__t3-code__send_to_user",
                        output: { structuredContent: { sentMessage: entry.text } },
                        completedAt: DateTime.makeUnsafe(entry.at),
                        updatedAt: DateTime.makeUnsafe(entry.at),
                      }),
                    ),
                  }
                : filter.messageRoles?.includes("user")
                  ? {
                      messages: (filter.messageRunIds ?? []).flatMap((runId) => {
                        const explicit = runUserMessages.get(`${threadId}:${runId}`);
                        if (explicit !== undefined) {
                          return explicit.map((entry) => ({
                            ...entry,
                            threadId,
                            runId,
                            createdAt: DateTime.makeUnsafe(entry.at),
                            updatedAt: DateTime.makeUnsafe(entry.at),
                            streaming: false,
                            attachments: [],
                          }));
                        }
                        if (ownerRuns.has(runId)) {
                          return [
                            {
                              id: MessageId.make(`m-${runId}`),
                              threadId,
                              runId,
                              role: "user",
                              createdBy: "user",
                              creationSource: "web",
                              text: "How did it go?",
                              attachments: [],
                              createdAt: DateTime.makeUnsafe(START - 2),
                              updatedAt: DateTime.makeUnsafe(START - 2),
                              streaming: false,
                            },
                          ];
                        }
                        return [];
                      }),
                    }
                  : {
                      messages: (replies.get(`${threadId}:${filter.messageRunIds?.[0]}`) ?? []).map(
                        (entry, index) => ({
                          id: MessageId.make(`reply-${filter.messageRunIds?.[0] ?? "r"}-${index}`),
                          role: "assistant",
                          text: entry.text,
                          streaming: false,
                          createdAt: DateTime.makeUnsafe(entry.at),
                          updatedAt: DateTime.makeUnsafe(entry.at),
                        }),
                      ),
                    }) as never,
      )) as never,
  });
  const bots = Layer.mock(BotService.BotService)({
    isBot: (threadId) => {
      const shell = shells.get(threadId);
      return Effect.succeed(
        shell?.botConfig != null && shell.archivedAt === null && shell.deletedAt === null,
      );
    },
    wakeLinkedLaunch: (wake) =>
      Effect.sync(() => {
        const shell = shells.get(wake.botThreadId);
        if (refuseWakes.now || shell?.archivedAt !== null || shell.deletedAt !== null) return false;
        wakes.push(wake);
        return true;
      }),
  });
  const dependencies = Layer.mergeAll(
    chats ?? threads,
    projections,
    bots,
    NodeCrypto.layer,
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-home")),
    }),
  );
  const start = <A, E>(use: (service: OpenWork.OpenWork["Service"]) => Effect.Effect<A, E>) =>
    OpenWork.OpenWork.pipe(
      Effect.flatMap(use),
      Effect.provide(OpenWork.layer.pipe(Layer.provide(dependencies))),
    );
  return {
    shells,
    runs,
    continuations,
    stops,
    starts,
    sent,
    replies,
    wakes,
    messaged,
    refuseWakes,
    ownerRuns,
    wakeRuns,
    steeredOwnerRuns,
    runUserMessages,
    tasks,
    notices,
    start,
  };
};

export const sendMessage = (sender: ThreadId, target: ThreadId, runId: RunId, id = "message-1") =>
  ({
    type: "message.updated",
    threadId: target,
    payload: {
      id,
      threadId: target,
      runId,
      role: "user",
      text: "Fix the flaky login test.",
      senderThreadId: sender,
    },
  }) as unknown as OrchestrationV2DomainEvent;

export const settled = (threadId: ThreadId, runId: RunId, outcome = "completed") =>
  ({ type: "thread.run_settled", threadId, runId, outcome }) as unknown as MilestoneEvent;

export const openWorkOf = (shell: Shell | undefined) =>
  (shell?.botConfig?.openWork ?? []).filter((item) => item.state !== "closed");

export const provideSql = Effect.provide(SqlitePersistence.layerMemory);

export const prProjection = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);

export const decodeListedDismiss = Schema.decodeUnknownSync(NukoListedOpenWorkDismissInput);

export const dismissTag = NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork;

const dismissGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof dismissTag> =>
      tag !== dismissTag,
  ),
);

export const dismissClient = (service: OpenWork.OpenWork["Service"], operate: boolean) =>
  Effect.gen(function* () {
    const handlers = yield* nukoBotChatRpcHandlers({} as AuthenticatedSession).pipe(
      Effect.provideService(OpenWork.OpenWork, service),
    );
    return yield* RpcTest.makeClient(dismissGroup).pipe(
      Effect.provide(
        Layer.mergeAll(
          dismissGroup.toLayerHandler(dismissTag, handlers[dismissTag]),
          RpcAuthorization.layer(
            operate
              ? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope]
              : [AuthOrchestrationReadScope],
          ),
        ),
      ),
    );
  });

export const remoteRun = (n: number) => RunId.make(`run-remote-${n}`);

export const linkedAt = {
  botThreadId: bot,
  environmentId: remote,
  threadId: worker,
  runId: remoteRun(1),
};

export const linkedScope = { environmentId: remote } as unknown as McpInvocationScope;

export const peerRead = (latest: number, active: boolean) =>
  ({
    thread: {
      title: "Audit",
      pendingRequestCount: 0,
      latestRunId: remoteRun(latest),
      activeRunId: active ? remoteRun(latest) : null,
      pendingBackgroundTasks: [],
    },
    recentRuns: Array.from({ length: latest }, (_, i) => ({
      runId: remoteRun(latest - i),
      ordinal: latest - i,
      status: i === 0 && active ? "running" : "completed",
    })),
    items: [],
    hasMore: false,
  }) as unknown as OrchestratorMcpThreadReadResult;

// nuko: the Dec 7 duplicate notices. Two research delegates ended inside a turn Alex started,
// and that turn's reply gave him the combined answer; Nuko then woke the Bot once per delegate to
// tell him again, and refused the mark unless it did.
export const delegateA = ThreadId.make("thread-delegate-opus");

export const delegateB = ThreadId.make("thread-delegate-neon");

const delegateRunA = RunId.make("run-delegate-opus");

const delegateRunB = RunId.make("run-delegate-neon");

/**
 * Alex's turn starts both delegates, and both end five minutes later. A delegate's own settle
 * never reaches open work (its milestones skip delegate children), so unless `seen` the items
 * stay running until something reconciles them.
 */
export const startDelegates = (
  w: ReturnType<typeof world>,
  service: OpenWork.OpenWork["Service"],
  seen = true,
) =>
  Effect.gen(function* () {
    w.ownerRuns.add(botRun);
    for (const [thread, run, title] of [
      [delegateA, delegateRunA, "Research on Opus"],
      [delegateB, delegateRunB, "Research on Neon"],
    ] as const) {
      w.shells.set(thread, {
        lineage: { parentThreadId: null },
        id: thread,
        title,
        botConfig: null,
        archivedAt: null,
        deletedAt: null,
        activeRunId: run,
      });
      w.runs.set(`${thread}:${run}`, { ordinal: 1, status: "running" });
      yield* service.onDomainEvent(sendMessage(bot, thread, run, `message-${thread}`));
    }
    const ids = openWorkOf(w.shells.get(bot)).map((item) => item.id);
    assert.lengthOf(ids, 2);
    yield* TestClock.adjust(5 * MINUTE);
    for (const [thread, run] of [
      [delegateA, delegateRunA],
      [delegateB, delegateRunB],
    ] as const) {
      w.runs.set(`${thread}:${run}`, {
        ordinal: 1,
        status: "completed",
        completedAt: DateTime.makeUnsafe(START + 5 * MINUTE),
      });
      w.shells.get(thread)!.activeRunId = null;
      if (seen) yield* service.onMilestone(settled(thread, run));
    }
    assert.deepStrictEqual(
      openWorkOf(w.shells.get(bot)).map((item) => item.state),
      seen ? ["ended", "ended"] : ["running", "running"],
    );
    return ids;
  });
