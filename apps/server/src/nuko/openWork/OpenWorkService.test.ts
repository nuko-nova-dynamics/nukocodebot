import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, beforeEach, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  GitRefName,
  MessageId,
  NUKO_BOT_CHAT_WS_METHODS,
  NukoListedOpenWorkDismissInput,
  type NukoOpenWorkItem,
  type MilestoneEvent,
  type OrchestratorMcpThreadReadResult,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  TurnItemId,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as BotService from "../../bots/BotService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as GitManager from "../../git/GitManager.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { nukoRunLive } from "../botCallsInFlight.ts";
import { nukoBotChatRpcHandlers } from "../botChat/rpc.ts";
import { nukoCaptureWithThreads } from "../botTurnNote.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "../botWakeBatch.ts";
import { followLinkedWorker, LINKED_WORKER_WATCH_INTERVAL } from "../linkedWorkerWatches.ts";
import { restartContinuations } from "../restartContinuation.testkit.ts";
import { ensureRoutineTables } from "../routines/routineStore.ts";
import * as OpenWork from "./OpenWorkService.ts";
import { ensureOpenWorkTable, makeOpenWorkStore } from "./openWorkStore.ts";
import { bindingKey, claimReportedPullRequests } from "./reportedPullRequests.ts";
import { OPEN_WORK_THRESHOLDS } from "./thresholds.ts";
import { JULIO_OWNER, swapNukoOwner } from "../owner.ts";

beforeEach(() => swapNukoOwner(JULIO_OWNER));

const bot = ThreadId.make("thread-bot");
const other = ThreadId.make("thread-other-bot");
const worker = ThreadId.make("thread-worker");
const botRun = RunId.make("run-bot-1");
const workerRun = RunId.make("run-worker-1");
const remote = EnvironmentId.make("env-remote");
const MINUTE = 60_000;
const START = Date.UTC(2026, 10, 29, 14);
const iso = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

interface Shell {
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

interface Start {
  text: string;
  createdBy: "user" | "agent";
  creationSource: "web" | "server";
  senderThreadId?: ThreadId;
}

const world = () => {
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
  const julioRuns = new Set<string>();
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
  const steeredJulioRuns = new Set<RunId>();

  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed((shells.get(threadId) ?? null) as never),
    getThreadRecords: ((
      threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      filter: { messageRunIds?: ReadonlyArray<RunId> } = {},
    ) => {
      const run = filter.messageRunIds?.[0];
      const woken = run !== undefined && wakeRuns.has(run);
      const steered = run !== undefined && steeredJulioRuns.has(run);
      if (run === undefined || (!julioRuns.has(run) && !woken && !steered))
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
                        if (julioRuns.has(runId)) {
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
    threads,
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
    julioRuns,
    wakeRuns,
    steeredJulioRuns,
    runUserMessages,
    tasks,
    notices,
    start,
  };
};

const sendMessage = (sender: ThreadId, target: ThreadId, runId: RunId, id = "message-1") =>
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

const settled = (threadId: ThreadId, runId: RunId, outcome = "completed") =>
  ({ type: "thread.run_settled", threadId, runId, outcome }) as unknown as MilestoneEvent;

const openWorkOf = (shell: Shell | undefined) =>
  (shell?.botConfig?.openWork ?? []).filter((item) => item.state !== "closed");

const provideSql = Effect.provide(SqlitePersistence.layerMemory);

it.effect("reminds with the id, refuses a mark Julio never heard, and settles a real report", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    let id = "";
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        id = openWorkOf(w.shells.get(bot))[0]!.id;
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
    assert.include(w.wakes[0]!.text, `id ${id}`);
    yield* w.start((service) => service.sweep);
    assert.lengthOf(w.wakes, 1);
    yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.sweep;
        const listed = openWorkOf(w.shells.get(bot))[0];
        assert.strictEqual(listed?.unreported, true);
        assert.isDefined(listed?.listedAt);
        assert.deepStrictEqual(w.messaged, []);
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.starts.set(`${bot}:${wakeRun}`, {
          text: w.wakes[0]!.text,
          createdBy: "agent",
          creationSource: "server",
        });
        assert.isTrue(
          "refused" in (yield* service.markReported({ botThreadId: bot, id, callerRun: null })),
        );
        const wakeCaller = { id: wakeRun, enteredAt: START };
        assert.isTrue(
          "refused" in
            (yield* service.markReported({ botThreadId: bot, id, callerRun: wakeCaller })),
        );
        w.sent.set(`${bot}:${wakeRun}`, [
          { text: "The deploy is still running.", at: START + 2 * 3_600_000 },
        ]);
        yield* service.onMilestone(settled(bot, wakeRun));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
        const reportRun = RunId.make("run-bot-report");
        w.shells.get(bot)!.activeRunId = reportRun;
        w.starts.set(`${bot}:${reportRun}`, {
          text: "Open work update.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.sent.set(`${bot}:${reportRun}`, [
          { text: "The login test is fixed.", at: START + 3 * 3_600_000 },
        ]);
        assert.deepStrictEqual(
          yield* service.markReported({
            botThreadId: bot,
            id,
            callerRun: { id: reportRun, enteredAt: START },
          }),
          { status: "reported" },
        );
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

const prProjection = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);

it.effect.each(["merged", "relinked"] as const)(
  "wakes the reporting owner when the worker PR is %s after its final settled refresh",
  (scenario) =>
    Effect.gen(function* () {
      const replaced = scenario === "relinked";
      const terminal = replaced ? "closed" : "merged";
      const w = world();
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      const queue = makeBotWakeBatch(sql);
      const store = makeOpenWorkStore(sql);
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("pr-sync-fixture");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = DateTime.makeUnsafe(START);
      const workerUrl = "https://github.com/fixture/owned/pull/97";
      const otherUrl = "https://github.com/fixture/unrelated/pull/97";
      const makeThread = (id: ThreadId): OrchestrationV2AppThread => ({
        id,
        projectId,
        providerInstanceId,
        title: id,
        createdBy: "user",
        creationSource: "web",
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
        ...(id === worker ? {} : { botConfig: { enabled: true, muteChildren: false } }),
      });
      yield* TestClock.setTime(START);
      yield* sink.write({
        events: [bot, other, worker].map((id) => ({
          id: EventId.make(`fixture-thread:${id}`),
          type: "thread.created" as const,
          threadId: id,
          occurredAt: now,
          payload: makeThread(id),
        })),
      });
      const stream = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const initiallyOpen = yield* Deferred.make<void>();
      const finalRead = {
        owned: yield* Deferred.make<void>(),
        ordinary: yield* Deferred.make<void>(),
      };
      const sweeps = yield* Queue.unbounded<void>();
      let phase: "initial" | "settling" | "later" = "initial";
      let hostState: "open" | typeof terminal = "open";
      let ordinaryReads = 0;
      let terminalReads = 0;
      const terminalAt = iso(START + MINUTE);
      const current = (repository: string) =>
        projections
          .getThread(worker)
          .pipe(
            Effect.map((thread) =>
              thread.pullRequests?.find((link) => link.repository === repository),
            ),
          );
      const wakes = sql<{ readonly bot_thread_id: ThreadId; readonly sent_at: number | null }>`
        SELECT bot_thread_id, sent_at FROM nuko_bot_wakes ORDER BY wake_key
      `;
      const host = Layer.mock(PullRequestService.PullRequestService)({
        withSharedProjectReads: (effect) => effect,
        batchesReads: () => Effect.succeed(false),
        invalidate: () => Effect.void,
        subscribeStateChanges: Effect.succeed(Stream.empty),
        summary: (ref) => {
          const owned = ref.repository === "fixture/owned";
          return Effect.succeed({
            provider: SourceControlProviderKind.make("github"),
            projectId,
            repository: ref.repository,
            number: ref.number,
            url: owned ? workerUrl : otherUrl,
            title: "Synthetic PR",
            headBranch: GitRefName.make("fixture"),
            baseBranch: GitRefName.make("main"),
            state: hostState,
            updatedAt: hostState === "open" ? iso(START) : terminalAt,
            closedAt: hostState === "closed" ? terminalAt : null,
            mergedAt: hostState === "merged" && terminalReads > 0 ? terminalAt : null,
            stack: null,
          }).pipe(
            Effect.tap(() => {
              if (phase === "settling")
                return Deferred.succeed(owned ? finalRead.owned : finalRead.ordinary, undefined);
              if (phase === "later") {
                if (!owned) ordinaryReads++;
                else if (hostState !== "open") terminalReads++;
              }
              return Effect.void;
            }),
          );
        },
      });
      const syncLayer = PullRequestSyncReactor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            host,
            NodeCrypto.layer,
            Layer.succeed(SqlClient.SqlClient, sql),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              ...projections,
              getThreadsWithPullRequests: (id) =>
                projections
                  .getThreadsWithPullRequests(id)
                  .pipe(
                    Effect.tap(() =>
                      id === undefined && phase === "later"
                        ? Queue.offer(sweeps, undefined)
                        : Effect.void,
                    ),
                  ),
            }),
            Layer.mock(GitManager.GitManager)({
              subscribePullRequestStateChanges: Effect.succeed(Stream.empty),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(stream),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (
                    command.type !== "thread.pull-request-link.sync" &&
                    command.type !== "thread.pull-request.link"
                  )
                    return yield* Effect.die(new Error(`Unexpected dispatch: ${command.type}`));
                  const thread = yield* projections.getThread(command.threadId).pipe(Effect.orDie);
                  const at = yield* DateTime.now;
                  const meta = {
                    id: EventId.make(`fixture:${command.commandId}`),
                    threadId: command.threadId,
                    providerInstanceId,
                    occurredAt: at,
                  };
                  const event: OrchestrationV2DomainEvent =
                    command.type === "thread.pull-request.link"
                      ? {
                          ...meta,
                          type: "thread.pull-request-synced",
                          payload: {
                            ...thread,
                            pullRequests: [
                              ...(thread.pullRequests ?? []),
                              {
                                host: command.host,
                                repository: command.repository,
                                number: command.number,
                                url: command.url,
                                linkedAt: DateTime.formatIso(at),
                                source: command.source,
                                snapshot: null,
                                stack: null,
                              },
                            ],
                          },
                        }
                      : {
                          ...meta,
                          type: "thread.pull-request-link-updated",
                          payload: {
                            ...thread.pullRequests!.find(
                              (entry) =>
                                entry.repository === command.repository &&
                                entry.number === command.number,
                            )!,
                            snapshot: command.snapshot,
                            stack: command.stack,
                          },
                        };
                  const result = yield* sink
                    .commitCommand({
                      commandId: command.commandId,
                      commandType: command.type,
                      threadId: command.threadId,
                      acceptedAt: at,
                      effects: [],
                      events: [event],
                    })
                    .pipe(Effect.orDie);
                  yield* Queue.offer(stream, event);
                  if (
                    command.type === "thread.pull-request-link.sync" &&
                    command.snapshot.state === "open"
                  )
                    yield* Deferred.succeed(initiallyOpen, undefined);
                  return {
                    sequence: result.receipt.resultSequence,
                    storedEvents: result.storedEvents,
                  };
                }),
            }),
          ),
        ),
      );
      yield* w.start((service) =>
        Effect.gen(function* () {
          const reactor = yield* PullRequestSyncReactor.PullRequestSyncReactor;
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          yield* reactor.start();
          yield* Queue.offer(stream, {
            id: EventId.make("synthetic-create"),
            type: "turn-item.updated",
            threadId: worker,
            providerInstanceId,
            occurredAt: now,
            payload: {
              type: "command_execution",
              id: TurnItemId.make("synthetic-create"),
              threadId: worker,
              runId: workerRun,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              input: "gh pr create",
              output: workerUrl,
            },
          });
          yield* Deferred.await(initiallyOpen);
          yield* reactor.drain;
          const owned = (yield* current("fixture/owned"))!;
          assert.strictEqual(owned.snapshot?.state, "open");
          const notCreated = {
            ...owned,
            repository: "fixture/unrelated",
            url: otherUrl,
            source: "manual" as const,
          };
          const openThread = yield* projections.getThread(worker);
          yield* sink.write({
            events: [
              {
                id: EventId.make("manual-link"),
                type: "thread.pull-request-synced",
                threadId: worker,
                providerInstanceId,
                occurredAt: now,
                payload: {
                  ...openThread,
                  pullRequests: [...(openThread.pullRequests ?? []), notCreated],
                },
              },
            ],
          });
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          w.shells.get(worker)!.activeRunId = null;
          yield* service.onMilestone(settled(worker, workerRun));
          yield* TestClock.adjust(1);
          w.sent.set(`${bot}:${botRun}`, [{ text: "The synthetic PR is ready.", at: START + 1 }]);
          const item = (yield* store.byKey(bot, "", worker))!;
          assert.deepStrictEqual(
            yield* service.markReported({
              botThreadId: bot,
              id: item.id,
              callerRun: { id: botRun, enteredAt: START },
            }),
            { status: "reported" },
          );
          const settledThread = yield* projections.getThread(worker);
          const settledAt = yield* DateTime.now;
          const settlement: OrchestrationV2DomainEvent = {
            id: EventId.make("worker-settled"),
            type: "thread.settled",
            threadId: worker,
            providerInstanceId,
            occurredAt: settledAt,
            payload: { ...settledThread, settledOverride: "settled", settledAt },
          };
          phase = "settling";
          yield* sink.write({ events: [settlement] });
          yield* Queue.offer(stream, settlement);
          yield* Deferred.await(finalRead.owned);
          yield* Deferred.await(finalRead.ordinary);
          yield* reactor.drain;
          if (replaced) {
            const before = yield* projections.getThread(worker);
            for (const [index, links] of [[notCreated], [notCreated, owned]].entries()) {
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`same-instant-replacement-${index}`),
                    type: "thread.pull-request-synced",
                    threadId: worker,
                    providerInstanceId,
                    occurredAt: settledAt,
                    payload: { ...before, pullRequests: links },
                  },
                ],
              });
            }
          }
          phase = "later";
          hostState = terminal;
          for (let minute = 0; minute < 15; minute++) {
            yield* TestClock.adjust("1 minute");
            yield* Queue.take(sweeps);
            yield* reactor.drain;
          }
          const ownerWakes = yield* wakes;
          const stored = (yield* current("fixture/owned"))?.snapshot;
          assert.deepStrictEqual(
            {
              terminalReads,
              storedState: stored?.state,
              ordinaryReads,
              pendingOwnerWakes: ownerWakes.map((wake) => [wake.bot_thread_id, wake.sent_at]),
            },
            {
              terminalReads: replaced ? 0 : 2,
              storedState: replaced ? "open" : terminal,
              ordinaryReads: 0,
              pendingOwnerWakes: replaced ? [] : [[bot, null]],
            },
          );
          const pending = yield* queue.next(bot, "fixture-consumer", new Set());
          assert.strictEqual(
            pending?.text,
            replaced ? undefined : `Worker PR #97 was ${terminal}.\n${workerUrl}`,
          );
          assert.isUndefined(yield* queue.next(other, "nonowner", new Set()));
        }).pipe(Effect.provide(syncLayer), Effect.scoped),
      );
    }).pipe(Effect.provide(prProjection), provideSql),
);

it.effect(
  "bounds and rotates due PR claims while excluding unavailable owners, superseded rounds and expired reports",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureOpenWorkTable(sql);
      const at = iso(START);
      const addThread = (id: string, config: object | null = null, archived = false) =>
        sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, archived_at, payload_json)
        VALUES (${id}, 'fixture', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
          ${archived ? at : null}, ${JSON.stringify({ botConfig: config, lineage: { parentThreadId: null } })})`;
      yield* addThread("owner", { enabled: true });
      yield* addThread("archived", { enabled: true }, true);
      const liveLink = {
        host: "github.com",
        repository: "fixture/repo",
        number: 97,
        url: "https://github.com/fixture/repo/pull/97",
        linkedAt: at,
        source: "created",
        snapshot: { state: "open" },
      };
      const add = (
        id: string,
        options: {
          owner?: string;
          updated?: string;
          round?: number;
          capturedOpen?: number;
          state?: string;
          links?: object[];
        } = {},
      ) =>
        Effect.gen(function* () {
          yield* addThread(id);
          yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = 'fixture',
            payload_json = json_set(payload_json, '$.settledOverride','settled', '$.pullRequests',json(${JSON.stringify(options.links ?? [liveLink])}))
            WHERE thread_id = ${id}`;
          yield* sql`INSERT INTO nuko_open_work
        (id,bot_thread_id,environment_id,thread_id,run_id,title,state,round,started_at,changed_at,last_activity_at)
        VALUES (${id},${options.owner ?? "owner"},'',${id},'run-1',${id},
          ${options.state ?? "reported"},${options.round ?? 1},${at},${options.updated ?? at},${at})`;
          yield* sql`INSERT INTO nuko_open_work_pull_requests (thread_id,pr_key,linked_at,item_id,round,run_id,host_open,project_id,link_identity,origin_event_id)
        VALUES (${id},'pr-key',${at},${id},1,'run-1',${options.capturedOpen ?? 1},'fixture',
          ${JSON.stringify([liveLink.host, liveLink.repository, liveLink.number, liveLink.url])},${id})`;
        });
      yield* add("aaa-unlinked", { links: [] });
      yield* add("aaa-manual", { links: [{ ...liveLink, source: "manual" }] });
      yield* add("aaa-already-merged", {
        links: [{ ...liveLink, snapshot: { state: "merged", mergedAt: at } }],
      });
      yield* add("aaa-archived", { owner: "archived" });
      yield* add("aaa-superseded", { round: 2 });
      yield* add("aaa-expired", {
        updated: iso(START - OPEN_WORK_THRESHOLDS.keepSettledMs - 1),
      });
      const eligible = Array.from({ length: 19 }, (_, i) => `eligible-${i}`);
      for (const id of eligible) yield* add(id);
      const batches = [];
      for (let minute = 0; minute < 4; minute++)
        batches.push(yield* claimReportedPullRequests(sql, START + minute * MINUTE));
      assert.deepStrictEqual(
        batches.map((batch) => batch.size),
        [8, 8, 3, 0],
      );
      assert.deepStrictEqual(
        new Set(batches.flatMap((batch) => [...batch])),
        new Set(eligible.map((id) => bindingKey(id, "pr-key", at))),
      );
      assert.deepStrictEqual(yield* claimReportedPullRequests(sql, START + 5 * MINUTE), batches[0]);
      yield* sql`DELETE FROM nuko_open_work WHERE id LIKE 'eligible-%'`;
      assert.deepStrictEqual(yield* claimReportedPullRequests(sql, START + 15 * MINUTE), new Set());
    }).pipe(provideSql),
);

it.effect("checks a mark made in a watch-woken turn against what reached Julio", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const scope = {
      environmentId: EnvironmentId.make("env-home"),
      capabilities: new Set<never>(),
      issuedAt: 0,
      requestNamespace: "test",
      thread: { bot: true, threadId: bot, providerSessionId: "s", providerInstanceId: "claude" },
      client: undefined,
    } as unknown as McpInvocationContext["Service"];
    const shells = {
      getThreadShell: (threadId: ThreadId) => Effect.succeed(w.shells.get(threadId) ?? null),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"];
    yield* w.start((service) =>
      Effect.gen(function* () {
        const mark = (botThreadId: ThreadId, id: string) =>
          nukoCaptureWithThreads(shells)(
            "t3_bot_open_work_reported",
            McpInvocationContext.pipe(
              Effect.flatMap(({ nukoCallerRun }) =>
                service.markReported({ botThreadId, id, callerRun: nukoCallerRun ?? null }),
              ),
            ),
          ).pipe(Effect.provideService(McpInvocationContext, scope));
        yield* nukoRunLive(bot, botRun);
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        assert.include((yield* mark(bot, id)) as { refused: string }, {
          refused: "It has not ended yet. Mark it once it ends and Julio has the outcome.",
        });
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        yield* nukoRunLive(bot, wakeRun);
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "completed" });
        w.runs.set(`${bot}:${wakeRun}`, { ordinal: 2, status: "running" });
        yield* TestClock.adjust(1000);
        assert.include((yield* mark(bot, id)) as { refused: string }, {
          refused:
            "Julio has not heard from you since it ended. Tell him the outcome with send_to_user first, then mark it.",
        });
        assert.include((yield* mark(other, id)) as { refused: string }, {
          refused: `You have no open item "${id}".`,
        });
        w.sent.set(`${bot}:${wakeRun}`, [{ text: "The login test is fixed.", at: START + 1000 }]);
        assert.deepStrictEqual(yield* mark(bot, id), { status: "reported" });
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("settles a mark in Julio's turn only on a finished reply of a completed turn", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        yield* service.onMilestone(settled(worker, workerRun));
        for (const [name, reply, outcome, left] of [
          ["run-julio-1", undefined, "completed", 1],
          ["run-julio-2", "The login test is fixed.", "interrupted", 1],
          ["run-julio-3", "The login test is fixed.", "completed", 0],
        ] as const) {
          const run = RunId.make(name);
          w.shells.get(bot)!.activeRunId = run;
          w.julioRuns.add(run);
          assert.deepStrictEqual(
            yield* service.markReported({
              botThreadId: bot,
              id,
              callerRun: { id: run, enteredAt: START + MINUTE },
            }),
            { status: "pending" },
          );
          if (reply !== undefined)
            w.replies.set(`${bot}:${run}`, [{ text: reply, at: START + MINUTE }]);
          yield* service.onMilestone(settled(bot, run, outcome));
          assert.lengthOf(openWorkOf(w.shells.get(bot)), left);
        }
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "catches a worker that settled before its item existed, and one that settled while down",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const sql = yield* SqlClient.SqlClient;
      w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
      yield* w.start((service) => service.onDomainEvent(sendMessage(bot, worker, workerRun)));
      assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
      yield* sql`UPDATE nuko_open_work SET state = 'running', ended_at = NULL`;
      w.shells.get(worker)!.deletedAt = "2026-11-29T15:00:00.000Z";
      yield* w.start((service) => service.reconcile);
      const [row] = yield* sql<{ state: string; outcome: string }>`
      SELECT state, outcome FROM nuko_open_work
    `;
      assert.deepStrictEqual(row, { state: "ended", outcome: "unreadable" });
    }).pipe(provideSql),
);

it.effect("keeps a read or end of an earlier linked round from moving the current one", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const first = RunId.make("run-remote-1");
    const second = RunId.make("run-remote-2");
    const at = { botThreadId: bot, environmentId: remote, threadId: worker };
    yield* w.start((service) =>
      Effect.gen(function* () {
        const opened = { ...at, title: "Build", machine: "builder", callerRun: null };
        yield* service.linkedOpened({ ...opened, runId: first, kind: "assignment" });
        yield* service.linkedOpened({ ...opened, runId: second, kind: "followUp" });
        yield* service.linkedRead({
          ...at,
          runId: first,
          title: "Build",
          activityAtMs: START,
          waitingForInput: true,
        });
        yield* service.linkedEnded({ ...at, runId: first, outcome: "failed" });
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        yield* service.linkedEnded({ ...at, runId: second, outcome: "completed" });
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.outcome, "completed");
      }),
    );
  }).pipe(provideSql),
);

it.effect("starts work only for launches and hand-offs, never for answers or routine runs", () =>
  Effect.gen(function* () {
    const w = world();
    const sql = yield* SqlClient.SqlClient;
    const answer = RunId.make("run-worker-2");
    const routineThread = ThreadId.make("thread-routine-run");
    const routineRun = RunId.make("run-routine-1");
    w.runs.set(`${worker}:${answer}`, { ordinal: 2, status: "running" });
    w.runs.set(`${routineThread}:${routineRun}`, { ordinal: 1, status: "running" });
    yield* ensureRoutineTables(sql);
    yield* sql`
      INSERT INTO nuko_routine_runs (occurrence_id, task_id, thread_id, state, started_at)
      VALUES ('occurrence', 'task', ${routineThread}, 'running', '2026-11-29T14:00:00.000Z')
    `;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, answer, "answer"));
        yield* service.onDomainEvent(sendMessage(bot, routineThread, routineRun, "routine"));
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 0);
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun, "launch"));
        yield* service.onDomainEvent(sendMessage(bot, other, RunId.make("run-ana"), "ask"));
        yield* service.onDomainEvent(sendMessage(other, bot, RunId.make("run-nico"), "reply"));
      }),
    );
    assert.lengthOf(openWorkOf(w.shells.get(bot)), 2);
    assert.lengthOf(openWorkOf(w.shells.get(other)), 0);
  }).pipe(provideSql),
);

it.effect("keeps an open approval waiting and says whether a quiet linked machine answers", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const run = RunId.make("run-remote-1");
    const at = { botThreadId: bot, environmentId: remote, threadId: worker, runId: run };
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.linkedOpened({
          ...at,
          title: "Build",
          machine: "builder",
          callerRun: null,
          kind: "assignment",
        });
        yield* service.linkedRead({
          ...at,
          title: "Build",
          activityAtMs: START,
          waitingForInput: true,
        });
        yield* service.linkedRead({
          ...at,
          title: "Build",
          activityAtMs: START + 1,
          waitingForInput: true,
        });
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "needsInput");
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs + 5 * MINUTE);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        yield* service.linkedRead({
          ...at,
          title: "Build",
          activityAtMs: undefined,
          waitingForInput: false,
        });
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        assert.isUndefined(openWorkOf(w.shells.get(bot))[0]?.stalled);
        for (let minute = 0; minute < 46; minute += 5) {
          yield* TestClock.adjust(5 * MINUTE);
          yield* service.linkedRead({
            ...at,
            title: "Build",
            activityAtMs: undefined,
            waitingForInput: false,
          });
        }
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
    assert.include(w.wakes[0]!.text, "its machine answers");
  }).pipe(provideSql),
);

it.effect("retries refused wakes once available and never wakes an archived Bot", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* service.onMilestone(settled(worker, workerRun));
        w.refuseWakes.now = true;
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        w.refuseWakes.now = false;
        w.shells.get(bot)!.archivedAt = "2026-11-29T14:01:00.000Z";
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        w.shells.get(bot)!.archivedAt = null;
        yield* service.sweep;
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 1);
  }).pipe(provideSql),
);

it.effect("wakes a stalled worker's Bot once, also after a restart", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
        yield* service.sweep;
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.stalled, true);
      }),
    );
    yield* w.start((service) => service.sweep);
    assert.lengthOf(w.wakes, 1);
    assert.include(w.wakes[0]!.text, "no activity");
  }).pipe(provideSql),
);

const decodeListedDismiss = Schema.decodeUnknownSync(NukoListedOpenWorkDismissInput);
const dismissTag = NUKO_BOT_CHAT_WS_METHODS.dismissListedOpenWork;
const dismissGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof dismissTag> =>
      tag !== dismissTag,
  ),
);
const dismissClient = (service: OpenWork.OpenWork["Service"], operate: boolean) =>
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

it.effect(
  "versioned dismissal rejects stale rounds and read-only callers, and dismisses current round once",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const sql = yield* SqlClient.SqlClient;
      const store = makeOpenWorkStore(sql);
      yield* w.start((service) =>
        Effect.gen(function* () {
          const client = yield* dismissClient(service, true);
          const readOnly = yield* dismissClient(service, false);
          const dismiss = client[dismissTag];
          const unavailable = { status: "notAvailable" };
          const launch = {
            botThreadId: bot,
            environmentId: remote,
            threadId: worker,
            runId: workerRun,
            title: "Audit",
            machine: "Fixture host",
            callerRun: null,
            kind: "assignment" as const,
          };
          const list = Effect.gen(function* () {
            yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
            yield* service.sweep;
            yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
            yield* service.sweep;
          });
          yield* service.linkedOpened(launch);
          yield* service.linkedEnded({ ...launch, outcome: "completed" });
          yield* list;
          const [shown] = openWorkOf(w.shells.get(bot));
          const [first] = yield* service.linkedEndedItems;
          const request = { threadId: bot, itemId: shown!.id, round: shown!.dismissRound! };
          assert.throws(() => decodeListedDismiss({ threadId: bot, itemId: request.itemId }));
          assert.deepStrictEqual(decodeListedDismiss(request), request);

          assert.isTrue(yield* service.linkedResumed({ id: first!.id, round: first!.round }));
          assert.deepStrictEqual(yield* dismiss(request), unavailable);
          yield* service.linkedEnded({ ...launch, outcome: "completed" });
          yield* list;
          const nextRequest = { ...request, round: request.round + 1 };
          assert.deepStrictEqual(yield* dismiss(request), unavailable);
          const denied = yield* readOnly[dismissTag](nextRequest).pipe(Effect.flip);
          assert.strictEqual(denied._tag, "EnvironmentAuthorizationError");
          assert.strictEqual((yield* store.byId(request.itemId))?.state, "ended");

          const pair = yield* Effect.all([dismiss(nextRequest), dismiss(nextRequest)], {
            concurrency: 2,
          });
          assert.deepStrictEqual(pair.map(({ status }) => status).sort(), [
            "alreadyDismissed",
            "dismissed",
          ]);
          const closed = (yield* store.byId(request.itemId))!;
          assert.deepStrictEqual([closed.state, closed.closed_by], ["closed", "julio"]);
        }).pipe(Effect.scoped),
      );
    }).pipe(provideSql),
);

it.effect("shows what a Bot closed with its reason, and prunes settled items after a week", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const sql = yield* SqlClient.SqlClient;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        assert.isTrue(
          yield* service.close({ botThreadId: bot, id, reason: "Not needed", by: "bot" }),
        );
        assert.isFalse(
          yield* service.close({ botThreadId: other, id, reason: "Not mine", by: "bot" }),
        );
        const closed = w.shells.get(bot)!.botConfig!.openWork!.find((item) => item.id === id);
        assert.deepStrictEqual(
          [closed?.state, closed?.reason, closed?.closedBy],
          ["closed", "Not needed", "bot"],
        );
        yield* service.onDomainEvent(sendMessage(bot, other, RunId.make("run-ana"), "ask"));
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.keepSettledMs + MINUTE);
        yield* service.sweep;
      }),
    );
    const rows = yield* sql<{ thread_id: string; state: string }>`
      SELECT thread_id, state FROM nuko_open_work
    `;
    assert.deepStrictEqual(rows, [{ thread_id: other, state: "running" }]);
  }).pipe(provideSql),
);

it.effect("puts every escalated item on Julio's list, past the cap for others", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        for (let index = 0; index < 21; index += 1) {
          const at = {
            botThreadId: bot,
            environmentId: remote,
            threadId: ThreadId.make(`thread-remote-${index}`),
          };
          const runId = RunId.make(`run-remote-${index}`);
          yield* service.linkedOpened({
            ...at,
            runId,
            title: `Build ${index}`,
            machine: "builder",
            callerRun: null,
            kind: "assignment",
          });
          yield* service.linkedEnded({ ...at, runId, outcome: "completed" });
        }
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
      }),
    );
    const listed = openWorkOf(w.shells.get(bot)).filter((item) => item.unreported === true);
    assert.lengthOf(listed, 21);
  }).pipe(provideSql),
);

it.effect(
  "follows a worker through a planned restart continuation and settles with its outcome",
  () =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      yield* TestClock.setTime(START);
      const continuation = RunId.make("run-worker-continued");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          shell.activeRunId = null;
          yield* restart.plan(worker, workerRun);
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          yield* service.reconcile;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "running",
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          shell.activeRunId = continuation;
          yield* restart.settle;
          yield* service.reconcile;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "completed",
            restartContinuationOfRunId: workerRun,
          });
          shell.activeRunId = null;
          yield* service.onMilestone(settled(worker, continuation));
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "completed"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "distinguishes user Stop (cancelled) from declined restart continuation (interrupted)",
  () =>
    Effect.gen(function* () {
      const w1 = world();
      yield* w1.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w1.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "interrupted" });
          w1.stops.add(workerRun);
          w1.shells.get(worker)!.activeRunId = null;
          yield* service.onMilestone(settled(worker, workerRun, "interrupted"));
          yield* service.reconcile;
          const [item] = openWorkOf(w1.shells.get(bot));
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "cancelled"]);
        }),
      );
      const w2 = world();
      const restart = yield* restartContinuations;
      const worker2 = ThreadId.make("thread-worker-2");
      const run2 = RunId.make("run-worker-2");
      w2.shells.set(worker2, {
        lineage: { parentThreadId: null },
        id: worker2,
        title: "Build",
        botConfig: null,
        archivedAt: null,
        deletedAt: null,
        activeRunId: run2,
      });
      w2.runs.set(`${worker2}:${run2}`, { ordinal: 1, status: "running" });
      yield* w2.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker2, run2, "m2"));
          w2.runs.set(`${worker2}:${run2}`, { ordinal: 1, status: "cancelled" });
          w2.shells.get(worker2)!.activeRunId = null;
          yield* restart.plan(worker2, run2);
          yield* service.onMilestone(settled(worker2, run2, "cancelled"));
          assert.strictEqual(
            openWorkOf(w2.shells.get(bot)).find((item) => item.threadId === worker2)?.state,
            "running",
          );
          yield* restart.settle;
          yield* service.reconcile;
          const item = openWorkOf(w2.shells.get(bot)).find((entry) => entry.threadId === worker2);
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "interrupted"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "keeps running across a failing turn or cancelled queued follow-up when another turn supersedes it",
  () =>
    Effect.gen(function* () {
      const w = world();
      const later = RunId.make("run-worker-2");
      const queued = RunId.make("run-worker-3");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "failed" });
          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "running" });
          shell.activeRunId = later;
          yield* service.onMilestone(settled(worker, workerRun, "failed"));
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");

          w.runs.set(`${worker}:${queued}`, { ordinal: 3, status: "queued", startedAt: null });
          yield* service.onDomainEvent(sendMessage(bot, worker, queued, "message-3"));
          w.runs.set(`${worker}:${queued}`, { ordinal: 3, status: "cancelled", startedAt: null });
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");

          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "completed" });
          shell.activeRunId = null;
          yield* service.onMilestone(settled(worker, later));
          yield* service.sweep;
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "completed"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect("keeps a local worker waiting while another of its requests is still open", () =>
  Effect.gen(function* () {
    const w = world();
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        const event = (type: string) =>
          ({ type, threadId: worker, requestId: "request" }) as unknown as MilestoneEvent;
        w.shells.get(worker)!.pendingRuntimeRequest = { id: "second" };
        yield* service.onMilestone(event("thread.needs_input"));
        yield* service.onMilestone(event("thread.input_resolved"));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "needsInput");
        w.shells.get(worker)!.pendingRuntimeRequest = null;
        yield* service.onMilestone(event("thread.input_resolved"));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
      }),
    );
  }).pipe(provideSql),
);

it.effect("reminds as Julio's request unless the work was attested as someone else's", () =>
  Effect.gen(function* () {
    const reminder = Effect.fnUntraced(function* (origin: "julio" | "wake" | "unknown") {
      const w = world();
      if (origin === "julio") w.julioRuns.add(botRun);
      if (origin === "wake") w.wakeRuns.add(botRun);
      yield* TestClock.setTime(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          yield* service.onMilestone(settled(worker, workerRun));
          const wakeRun = RunId.make("run-bot-wake");
          const nextRun = RunId.make("run-worker-2");
          w.shells.get(bot)!.activeRunId = wakeRun;
          w.wakeRuns.add(wakeRun);
          w.runs.set(`${worker}:${nextRun}`, { ordinal: 2, status: "running" });
          yield* service.onDomainEvent(sendMessage(bot, worker, nextRun, "message-2"));
          w.runs.set(`${worker}:${nextRun}`, { ordinal: 2, status: "completed" });
          yield* service.onMilestone(settled(worker, nextRun));
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
          yield* service.sweep;
        }),
      );
      assert.lengthOf(w.wakes, 1);
      return w.wakes[0]!.text;
    });
    const julio = yield* reminder("julio");
    assert.include(julio, "Julio asked for it");
    assert.notInclude(julio, "t3_bot_open_work_close");
    const unknown = yield* reminder("unknown");
    assert.notInclude(unknown, "Julio asked for it");
    assert.include(unknown, "Tell him the outcome with send_to_user");
    assert.include(yield* reminder("wake"), "A routine result nobody asked for");

    // Another owner's reminders name them, with their pronouns.
    swapNukoOwner({ name: "Alex", pronouns: "they" });
    const alex = yield* reminder("julio");
    assert.include(alex, "Alex asked for it, and they have not heard from you since.");
    assert.include(alex, "Tell them the outcome with send_to_user");
    const alexWake = yield* reminder("wake");
    assert.include(alexWake, "If they asked for it or it needs them, tell them with send_to_user");
    assert.include(alexWake, "and send them nothing.");
    assert.notInclude(alex + alexWake, "Julio");
  }).pipe(provideSql),
);

it.effect(
  "puts an ended linked item back to running with its reminders reset, and still stalls",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const run = RunId.make("run-remote-1");
      const at = { botThreadId: bot, environmentId: remote, threadId: worker, runId: run };
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.linkedOpened({
            ...at,
            title: "Audit",
            machine: "mac",
            callerRun: null,
            kind: "assignment",
          });
          yield* service.linkedEnded({ ...at, outcome: "completed" });
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
          yield* service.sweep;
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
          yield* service.sweep;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.unreported, true);
          const [ended] = yield* service.linkedEndedItems;
          assert.isTrue(yield* service.linkedResumed({ id: ended!.id, round: ended!.round }));
          assert.deepStrictEqual(yield* service.linkedEndedItems, []);
          const [item] = openWorkOf(w.shells.get(bot));
          assert.deepStrictEqual(
            [item?.state, item?.unreported, item?.outcome],
            ["running", undefined, undefined],
          );
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
          yield* service.sweep;
        }),
      );
      assert.deepStrictEqual(
        w.wakes.map((wake) => wake.notification.summary),
        ["Audit ended unreported", "Audit looks stalled"],
      );
    }).pipe(provideSql),
);

it.effect(
  "keeps a local worker running while background work holds it and reopens if it runs again",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const later = RunId.make("run-worker-2");
      const resumed = RunId.make("run-worker-3");
      const shell = w.shells.get(worker)! as Shell & { pendingBackgroundTasks?: unknown };
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          shell.activeRunId = null;
          shell.pendingBackgroundTasks = [{ taskId: "agent-1", kind: "subagent" }];
          yield* service.onMilestone(settled(worker, workerRun));
          yield* service.reconcile;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");

          shell.pendingBackgroundTasks = [];
          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "completed" });
          yield* service.onMilestone(settled(worker, later));
          const [item] = openWorkOf(w.shells.get(bot));
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "completed"]);

          w.runs.set(`${worker}:${resumed}`, { ordinal: 3, status: "running" });
          shell.activeRunId = resumed;
          yield* service.reconcile;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        }),
      );
    }).pipe(provideSql),
);

const remoteRun = (n: number) => RunId.make(`run-remote-${n}`);
const linkedAt = { botThreadId: bot, environmentId: remote, threadId: worker, runId: remoteRun(1) };
const linkedScope = { environmentId: remote } as unknown as McpInvocationScope;
const peerRead = (latest: number, active: boolean) =>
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

it.effect(
  "delivers the linked Bot's run 2 reply by the next watch poll and ends its work once at run 5",
  () =>
    Effect.gen(function* () {
      const w = world();
      const at = (time: string) => TestClock.setTime(Date.parse(`2026-11-30T${time}Z`));
      const wakes = new Map<string, BotService.BotWake>();
      let watched = true;
      const review = { taskId: "review", kind: "subagent" as const };
      const read = (n: number, pending: boolean): OrchestratorMcpThreadReadResult => {
        const snapshot = peerRead(n, false);
        return {
          ...snapshot,
          thread: { ...snapshot.thread, pendingBackgroundTasks: pending ? [review] : [] },
          items:
            n === 3 || n === 4
              ? [
                  {
                    itemId: TurnItemId.make(`answer-${n}`),
                    messageId: MessageId.make(`message-${n}`),
                    runId: remoteRun(n),
                    sourceThreadId: worker,
                    visibility: "local" as const,
                    position: n,
                    type: "assistant_message",
                    status: "completed" as const,
                    createdBy: "agent" as const,
                    creationSource: "provider" as const,
                    title: null,
                    text:
                      n === 3 ? "The review found a failing check." : "The check passed on retry.",
                    textTruncated: false,
                    updatedAt: n === 3 ? "2026-11-30T05:47:28Z" : "2026-11-30T05:48:52Z",
                  },
                ]
              : [],
          recentRuns: snapshot.recentRuns.map((run) =>
            run.ordinal === 2
              ? { ...run, nukoReplyOrigin: "watcher" as const, completedAt: "2026-11-30T05:43:34Z" }
              : run,
          ),
        };
      };
      yield* at("05:14:00");
      yield* w.start((service) =>
        Effect.gen(function* () {
          const opened = { ...linkedAt, title: "Audit", machine: "mac", callerRun: null };
          let watch = linkedAt;
          let checked = { ordinal: 0 };
          const poll = (response: OrchestratorMcpThreadReadResult) =>
            watched
              ? followLinkedWorker(
                  { readThread: () => Effect.succeed(response) },
                  {
                    wakeLinkedWorker: (wake) =>
                      Effect.sync(() => {
                        wakes.set(wake.key, wake);
                        if (wake.ends.length > 0) watched = false;
                      }),
                  },
                  linkedScope,
                  bot,
                  watch,
                  0,
                  service,
                  undefined,
                  checked,
                ).pipe(Effect.orDie)
              : Effect.void;
          yield* service.linkedOpened({ ...opened, kind: "assignment" });
          yield* at("05:37:28");
          yield* poll(read(1, false));
          assert.lengthOf([...wakes], 1);
          assert.strictEqual(watched, false);
          yield* at("05:42:38");
          watch = { ...linkedAt, runId: remoteRun(2) };
          yield* service.linkedOpened({ ...opened, runId: watch.runId, kind: "followUp" });
          watched = true;
          checked = { ordinal: 0 };
          yield* at("05:43:34");
          assert.lengthOf([...wakes], 1);
          yield* TestClock.adjust(LINKED_WORKER_WATCH_INTERVAL);
          yield* poll(read(2, true));
          assert.lengthOf([...wakes], 2);
          assert.strictEqual(
            [...wakes.values()][1]?.notification.summary,
            "Linked worker replied and is still working. It is waiting on a delegated task.",
          );
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
          assert.strictEqual(watched, true);

          yield* at("05:47:28");
          yield* poll(read(3, true));
          yield* at("05:48:52");
          yield* poll(read(4, true));
          assert.lengthOf([...wakes], 2);
          yield* at("06:05:46");
          yield* poll(read(5, false));
          yield* TestClock.adjust(LINKED_WORKER_WATCH_INTERVAL);
          yield* poll(read(5, false));
          assert.lengthOf([...wakes], 3);
          assert.isTrue([...wakes.keys()][2]!.includes("run:run-remote-5"));
          assert.strictEqual([...wakes.values()][2]?.notification.outcome, "completed");
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
          assert.strictEqual(watched, false);
        }),
      );
    }).pipe(provideSql),
);

// nuko: the Dec 7 duplicate notices. Two research delegates ended inside a turn Julio started,
// and that turn's reply gave him the combined answer; Nuko then woke the Bot once per delegate to
// tell him again, and refused the mark unless it did.
const delegateA = ThreadId.make("thread-delegate-opus");
const delegateB = ThreadId.make("thread-delegate-neon");
const delegateRunA = RunId.make("run-delegate-opus");
const delegateRunB = RunId.make("run-delegate-neon");

/**
 * Julio's turn starts both delegates, and both end five minutes later. A delegate's own settle
 * never reaches open work (its milestones skip delegate children), so unless `seen` the items
 * stay running until something reconciles them.
 */
const startDelegates = (
  w: ReturnType<typeof world>,
  service: OpenWork.OpenWork["Service"],
  seen = true,
) =>
  Effect.gen(function* () {
    w.julioRuns.add(botRun);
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

it.effect("reports delegates whose results Julio's own turn already gave him", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const sql = yield* SqlClient.SqlClient;
    let ids: ReadonlyArray<string> = [];
    yield* w.start((service) =>
      Effect.gen(function* () {
        ids = yield* startDelegates(w, service, false);
        // One result reached the Bot by task_status in Julio's turn, the other by its completion
        // notice steered into the same turn.
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "delivered", observedByRunId: null },
          },
        ]);
        w.notices.set(bot, [{ runId: botRun, delegatedCompletion: { taskIds: ["task-neon"] } }]);
        // The reply reaches Julio 30 seconds after the delegates ended, before any sweep.
        w.replies.set(`${bot}:${botRun}`, [
          { text: "Both research runs are done. Combined answer: ...", at: START + 5.5 * MINUTE },
        ]);
        yield* TestClock.adjust(MINUTE);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + 6 * MINUTE),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
      }),
    );
    // No "Open work update" turn starts, and nothing reaches Julio's list.
    assert.deepStrictEqual(w.wakes, []);
    assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
    const rows = yield* sql<{ state: string }>`SELECT state FROM nuko_open_work ORDER BY id`;
    assert.deepStrictEqual(
      rows.map((row) => row.state),
      ["reported", "reported"],
    );
    // A later mark with no new send succeeds.
    const laterRun = RunId.make("run-bot-later");
    w.shells.get(bot)!.activeRunId = laterRun;
    yield* w.start((service) =>
      Effect.forEach(ids, (id) =>
        service
          .markReported({ botThreadId: bot, id, callerRun: { id: laterRun, enteredAt: START } })
          .pipe(Effect.map((result) => assert.deepStrictEqual(result, { status: "reported" }))),
      ),
    );
  }).pipe(provideSql),
);

it.effect("lets a Bot mark work Julio already heard about in an earlier turn", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        // A launched worker, not a delegated task, so its result is not tracked to a turn.
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        // Julio's turn completes with a reply after the worker ended.
        w.julioRuns.add(botRun);
        w.replies.set(`${bot}:${botRun}`, [{ text: "The login test is fixed.", at: START + 1 }]);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + 1),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 1);
        const text = w.wakes[0]!.text;
        assert.include(text, "you have messaged him since, but it is not marked reported");
        assert.include(text, "If what you sent him already gave him its outcome");
        assert.notInclude(text, "has not heard");
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.runs.set(`${bot}:${wakeRun}`, { ordinal: 2, status: "running" });
        w.starts.set(`${bot}:${wakeRun}`, { text, createdBy: "agent", creationSource: "server" });
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        assert.deepStrictEqual(
          yield* service.markReported({
            botThreadId: bot,
            id,
            callerRun: { id: wakeRun, enteredAt: START + OPEN_WORK_THRESHOLDS.unreportedWakeMs },
          }),
          { status: "reported" },
        );
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("still reminds and refuses when a delegate's result reached only a private turn", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        const ids = yield* startDelegates(w, service);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + MINUTE),
        });
        // Julio's turn ended before the delegates did. Their completion notice starts a turn of
        // its own, where the Bot reads both results and replies, which Julio never sees.
        const noticeRun = RunId.make("run-bot-notice");
        w.starts.set(`${bot}:${noticeRun}`, {
          text: "Delegated tasks finished.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "delivered", observedByRunId: null },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "acknowledged", observedByRunId: noticeRun },
          },
        ]);
        w.notices.set(bot, [
          { runId: noticeRun, delegatedCompletion: { taskIds: ["task-opus", "task-neon"] } },
        ]);
        w.replies.set(`${bot}:${noticeRun}`, [
          { text: "Both research runs are done.", at: START + 6 * MINUTE },
        ]);
        w.runs.set(`${bot}:${noticeRun}`, {
          ordinal: 2,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + 6 * MINUTE),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, noticeRun));
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 2);
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 2);
        for (const wake of w.wakes) {
          assert.include(wake.text, "Julio asked for it, and he has not heard from you since.");
          assert.include(wake.text, "Tell him the outcome with send_to_user");
        }
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.runs.set(`${bot}:${wakeRun}`, { ordinal: 3, status: "running" });
        w.starts.set(`${bot}:${wakeRun}`, {
          text: w.wakes[0]!.text,
          createdBy: "agent",
          creationSource: "server",
        });
        assert.deepStrictEqual(
          yield* service.markReported({
            botThreadId: bot,
            id: ids[0]!,
            callerRun: { id: wakeRun, enteredAt: START + OPEN_WORK_THRESHOLDS.unreportedWakeMs },
          }),
          {
            refused:
              "Julio has not heard from you since it ended. Tell him the outcome with send_to_user first, then mark it.",
          },
        );
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 2);
      }),
    );
  }).pipe(provideSql),
);

it.effect("holds the reminder while Julio's turn that has the result still runs", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* startDelegates(w, service, false);
        // Julio's turn read one result by task_status and still waits on the slower delegate.
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
        ]);
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "running" });
        yield* service.sweep;
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs + MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        // Held past the escalation time (say the turn waits on an approval), the items still
        // reach Julio's list.
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        assert.deepStrictEqual(
          openWorkOf(w.shells.get(bot)).map((item) => item.unreported),
          [true, true],
        );
        const replyAt = START + 80 * MINUTE;
        w.replies.set(`${bot}:${botRun}`, [{ text: "Both research runs are done.", at: replyAt }]);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(replyAt),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("queues no reminder behind Julio's running turn that has not read the result yet", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* startDelegates(w, service);
        // Julio's turn keeps working; it has not read either result at the 10-minute sweep.
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "running" });
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs + MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        // Minutes later the same turn reads both results and replies.
        w.tasks.set(bot, [
          {
            id: "task-opus",
            childThreadId: delegateA,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
          {
            id: "task-neon",
            childThreadId: delegateB,
            completionDelivery: { state: "acknowledged", observedByRunId: botRun },
          },
        ]);
        const replyAt = START + 20 * MINUTE;
        w.replies.set(`${bot}:${botRun}`, [{ text: "Both research runs are done.", at: replyAt }]);
        w.runs.set(`${bot}:${botRun}`, {
          ordinal: 1,
          status: "completed",
          completedAt: DateTime.makeUnsafe(replyAt),
        });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, botRun));
        yield* service.sweep;
        assert.deepStrictEqual(w.wakes, []);
        assert.deepStrictEqual(openWorkOf(w.shells.get(bot)), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("allows markReported in a wake turn that Julio's own message joined as a steer", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        const joinedRun = RunId.make("run-bot-joined-by-julio");
        w.shells.get(bot)!.activeRunId = joinedRun;
        w.steeredJulioRuns.add(joinedRun);
        const marked = yield* service.markReported({
          botThreadId: bot,
          id,
          callerRun: { id: joinedRun, enteredAt: START },
        });
        assert.deepStrictEqual(marked, { status: "pending" });
      }),
    );
  }).pipe(provideSql),
);

it.effect("does not close open work when a peer took reply ownership before the answer", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        const mixedRun = RunId.make("run-bot-peer-owned");
        w.shells.get(bot)!.activeRunId = mixedRun;
        w.steeredJulioRuns.add(mixedRun);
        // Julio steered in, then a peer Bot took reply ownership before the assistant answered.
        w.starts.set(`${bot}:${mixedRun}`, {
          text: "Wake",
          createdBy: "agent",
          creationSource: "server",
        });
        w.runUserMessages.set(`${bot}:${mixedRun}`, [
          {
            id: MessageId.make("msg-julio-steer"),
            role: "user",
            text: "How did the login fix go?",
            createdBy: "user",
            creationSource: "web",
            at: START + 1,
          },
          {
            id: MessageId.make("msg-peer-takeover"),
            role: "user",
            text: "Peer question",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: other,
            at: START + 2,
          },
        ]);
        w.replies.set(`${bot}:${mixedRun}`, [{ text: "Private peer answer.", at: START + 3 }]);
        w.runs.set(`${bot}:${mixedRun}`, {
          ordinal: 2,
          status: "completed",
          completedAt: DateTime.makeUnsafe(START + 3),
        });
        const marked = yield* service.markReported({
          botThreadId: bot,
          id,
          callerRun: { id: mixedRun, enteredAt: START + 10 },
        });
        // Peer-owned reply was not shown to Julio, so it stays pending rather than already reported.
        assert.deepStrictEqual(marked, { status: "pending" });
        // Completing the run with only a peer-owned reply must NOT mark the item reported.
        w.shells.get(bot)!.activeRunId = null;
        yield* service.onMilestone(settled(bot, mixedRun));
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 1);
      }),
    );
  }).pipe(provideSql),
);

it.effect("recognizes a Julio steer across a restart continuation when checking heardSince", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        yield* service.onMilestone(settled(worker, workerRun));
        const id = openWorkOf(w.shells.get(bot))[0]!.id;
        const cutRun = RunId.make("run-bot-cut-steer");
        const resumedRun = RunId.make("run-bot-resumed-steer");
        w.starts.set(`${bot}:${cutRun}`, {
          text: "Wake",
          createdBy: "agent",
          creationSource: "server",
        });
        w.runUserMessages.set(`${bot}:${cutRun}`, [
          {
            id: MessageId.make("msg-julio-before-restart"),
            role: "user",
            text: "Tell me how the login test went.",
            createdBy: "user",
            creationSource: "web",
            at: START + 1,
          },
        ]);
        w.runs.set(`${bot}:${cutRun}`, {
          ordinal: 2,
          status: "interrupted",
          completedAt: DateTime.makeUnsafe(START + 2),
        });
        w.starts.set(`${bot}:${resumedRun}`, {
          text: "Continue where you left off.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.runs.set(`${bot}:${resumedRun}`, {
          ordinal: 3,
          status: "completed",
          restartContinuationOfRunId: cutRun,
          completedAt: DateTime.makeUnsafe(START + 10),
        });
        w.replies.set(`${bot}:${resumedRun}`, [
          { text: "The login test is fixed.", at: START + 10 },
        ]);
        const wakeRun = RunId.make("run-bot-check");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.wakeRuns.add(wakeRun);
        const marked = yield* service.markReported({
          botThreadId: bot,
          id,
          callerRun: { id: wakeRun, enteredAt: START + 20 },
        });
        assert.deepStrictEqual(marked, { status: "reported" });
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "resolves cross-Bot PR holds, stale bindings, and unbound worker grants for chief checks",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const w = world();
      const chief = ThreadId.make("thread-chief-merge");
      const at = iso(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          // 1. Reporting Bot holds an explicit withheld PR binding -> chief sees it even with different URL casing.
          const withheldGrant = JSON.stringify({
            grantedBy: "julio",
            originBotThreadId: bot,
            originRunId: "run-hold",
            grantedAtMs: START,
            mergeWithheld: true,
            allowedBaseBranches: [],
          });
          yield* sql`INSERT INTO nuko_open_work
            (id, bot_thread_id, environment_id, thread_id, run_id, title, by_julio, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
            VALUES ('ow-hold', ${bot}, '', 'worker-hold', 'run-hold', 'Held PR', 1, ${withheldGrant}, 1, 'running', 1, ${at}, ${at}, ${at})`;
          yield* sql`INSERT INTO nuko_open_work_pull_requests
            (thread_id, pr_key, linked_at, item_id, round, run_id, host_open, project_id, link_identity, origin_event_id, assignment_generation)
            VALUES ('worker-hold', 'github.com:acme/web#777', ${at}, 'ow-hold', 1, 'run-hold', 1, 'proj', ${JSON.stringify(["github.com", "acme/web", 777, "https://github.com/acme/web/pull/777"])}, 'ev-hold', 1)`;

          const holdResult = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/ACME/Web/pull/777/",
            includeAllBots: true,
          });
          assert.deepStrictEqual(holdResult, {
            source: "pr_binding",
            grant: { kind: "withheld", grantedAtMs: START },
            localThreadIds: [ThreadId.make("worker-hold")],
          });

          // 2. Stale PR binding returns stale_binding (and mismatch when paired with an unrelated worker).
          yield* sql`UPDATE nuko_open_work SET assignment_generation = 2 WHERE id = 'ow-hold'`;
          const staleResult = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/acme/web/pull/777",
            includeAllBots: true,
          });
          assert.deepStrictEqual(staleResult, {
            source: "stale_binding",
            grant: { kind: "unrequested" },
          });
          const staleMismatch = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/acme/web/pull/777",
            workerThreadId: ThreadId.make("worker-other"),
            includeAllBots: true,
          });
          assert.deepStrictEqual(staleMismatch, {
            source: "mismatch",
            grant: { kind: "unrequested" },
          });

          // 3. Another Bot's Julio grant (PR-bound or unbound) does not lend Julio-only
          //    exemptions to the chief; it resolves as unrequested.
          const julioGrant = JSON.stringify({
            grantedBy: "julio",
            originBotThreadId: bot,
            originRunId: "run-julio",
            grantedAtMs: START,
            mergeWithheld: false,
            allowedBaseBranches: ["release/1.0"],
          });
          yield* sql`INSERT INTO nuko_open_work
            (id, bot_thread_id, environment_id, thread_id, run_id, title, by_julio, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
            VALUES ('ow-julio-other', ${bot}, '', 'worker-julio-other', 'run-julio', 'Other bot Julio work', 1, ${julioGrant}, 1, 'running', 1, ${at}, ${at}, ${at})`;

          const crossBotWorker = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            workerThreadId: ThreadId.make("worker-julio-other"),
            includeAllBots: true,
          });
          assert.deepStrictEqual(crossBotWorker, {
            source: "worker",
            grant: { kind: "unrequested" },
          });

          yield* sql`INSERT INTO nuko_open_work_pull_requests
            (thread_id, pr_key, linked_at, item_id, round, run_id, host_open, project_id, link_identity, origin_event_id, assignment_generation)
            VALUES ('worker-julio-other', 'github.com:acme/web#778', ${at}, 'ow-julio-other', 1, 'run-julio', 1, 'proj', ${JSON.stringify(["github.com", "acme/web", 778, "https://github.com/acme/web/pull/778"])}, 'ev-julio', 1)`;
          const crossBotBound = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            pullRequestUrl: "https://github.com/acme/web/pull/778",
            includeAllBots: true,
          });
          assert.deepStrictEqual(crossBotBound, {
            source: "pr_binding",
            grant: { kind: "unrequested" },
            localThreadIds: [ThreadId.make("worker-julio-other")],
          });

          // 4. Another Bot's unbound worker with unknown provenance fails closed as not_found.
          yield* sql`INSERT INTO nuko_open_work
            (id, bot_thread_id, environment_id, thread_id, run_id, title, by_julio, merge_grant_json, assignment_generation, state, round, started_at, changed_at, last_activity_at)
            VALUES ('ow-unknown-other', ${bot}, '', 'worker-unknown-other', 'run-unknown', 'Unknown provenance', 2, NULL, 1, 'running', 1, ${at}, ${at}, ${at})`;
          const crossBotUnknown = yield* service.resolveMergeGrant!({
            botThreadId: chief,
            workerThreadId: ThreadId.make("worker-unknown-other"),
            includeAllBots: true,
          });
          assert.deepStrictEqual(crossBotUnknown, {
            source: "not_found",
            grant: null,
          });
        }),
      );
    }).pipe(provideSql),
);
