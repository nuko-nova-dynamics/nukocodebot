import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  NUKO_BOT_CHAT_WS_METHODS,
  NukoListedOpenWorkDismissInput,
  NukoOpenWorkDismissInput,
  NukoOpenWorkItem,
  WsRpcGroup,
  type MilestoneEvent,
  type OrchestrationV2DomainEvent,
  type OrchestratorMcpThreadReadResult,
  RunId,
  ThreadId,
  TurnItemId,
  MessageId,
  EventId,
  GitRefName,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as BotService from "../../bots/BotService.ts";
import * as GitManager from "../../git/GitManager.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestSyncReactor from "../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { nukoCaptureWithThreads } from "../botTurnNote.ts";
import { nukoRunLive } from "../botCallsInFlight.ts";
import { nukoBotChatRpcHandlers } from "../botChat/rpc.ts";
import { ensureRoutineTables } from "../routines/routineStore.ts";
import {
  followLinkedWorker,
  LINKED_WORKER_WATCH_INTERVAL,
  makeLinkedRepairState,
  repairLinkedItems,
} from "../linkedWorkerWatches.ts";
import { restartContinuations } from "../restartContinuation.testkit.ts";
import * as OpenWork from "./OpenWorkService.ts";
import { expectRead, makeOpenWorkStore } from "./openWorkStore.ts";
import { OPEN_WORK_THRESHOLDS } from "./thresholds.ts";
import { ensureBotWakeBatch, makeBotWakeBatch } from "../botWakeBatch.ts";
import { bindingKey, claimReportedPullRequests } from "./reportedPullRequests.ts";
import {
  ensureOpenWorkTable,
  makeOpenWorkStore as makeReportedOpenWorkStore,
} from "./openWorkStore.ts";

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

/** Threads, runs and messages the service reads, and the wakes and updates it sends. */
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
  /** The run each restart continuation message started, by the run it continues. */
  const continuations = new Map<RunId, RunId>();
  /** Runs a person or Bot pressed Stop on. */
  const stops = new Set<RunId>();
  const sent = new Map<string, Array<{ text: string; at: number }>>();
  const replies = new Map<string, Array<{ text: string; at: number }>>();
  const wakes: Array<BotService.BotWake> = [];
  const messaged: Array<{ threadId: ThreadId; kind: unknown }> = [];
  const refuseWakes = { now: false };
  /** Bot runs Julio's own message started, as PR #34's attestation reads them. */
  const julioRuns = new Set<string>();
  /** Bot runs a watch update started, attested as not Julio's. */
  const wakeRuns = new Set<string>();

  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed((shells.get(threadId) ?? null) as never),
    getThreadRecords: ((
      threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      filter: { messageRunIds?: ReadonlyArray<RunId> } = {},
    ) => {
      const run = filter.messageRunIds?.[0];
      const woken = run !== undefined && wakeRuns.has(run);
      if (run === undefined || (!julioRuns.has(run) && !woken))
        return Effect.succeed({ runs: [], turnItems: [], messages: [] } as never);
      return Effect.succeed({
        runs: [{ id: run, ordinal: 1, startedAt: DateTime.makeUnsafe(START), completedAt: null }],
        turnItems: [
          { type: "user_message", inputIntent: "turn_start", messageId: `m-${run}`, ordinal: 0 },
        ],
        messages: [
          {
            id: `m-${run}`,
            threadId,
            runId: run,
            role: "user",
            createdBy: woken ? "agent" : "user",
            creationSource: woken ? "server" : "web",
            text: "How did it go?",
            attachments: [],
            createdAt: DateTime.makeUnsafe(START - 1),
          },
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
      return Effect.succeed((run === undefined ? undefined : { id: runId, ...run }) as never);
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
    getRunMessage: (threadId, runId) => Effect.succeed(starts.get(`${threadId}:${runId}`) as never),
    getThreadRecords: ((
      threadId: ThreadId,
      fields: ReadonlyArray<string>,
      filter: { turnItemRunId?: RunId; messageRunIds?: ReadonlyArray<RunId> },
    ) =>
      Effect.succeed(
        (fields.includes("runs")
          ? {
              runs: [...runs]
                .filter(([key]) => key.startsWith(`${threadId}:`))
                .map(([key, run]) => ({ id: key.slice(threadId.length + 1), ...run })),
              providerTurns: [],
              turnItems: [],
            }
          : fields.includes("turnItems")
            ? {
                turnItems: (sent.get(`${threadId}:${filter.turnItemRunId}`) ?? []).map((entry) => ({
                  type: "dynamic_tool",
                  toolName: "mcp__t3-code__send_to_user",
                  output: { structuredContent: { sentMessage: entry.text } },
                  completedAt: DateTime.makeUnsafe(entry.at),
                  updatedAt: DateTime.makeUnsafe(entry.at),
                })),
              }
            : {
                messages: (replies.get(`${threadId}:${filter.messageRunIds?.[0]}`) ?? []).map(
                  (entry) => ({
                    text: entry.text,
                    streaming: false,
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
  /** Builds the service; each call is a fresh server start over the same database. */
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
    // A restart neither forgets the item nor wakes the Bot about it again.
    yield* w.start((service) => service.sweep);
    assert.lengthOf(w.wakes, 1);
    yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.sweep;
        const listed = openWorkOf(w.shells.get(bot))[0];
        assert.strictEqual(listed?.unreported, true);
        assert.isDefined(listed?.listedAt);
        // The Bot's chat metadata is untouched; the push relay raises the item on its own.
        assert.deepStrictEqual(w.messaged, []);
        // The wake turn: something unrelated reached Julio, and the Bot never marked the item.
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.starts.set(`${bot}:${wakeRun}`, {
          text: w.wakes[0]!.text,
          createdBy: "agent",
          creationSource: "server",
        });
        // Without an attested run nothing is checked, so the mark is refused.
        const unattested = yield* service.markReported({ botThreadId: bot, id, callerRun: null });
        assert.isTrue("refused" in unattested);
        const wakeCaller = { id: wakeRun, enteredAt: START };
        const refused = yield* service.markReported({
          botThreadId: bot,
          id,
          callerRun: wakeCaller,
        });
        assert.isTrue("refused" in refused);
        w.sent.set(`${bot}:${wakeRun}`, [
          { text: "The deploy is still running.", at: START + 2 * 3_600_000 },
        ]);
        yield* service.onMilestone(settled(bot, wakeRun));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
        // A later turn tells Julio and marks it.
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

it.effect.each([
  "merged",
  "closed",
  "expired",
  "relinked",
  "julian",
  "crossed",
  "rebound",
  "origin-retry",
] as const)(
  "wakes the reporting owner when the worker PR is %s after its final settled refresh",
  (scenario) =>
    Effect.gen(function* () {
      const waitsForDetail =
        scenario === "merged" || scenario === "julian" || scenario === "crossed";
      const terminal = waitsForDetail ? "merged" : "closed";
      const expireInFlight = scenario === "expired";
      const replaced = scenario === "relinked";
      const rebound = scenario === "rebound";
      const originRetry = scenario === "origin-retry";
      const w = world();
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotWakeBatch(sql);
      const queue = makeBotWakeBatch(sql);
      const store = makeReportedOpenWorkStore(sql);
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
      const replacementLinked = yield* Deferred.make<void>();
      let initialOwnedReads = 0;
      let sameLinkedAt = false;
      let staleOpenArmed: number | null = null;
      const finalRead = {
        owned: yield* Deferred.make<void>(),
        ordinary: yield* Deferred.make<void>(),
      };
      const sweeps = yield* Queue.unbounded<void>();
      let phase: "initial" | "settling" | "later" = "initial";
      let hostState: "open" | typeof terminal = "open";
      let ordinaryReads = 0;
      let terminalReads = 0;
      let originReadFailures = 0;
      const terminalAt = iso(START + MINUTE);
      const readyAt = scenario === "crossed" ? terminalAt.replace(/Z$/, "+0000") : terminalAt;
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
      const capturedOpen = sql<{ readonly host_open: number }>`
        SELECT host_open FROM nuko_open_work_pull_requests WHERE thread_id = ${worker}
      `.pipe(Effect.map(([row]) => row?.host_open ?? null));
      const completedCreate = (id: string): OrchestrationV2DomainEvent => ({
        id: EventId.make(id),
        type: "turn-item.updated",
        threadId: worker,
        providerInstanceId,
        occurredAt: now,
        payload: {
          type: "command_execution",
          id: TurnItemId.make(id),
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

      const host = Layer.mock(PullRequestService.PullRequestService)({
        withSharedProjectReads: (effect) => effect,
        batchesReads: () => Effect.succeed(false),
        invalidate: () => Effect.void,
        subscribeStateChanges: Effect.succeed(Stream.empty),
        summary: (ref) => {
          const owned = ref.repository === "fixture/owned";
          const observed =
            scenario === "crossed" && hostState === "merged" && terminalReads === 0
              ? "closed"
              : hostState;
          return Effect.succeed({
            provider: SourceControlProviderKind.make("github"),
            projectId,
            repository: ref.repository,
            number: ref.number,
            url: owned ? workerUrl : otherUrl,
            title: "Synthetic title must never become a Bot instruction",
            headBranch: GitRefName.make("fixture"),
            baseBranch: GitRefName.make("main"),
            state: observed,
            updatedAt: observed === "open" ? iso(START) : terminalAt,
            closedAt: observed === "closed" && scenario !== "crossed" ? readyAt : null,
            mergedAt:
              observed === "merged"
                ? terminalReads > 0
                  ? readyAt
                  : scenario === "julian"
                    ? "2460000.5"
                    : null
                : null,
            stack: null,
          }).pipe(
            Effect.tap(() => {
              if (rebound && phase === "initial" && owned && ++initialOwnedReads === 1) {
                return Effect.gen(function* () {
                  // The host already supplied an open response for the original link. Withdraw
                  // it before that response can commit. The event reader can link a newly
                  // attested incarnation while the same (serial) host reader is still waiting.
                  const original = yield* projections.getThread(worker);
                  const unlink: OrchestrationV2DomainEvent = {
                    id: EventId.make("unlink-during-open"),
                    type: "thread.pull-request-synced",
                    threadId: worker,
                    providerInstanceId,
                    occurredAt: now,
                    payload: { ...original, pullRequests: [] },
                  };
                  yield* sink.write({ events: [unlink] });
                  yield* Queue.offer(stream, unlink);
                  yield* Queue.offer(stream, completedCreate("synthetic-replacement"));
                  yield* Deferred.await(replacementLinked);
                  sameLinkedAt =
                    original.pullRequests?.[0]?.linkedAt ===
                    (yield* current("fixture/owned"))?.linkedAt;
                }).pipe(Effect.orDie);
              }
              if (phase === "settling")
                return Deferred.succeed(owned ? finalRead.owned : finalRead.ordinary, undefined);
              if (phase === "later") {
                if (!owned) ordinaryReads++;
                else if (observed !== "open") {
                  terminalReads++;
                  // Deterministically age the record between the due claim and terminal commit.
                  if (expireInFlight) {
                    // The test database write is not a forge failure.
                    const expiredAt = iso(START - OPEN_WORK_THRESHOLDS.keepSettledMs);
                    return sql`UPDATE nuko_open_work SET changed_at = ${expiredAt}`.pipe(
                      Effect.orDie,
                      Effect.asVoid,
                    );
                  }
                }
              }
              return Effect.void;
            }),
          );
        },
      });
      const sqlForReactor = new Proxy(sql, {
        apply(target, receiver, args) {
          if (
            originRetry &&
            phase === "later" &&
            originReadFailures === 0 &&
            Array.isArray(args[0]) &&
            typeof args[0][0] === "string" &&
            args[0][0].includes("SELECT thread_id, linked_at, origin_event_id")
          ) {
            originReadFailures++;
            return Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({ cause: null }),
              }),
            );
          }
          return Reflect.apply(target, receiver, args);
        },
      });
      const syncLayer = PullRequestSyncReactor.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            host,
            NodeCrypto.layer,
            Layer.succeed(SqlClient.SqlClient, sqlForReactor),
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
                  const existingLink = () => {
                    const link = thread.pullRequests?.find(
                      (entry) =>
                        entry.repository === command.repository && entry.number === command.number,
                    );
                    if (!link) throw new Error("Fixture received a sync before the PR was linked");
                    return link;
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
                            ...existingLink(),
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
                    command.type === "thread.pull-request.link" &&
                    command.commandId.includes("synthetic-replacement")
                  )
                    yield* Deferred.succeed(replacementLinked, undefined);
                  if (
                    command.type === "thread.pull-request-link.sync" &&
                    command.snapshot.state === "open"
                  ) {
                    if (rebound && initialOwnedReads === 1)
                      staleOpenArmed = yield* capturedOpen.pipe(Effect.orDie);
                    yield* Deferred.succeed(initiallyOpen, undefined);
                  }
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
          // The real PR reactor derives the origin from a completed command; the dispatch bridge
          // commits the exact event shapes to the real SQLite event sink.
          yield* Queue.offer(stream, completedCreate("synthetic-create"));
          yield* Deferred.await(initiallyOpen);
          yield* reactor.drain;
          const owned = (yield* current("fixture/owned"))!;
          assert.strictEqual(owned.snapshot?.state, "open");
          if (rebound) {
            assert.deepStrictEqual(
              {
                sameLinkedAt,
                initialOwnedReads,
                staleOpenArmed,
                freshOpenArmed: yield* capturedOpen,
                wakes: yield* wakes,
              },
              {
                sameLinkedAt: true,
                initialOwnedReads: 2,
                staleOpenArmed: 0,
                freshOpenArmed: 1,
                wakes: [],
              },
            );
            return;
          }

          // A manually linked same-number PR on the very same worker is the negative control.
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
          assert.strictEqual((yield* current("fixture/unrelated"))?.snapshot?.state, "open");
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
          assert.strictEqual((yield* current("fixture/owned"))?.snapshot?.state, "open");
          assert.deepStrictEqual(yield* wakes, []);

          // Only the fake remote changes. There is no client refresh, close command,
          // webhook, PubSub notification or new thread activity to trigger synchronization.
          if (scenario === "closed") {
            // Another thread in the same project has a final (older) snapshot of the same PR.
            // Its normal no-poll policy must not starve the reported worker sharing this group.
            const sibling = yield* projections.getThread(other);
            const old = iso(START - MINUTE);
            yield* sink.write({
              events: [
                {
                  id: EventId.make("synthetic-older-sibling"),
                  type: "thread.pull-request-synced",
                  threadId: other,
                  providerInstanceId,
                  occurredAt: settledAt,
                  payload: {
                    ...sibling,
                    pullRequests: [
                      {
                        ...owned,
                        source: "manual",
                        snapshot: { ...owned.snapshot!, state: "merged", mergedAt: old },
                      },
                    ],
                  },
                },
              ],
            });
          }
          if (replaced) {
            // An unlink and replayed created-shaped relink can share every persisted field, even
            // linkedAt. The removal ends the original authority; the replacement did not earn it.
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
          let duringOriginFailure: unknown;
          for (let minute = 0; minute < 15; minute++) {
            yield* TestClock.adjust("1 minute");
            yield* Queue.take(sweeps);
            yield* reactor.drain;
            if (originRetry && minute === 0) {
              duringOriginFailure = {
                originReadFailures,
                terminalReads,
                state: (yield* current("fixture/owned"))?.snapshot?.state,
                wakes: yield* wakes,
              };
            }
          }
          if (originRetry)
            assert.deepStrictEqual(duringOriginFailure, {
              originReadFailures: 1,
              terminalReads: 0,
              state: "open",
              wakes: [],
            });
          const ownerWakes = yield* wakes;
          const stored = (yield* current("fixture/owned"))?.snapshot;
          assert.deepStrictEqual(
            {
              terminalReads,
              storedState: stored?.state,
              storedTerminalAt:
                (terminal === "merged" ? stored?.mergedAt : stored?.closedAt) ?? null,
              ordinaryReads,
              pendingOwnerWakes: ownerWakes.map((wake) => [wake.bot_thread_id, wake.sent_at]),
            },
            {
              terminalReads: replaced ? 0 : waitsForDetail ? 2 : 1,
              storedState: replaced ? "open" : terminal,
              storedTerminalAt: replaced ? null : readyAt,
              ordinaryReads: 0,
              pendingOwnerWakes: expireInFlight || replaced ? [] : [[bot, null]],
            },
          );
          const pending = yield* queue.next(bot, "fixture-consumer", new Set());
          assert.strictEqual(
            pending?.text,
            expireInFlight || replaced ? undefined : `Worker PR #97 was ${terminal}.\n${workerUrl}`,
          );
          assert.isUndefined(yield* queue.next(other, "nonowner", new Set()));
          if (!expireInFlight) {
            assert.deepStrictEqual(
              yield* sql`SELECT thread_id FROM nuko_open_work_pull_requests WHERE thread_id = ${worker}`,
              [],
              "a sealed or revoked binding cannot participate in a later sweep",
            );
          }
        }).pipe(Effect.provide(syncLayer), Effect.scoped),
      );
      if (rebound) return;
      const row = yield* store.byKey(bot, "", worker);
      if (expireInFlight)
        assert.isUndefined(row, "normal retention should prune this expired report");
      else
        assert.deepStrictEqual(row && [row.state, row.round, row.outcome], [
          "reported",
          1,
          "completed",
        ]);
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
      yield* addThread("disabled");
      yield* addThread("standby", { enabled: true, standbyOf: { botThreadId: "owner" } });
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
          run?: string;
          env?: string;
          capturedOpen?: number;
          state?: string;
          workerArchived?: boolean;
          workerStandby?: boolean;
          links?: object[];
          project?: string;
        } = {},
      ) =>
        Effect.gen(function* () {
          yield* addThread(
            id,
            options.workerStandby ? { enabled: true, standbyOf: { botThreadId: "owner" } } : null,
            options.workerArchived,
          );
          yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${options.project ?? "fixture"},
            payload_json = json_set(payload_json, '$.settledOverride','settled', '$.pullRequests',json(${JSON.stringify(options.links ?? [liveLink])}))
            WHERE thread_id = ${id}`;
          yield* sql`INSERT INTO nuko_open_work
        (id,bot_thread_id,environment_id,thread_id,run_id,title,state,round,started_at,changed_at,last_activity_at)
        VALUES (${id},${options.owner ?? "owner"},${options.env ?? ""},${id},${options.run ?? "run-1"},${id},
          ${options.state ?? "reported"},${options.round ?? 1},${at},${options.updated ?? at},${at})`;
          yield* sql`INSERT INTO nuko_open_work_pull_requests (thread_id,pr_key,linked_at,item_id,round,run_id,host_open,project_id,link_identity,origin_event_id)
        VALUES (${id},'pr-key',${at},${id},1,'run-1',${options.capturedOpen ?? 1},'fixture',
          ${JSON.stringify([liveLink.host, liveLink.repository, liveLink.number, liveLink.url])},${id})`;
        });
      yield* add("aaa-unlinked", { links: [] });
      yield* add("aaa-replacement", {
        links: [{ ...liveLink, linkedAt: iso(START + 1) }],
      });
      yield* add("aaa-watch", { links: [{ ...liveLink, watch: { wakes: 0 } }] });
      yield* add("aaa-ended-watch", { links: [{ ...liveLink, endedWatch: { wakes: 0 } }] });
      yield* add("aaa-dismissed", { links: [{ ...liveLink, source: "stack-dismissed" }] });
      yield* add("aaa-manual", { links: [{ ...liveLink, source: "manual" }] });
      yield* add("aaa-already-merged", {
        links: [{ ...liveLink, snapshot: { state: "merged", mergedAt: at } }],
      });
      yield* add("aaa-offset-already-merged", {
        links: [
          { ...liveLink, snapshot: { state: "merged", mergedAt: at.replace(/Z$/, "+0000") } },
        ],
      });
      yield* add("aaa-other-host", { links: [{ ...liveLink, host: "elsewhere.example" }] });
      yield* add("aaa-other-repo", { links: [{ ...liveLink, repository: "fixture/other" }] });
      yield* add("aaa-other-number", { links: [{ ...liveLink, number: 98 }] });
      yield* add("aaa-project-moved", { project: "foreign-project" });
      yield* add("aaa-standby", { owner: "standby" });
      yield* add("aaa-disabled", { owner: "disabled" });
      yield* add("aaa-archived", { owner: "archived" });
      yield* add("aaa-worker-standby", { workerStandby: true });
      yield* add("aaa-worker-archived", { workerArchived: true });
      yield* add("aaa-remote", { env: "foreign" });
      yield* add("aaa-superseded", { round: 2 });
      yield* add("aaa-different-run", { run: "run-2" });
      yield* add("aaa-ended", { state: "ended" });
      yield* add("aaa-not-observed", { capturedOpen: 0 });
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
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id FROM nuko_open_work_pull_requests WHERE thread_id LIKE 'eligible-%'`,
        [],
      );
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
        // As the MCP intake runs the tool: the scope carries the Bot's run from tool entry.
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
        // The worker's result wakes the Bot as soon as its last turn settled.
        const wakeRun = RunId.make("run-bot-wake");
        w.shells.get(bot)!.activeRunId = wakeRun;
        yield* nukoRunLive(bot, wakeRun);
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "completed" });
        w.runs.set(`${bot}:${wakeRun}`, { ordinal: 2, status: "running" });
        yield* TestClock.adjust(1000);
        assert.include((yield* mark(bot, id)) as { refused: string }, {
          refused:
            "Julio has not heard the outcome from you in this turn. Tell him with send_to_user first, then mark it.",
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
      // A row left running across a restart, its run settled and its thread deleted meanwhile.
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
        // The follower's read of the first round returns late.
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
        // An answer to a thread with no open work starts nothing.
        yield* service.onDomainEvent(sendMessage(bot, worker, answer, "answer"));
        yield* service.onDomainEvent(sendMessage(bot, routineThread, routineRun, "routine"));
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 0);
        // A launch does; a later follow-up moves the same item to its new run.
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun, "launch"));
        // Nico hands work to Ana; Ana's answer back is not Ana's open work.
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
        // A later read with other activity and the approval still open keeps it waiting.
        yield* service.linkedRead({
          ...at,
          title: "Build",
          activityAtMs: START + 1,
          waitingForInput: true,
        });
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "needsInput");
        // Waiting longer than stalledMs for Julio's input must not immediately flag stalled on resume.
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
        // The machine keeps answering while the worker is quiet.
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

it.effect("sets no wake flag when the Bot could not be woken, and wakes it once later", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* service.onMilestone(settled(worker, workerRun));
        // Archived between the liveness check and the wake.
        w.refuseWakes.now = true;
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedWakeMs);
        yield* service.sweep;
        assert.lengthOf(w.wakes, 0);
        w.refuseWakes.now = false;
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

it.effect("never wakes an archived Bot about its open work", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* service.onMilestone(settled(worker, workerRun));
        w.shells.get(bot)!.archivedAt = "2026-11-29T14:01:00.000Z";
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.unreportedEscalateMs * 2);
        yield* service.sweep;
      }),
    );
    assert.lengthOf(w.wakes, 0);
  }).pipe(provideSql),
);

const decodeLegacyDismiss = Schema.decodeUnknownSync(NukoOpenWorkDismissInput);
const decodeListedDismiss = Schema.decodeUnknownSync(NukoListedOpenWorkDismissInput);
const decodeOpenWorkItem = Schema.decodeUnknownSync(NukoOpenWorkItem);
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

it.effect("versioned dismissal cannot close a follow-up seen only after the client read", () =>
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
        const location = { botThreadId: bot, environmentId: remote, threadId: worker };
        const launch = {
          ...location,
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
        assert.strictEqual(shown?.unreported, true);
        const [first] = yield* service.linkedEndedItems;
        assert.strictEqual(shown?.dismissRound, first!.round);
        const request = { threadId: bot, itemId: shown!.id, round: shown!.dismissRound! };
        const withoutRound = { threadId: bot, itemId: request.itemId };
        assert.deepStrictEqual(decodeLegacyDismiss(withoutRound), withoutRound);
        assert.throws(() => decodeListedDismiss(withoutRound));
        assert.throws(() => decodeListedDismiss({ ...request, round: 0 }));
        assert.deepStrictEqual(decodeListedDismiss(request), request);
        // A stored projection from before this capability can still decode without the token.
        const { dismissRound: _round, ...legacyProjection } = shown!;
        assert.isUndefined(decodeOpenWorkItem(legacyProjection).dismissRound);

        assert.isTrue(yield* service.linkedResumed({ id: first!.id, round: first!.round }));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        assert.isUndefined(openWorkOf(w.shells.get(bot))[0]?.dismissRound);
        // The server has not received the stale request before the follow-up was already running.
        assert.deepStrictEqual(yield* dismiss(request), unavailable);
        const nextRequest = { ...request, round: request.round + 1 };
        assert.deepStrictEqual(yield* dismiss(nextRequest), unavailable);
        assert.strictEqual((yield* store.byId(request.itemId))?.state, "running");

        yield* service.linkedEnded({ ...launch, outcome: "completed" });
        assert.isUndefined(openWorkOf(w.shells.get(bot))[0]?.dismissRound);
        assert.deepStrictEqual(yield* dismiss(nextRequest), unavailable);
        yield* list;
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.dismissRound, nextRequest.round);
        assert.deepStrictEqual(yield* dismiss(request), unavailable);
        assert.deepStrictEqual(yield* dismiss({ ...nextRequest, threadId: other }), unavailable);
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
        assert.deepStrictEqual(
          [closed.state, closed.closed_by, closed.round],
          ["closed", "julio", nextRequest.round],
        );
        assert.strictEqual(w.shells.get(bot)?.botConfig?.openWork?.[0]?.state, "closed");
        assert.isUndefined(w.shells.get(bot)?.botConfig?.openWork?.[0]?.dismissRound);
        yield* TestClock.adjust(MINUTE);
        assert.deepStrictEqual(yield* dismiss(nextRequest), { status: "alreadyDismissed" });
        assert.strictEqual((yield* store.byId(request.itemId))?.changed_at, closed.changed_at);

        const later = { ...launch, runId: RunId.make("run-worker-new-assignment") };
        yield* service.linkedOpened(later);
        yield* service.linkedEnded({ ...later, outcome: "completed" });
        yield* list;
        const reported = (yield* store.byId(request.itemId))!;
        assert.isTrue(
          yield* store.transition(
            reported.id,
            expectRead(reported),
            "reported",
            DateTime.formatIso(DateTime.makeUnsafe(START)),
          ),
        );
        // The old view still shows the row; the server must not change the report into a dismissal.
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.dismissRound, reported.round);
        assert.deepStrictEqual(
          yield* dismiss({ ...nextRequest, round: reported.round }),
          unavailable,
        );
        assert.strictEqual((yield* store.byId(request.itemId))?.state, "reported");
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
  "follows a worker into its restart continuation instead of ending it as interrupted",
  () =>
    Effect.gen(function* () {
      const w = world();
      yield* TestClock.setTime(START);
      const continuation = RunId.make("run-worker-continued");
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          // The update restarts the server mid-turn: the run is interrupted, then continued.
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "interrupted" });
          yield* service.onMilestone(settled(worker, workerRun, "interrupted"));
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "running",
            restartContinuationOfRunId: workerRun,
          });
          yield* service.reconcile;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "completed",
            restartContinuationOfRunId: workerRun,
          });
          yield* service.onMilestone(settled(worker, continuation));
          const [item] = openWorkOf(w.shells.get(bot));
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "completed"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "keeps a worker's item running while Nuko continues a run a restart cancelled, then ends it with the continuation's outcome",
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
          // Restart recovery cancels the run and plans its continuation in the same write.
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

it.effect("ends a worker's item as cancelled when someone stops the worker", () =>
  Effect.gen(function* () {
    const w = world();
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        // A Stop ends a running turn as interrupted and leaves its request on the run.
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "interrupted" });
        w.stops.add(workerRun);
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun, "interrupted"));
        yield* service.reconcile;
        const [item] = openWorkOf(w.shells.get(bot));
        assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "cancelled"]);
      }),
    );
  }).pipe(provideSql),
);

it.effect("ends a worker's item as interrupted when Nuko gives up continuing a cut run", () =>
  Effect.gen(function* () {
    const w = world();
    const restart = yield* restartContinuations;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
        w.shells.get(worker)!.activeRunId = null;
        yield* restart.plan(worker, workerRun);
        yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        // The continuation ran and declined, for example because the thread was archived.
        yield* restart.settle;
        yield* service.reconcile;
        const [item] = openWorkOf(w.shells.get(bot));
        assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "interrupted"]);
      }),
    );
  }).pipe(provideSql),
);

it.effect("follows an item that already ended cancelled into the continuation it missed", () =>
  Effect.gen(function* () {
    const w = world();
    const continuation = RunId.make("run-worker-continued");
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        // A server without this fix ended the item when restart recovery cancelled its run.
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
        w.shells.get(worker)!.activeRunId = continuation;
        w.runs.set(`${worker}:${continuation}`, {
          ordinal: 2,
          status: "running",
          restartContinuationOfRunId: workerRun,
        });
        yield* service.reconcile;
        const [item] = openWorkOf(w.shells.get(bot));
        assert.deepStrictEqual([item?.state, item?.outcome], ["running", undefined]);
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "keeps a worker's item running when its cut run's settle arrives after the continuation",
  () =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      const continuation = RunId.make("run-worker-continued");
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          yield* restart.plan(worker, workerRun);
          // The continuation started and its effect settled before the cancel reached open work.
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "running",
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          w.shells.get(worker)!.activeRunId = continuation;
          yield* restart.settle;
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        }),
      );
    }).pipe(provideSql),
);

it.effect("follows a continuation of the later run an item ended at, not of its first run", () =>
  Effect.gen(function* () {
    const w = world();
    const later = RunId.make("run-worker-2");
    const continuation = RunId.make("run-worker-3");
    const shell = w.shells.get(worker)! as Shell & { pendingBackgroundTasks?: unknown };
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        // Run 1 completes while a subagent works; run 2 then ends the item, cancelled.
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        shell.activeRunId = null;
        shell.pendingBackgroundTasks = [{ taskId: "agent-1", kind: "subagent" }];
        yield* service.onMilestone(settled(worker, workerRun));
        shell.pendingBackgroundTasks = [];
        w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "cancelled" });
        yield* service.onMilestone(settled(worker, later, "cancelled"));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
        // Run 2 was cut by a restart that the old server did not see through.
        w.runs.set(`${worker}:${continuation}`, {
          ordinal: 3,
          status: "running",
          restartContinuationOfRunId: later,
        });
        shell.activeRunId = continuation;
        yield* service.reconcile;
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "keeps a worker's item running while a continuation that failed to start is retried",
  () =>
    Effect.gen(function* () {
      const w = world();
      const continuation = RunId.make("run-worker-continued");
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          w.shells.get(worker)!.activeRunId = null;
          // The continuation failed before its prompt; its retry is not enqueued yet.
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "failed",
            startedAt: null,
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          yield* service.sweep;
          assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "ends a worker's item when its continuation keeps failing to start, past a held prompt",
  () =>
    Effect.gen(function* () {
      const w = world();
      const held = RunId.make("run-worker-held");
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          w.shells.get(worker)!.activeRunId = null;
          // Three starts failed before their prompt, so no retry follows the last.
          let source = workerRun;
          for (const ordinal of [2, 3, 4]) {
            const next = RunId.make(`run-worker-${ordinal}`);
            w.runs.set(`${worker}:${next}`, {
              ordinal,
              status: "failed",
              startedAt: null,
              restartContinuationOfRunId: source,
            });
            w.continuations.set(source, next);
            source = next;
          }
          w.runs.set(`${worker}:${held}`, { ordinal: 5, status: "queued", queueHeld: true });
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          // A sweep reconciles and then syncs the Bot's list after the startup reconcile too.
          yield* service.sweep;
          const [item] = openWorkOf(w.shells.get(bot));
          assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "interrupted"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "ends a worker's item as interrupted when the server stops after a continuation failed to start and before its retry was written",
  () =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      const continuation = RunId.make("run-worker-continued");
      yield* TestClock.setTime(START);
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          w.shells.get(worker)!.activeRunId = null;
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "failed",
            startedAt: null,
            completedAt: DateTime.makeUnsafe(START),
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          assert.strictEqual(item()?.state, "running");
        }),
      );
      // The next server start finds the failed start and no retry effect: nothing will write one.
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 minute");
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running", "the retry may still be written");
          yield* TestClock.adjust("2 minutes");
          yield* service.sweep;
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "interrupted"]);
          // The end is final: a retry written this late finds its place taken and never runs.
          yield* restart.plan(worker, continuation);
          assert.isTrue(Option.isNone(yield* restart.next));
          yield* service.sweep;
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "interrupted"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "keeps a worker's item running while its continuation's run has not started, and ends it as cancelled when someone stops that run",
  () =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      const continuation = RunId.make("run-worker-continued");
      yield* TestClock.setTime(START);
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          w.shells.get(worker)!.activeRunId = null;
          yield* restart.plan(worker, workerRun);
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          // Recovery dispatched the continuation. The orchestrator has not started it yet.
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "starting",
            startedAt: null,
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          yield* restart.settle;
          yield* TestClock.adjust("20 minutes");
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "interrupted",
            startedAt: null,
            restartContinuationOfRunId: workerRun,
          });
          w.stops.add(continuation);
          yield* service.sweep;
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "cancelled"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "ends an item that moved to a continuation as interrupted when the next restart takes that start back",
  () =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      const continuation = RunId.make("run-worker-continued");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          yield* restart.plan(worker, workerRun);
          // The continuation is marked running before its provider has taken the prompt.
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 2,
            status: "running",
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          shell.activeRunId = continuation;
          yield* restart.settle;
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");
        }),
      );
      // The server stops there. Startup takes the start back and cancels the continuation, and
      // nothing continues it: the work ends as the Bot is told, not as a person's cancel.
      w.runs.set(`${worker}:${continuation}`, {
        ordinal: 2,
        status: "cancelled",
        startedAt: null,
        restartContinuationOfRunId: workerRun,
      });
      shell.activeRunId = null;
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.sweep;
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "interrupted"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect.each([
  { lost: true, outcome: "interrupted", what: "background work the turn awaited" },
  { lost: false, outcome: "completed", what: "nothing the turn awaited" },
] as const)(
  "ends a completed turn's item as $outcome when the restart cancelled $what and Nuko does not continue it",
  ({ lost, outcome }) =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      const shell = w.shells.get(worker)! as Shell & { pendingBackgroundTasks?: unknown };
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          // The turn completes while a subagent it started still works.
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          shell.activeRunId = null;
          shell.pendingBackgroundTasks = [{ taskId: "agent-1", kind: "subagent" }];
          yield* service.onMilestone(settled(worker, workerRun));
          assert.strictEqual(item()?.state, "running");
          // The restart ends the subagent and plans a continuation, which then declines.
          shell.pendingBackgroundTasks = [];
          w.runs.set(`${worker}:${workerRun}`, {
            ordinal: 1,
            status: "completed",
            ...(lost ? { restartCancelledBackgroundWork: [{ kind: "subagent" }] } : {}),
          });
          yield* restart.plan(worker, workerRun);
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");
          yield* restart.settle;
          yield* service.sweep;
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", outcome]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "keeps a worker's item running when a turn fails while a later turn already runs, and ends it with that turn",
  () =>
    Effect.gen(function* () {
      const w = world();
      const later = RunId.make("run-worker-2");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "failed" });
          // Julio already sent the worker another message, which runs.
          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "running" });
          shell.activeRunId = later;
          yield* service.onMilestone(settled(worker, workerRun, "failed"));
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "completed" });
          shell.activeRunId = null;
          yield* service.onMilestone(settled(worker, later));
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "completed"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "ends a worker's item with a later turn's end when an earlier turn's failure is handled after it",
  () =>
    Effect.gen(function* () {
      const w = world();
      const later = RunId.make("run-worker-2");
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          // Turn 1 failed and turn 2 ran and completed before turn 1's settle was handled.
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "failed" });
          w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "completed" });
          w.shells.get(worker)!.activeRunId = null;
          yield* service.onMilestone(settled(worker, workerRun, "failed"));
          assert.strictEqual(item()?.state, "running");
          yield* service.onMilestone(settled(worker, later));
          assert.deepStrictEqual([item()?.state, item()?.outcome], ["ended", "completed"]);
        }),
      );
    }).pipe(provideSql),
);

it.effect(
  "keeps a cut turn's item running past a queued prompt someone cancelled, and ends it with the continuation",
  () =>
    Effect.gen(function* () {
      const w = world();
      const restart = yield* restartContinuations;
      const cancelledPrompt = RunId.make("run-worker-2");
      const continuation = RunId.make("run-worker-3");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          // A follow-up queued behind turn 1 was cancelled before it started; then a restart
          // cut turn 1 and planned its continuation.
          w.runs.set(`${worker}:${cancelledPrompt}`, {
            ordinal: 2,
            status: "cancelled",
            startedAt: null,
          });
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "cancelled" });
          shell.activeRunId = null;
          yield* restart.plan(worker, workerRun);
          yield* service.onMilestone(settled(worker, workerRun, "cancelled"));
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 3,
            status: "running",
            restartContinuationOfRunId: workerRun,
          });
          w.continuations.set(workerRun, continuation);
          shell.activeRunId = continuation;
          yield* restart.settle;
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${continuation}`, {
            ordinal: 3,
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
  "keeps a worker's item running when a follow-up its Bot queued is cancelled before it starts, and ends it with the running turn",
  () =>
    Effect.gen(function* () {
      const w = world();
      const followUp = RunId.make("run-worker-2");
      const shell = w.shells.get(worker)!;
      const item = () => openWorkOf(w.shells.get(bot))[0];
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          // The Bot queues a follow-up behind the running turn; someone cancels it before it starts.
          w.runs.set(`${worker}:${followUp}`, { ordinal: 2, status: "queued", startedAt: null });
          yield* service.onDomainEvent(sendMessage(bot, worker, followUp, "message-2"));
          w.runs.set(`${worker}:${followUp}`, { ordinal: 2, status: "cancelled", startedAt: null });
          yield* service.sweep;
          assert.strictEqual(item()?.state, "running");
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          shell.activeRunId = null;
          yield* service.onMilestone(settled(worker, workerRun));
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
        // One of two requests is answered; the other still blocks the worker.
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
          // A wake leads the Bot to a follow-up on the same worker, in a turn Julio did not start.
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
    assert.notInclude(unknown, "t3_bot_open_work_close");
    assert.include(unknown, "Tell him the outcome with send_to_user");
    assert.include(yield* reminder("wake"), "A routine result nobody asked for");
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
          // The worker started a newer run by itself.
          const [ended] = yield* service.linkedEndedItems;
          assert.isTrue(yield* service.linkedResumed({ id: ended!.id, round: ended!.round }));
          assert.deepStrictEqual(yield* service.linkedEndedItems, []);
          const [item] = openWorkOf(w.shells.get(bot));
          assert.deepStrictEqual(
            [item?.state, item?.unreported, item?.outcome],
            ["running", undefined, undefined],
          );
          // A worker that then waits forever on a background task still shows as stalled.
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

it.effect("keeps a local worker's item running while background work holds it", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const later = RunId.make("run-worker-2");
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
        // The task finished, the worker ran once more by itself and stopped.
        shell.pendingBackgroundTasks = [];
        w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "completed" });
        yield* service.onMilestone(settled(worker, later));
        const [item] = openWorkOf(w.shells.get(bot));
        assert.deepStrictEqual([item?.state, item?.outcome], ["ended", "completed"]);
        // Done: the sweeps after it remind once and never reopen the item.
        for (let minute = 0; minute < 15; minute += 1) {
          yield* TestClock.adjust(MINUTE);
          yield* service.sweep;
        }
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
      }),
    );
    assert.deepStrictEqual(
      w.wakes.map((wake) => wake.notification.summary),
      ["Fix flaky login test ended unreported"],
    );
  }).pipe(provideSql),
);

it.effect("puts a local item that ended early back to running when its worker runs again", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const later = RunId.make("run-worker-2");
    const shell = w.shells.get(worker)!;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        shell.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
        w.runs.set(`${worker}:${later}`, { ordinal: 2, status: "running" });
        shell.activeRunId = later;
        yield* service.reconcile;
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
      }),
    );
  }).pipe(provideSql),
);

const remoteRun = (n: number) => RunId.make(`run-remote-${n}`);
const linkedAt = { botThreadId: bot, environmentId: remote, threadId: worker, runId: remoteRun(1) };
const linkedScope = { environmentId: remote } as unknown as McpInvocationScope;
/** A read of the linked worker: runs newest first, the newest `active` or finished. */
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
    nextPosition: null,
  }) as never;

it.effect.each([
  { name: "a row whose watch saw run 1 end", before: false },
  { name: "a row written before ended_run_id existed", before: true },
])("reminds once and never reopens $name when runs 2 to 6 finished", ({ before }) =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    const watched: Array<unknown> = [];
    const sql = yield* SqlClient.SqlClient;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.linkedOpened({
          ...linkedAt,
          title: "Audit",
          machine: "mac",
          callerRun: null,
          kind: "assignment",
        });
        yield* service.linkedEnded({ ...linkedAt, outcome: "completed" });
        if (before) yield* sql`UPDATE nuko_open_work SET ended_run_id = NULL`;
        const repair = repairLinkedItems(
          { readThread: () => Effect.succeed(peerRead(6, false)) },
          {
            isBot: () => Effect.succeed(true),
            linkedWatches: Effect.succeed(new Map()),
            addWatch: (_bot, watch) =>
              Effect.sync(() => {
                watched.push(watch);
                return [];
              }),
          },
          service,
          () => Effect.succeed(linkedScope),
          makeLinkedRepairState(),
        );
        for (let minute = 0; minute < 15; minute += 1) {
          yield* TestClock.adjust(MINUTE);
          yield* repair;
          yield* service.sweep;
        }
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "ended");
      }),
    );
    assert.deepStrictEqual(
      w.wakes.map((wake) => wake.notification.summary),
      ["Audit ended unreported"],
    );
    assert.deepStrictEqual(watched, []);
  }).pipe(provideSql),
);

it.effect("ends a reopened item once when its run finishes between the reopen and the watch", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    // The repair reads run 2 active; run 2 has finished by the time the watch poll reads.
    let peer = peerRead(2, true);
    const watches = new Map<ThreadId, ReadonlyArray<never>>();
    const workerWakes: Array<BotService.BotWake> = [];
    yield* w.start((service) =>
      Effect.gen(function* () {
        // The five-second watch poll, over whatever watches exist when it runs.
        const poll = Effect.suspend(() =>
          Effect.forEach(
            [...(watches.get(bot) ?? [])] as ReadonlyArray<{ runId?: RunId }>,
            (watch) =>
              followLinkedWorker(
                { readThread: () => Effect.succeed(peer) },
                {
                  wakeLinkedWorker: (wake) =>
                    Effect.sync(() => {
                      workerWakes.push(wake);
                      if (wake.ends.length > 0) watches.delete(bot);
                    }),
                },
                linkedScope,
                bot,
                { environmentId: remote, threadId: worker, ...watch },
                0,
                service,
              ),
            { discard: true },
          ),
        ).pipe(Effect.orDie);
        yield* service.linkedOpened({
          ...linkedAt,
          title: "Audit",
          machine: "mac",
          callerRun: null,
          kind: "assignment",
        });
        yield* service.linkedEnded({ ...linkedAt, outcome: "completed" });
        yield* repairLinkedItems(
          { readThread: () => Effect.succeed(peer) },
          {
            isBot: () => Effect.succeed(true),
            linkedWatches: Effect.succeed(watches),
            addWatch: (_bot, watch) =>
              Effect.sync(() => {
                watches.set(bot, [{ ...watch, addedAt: "" }] as never);
                return [];
              }),
          },
          {
            ...service,
            // The poll runs on both sides of the reopen, with run 2 finished.
            linkedResumed: (input) =>
              Effect.gen(function* () {
                peer = peerRead(2, false);
                yield* poll;
                const moved = yield* service.linkedResumed(input);
                yield* poll;
                return moved;
              }),
          },
          () => Effect.succeed(linkedScope),
          makeLinkedRepairState(),
        );
        yield* poll;
        const [item] = yield* service.linkedEndedItems;
        assert.strictEqual(item?.endedRunId, remoteRun(2));
        assert.deepStrictEqual(yield* service.linkedLiveItems, []);
        assert.deepStrictEqual(watches.get(bot), undefined);
      }),
    );
    assert.deepStrictEqual(
      workerWakes.map((wake) => [wake.key.includes("run-remote-2"), wake.ends.length]),
      [[true, 1]],
    );
  }).pipe(provideSql),
);

it.effect(
  "delivers the linked Bot's run 2 reply by the next watch poll and ends its work once at run 5",
  () =>
    Effect.gen(function* () {
      const w = world();
      const at = (time: string) => TestClock.setTime(Date.parse(`2026-11-30T${time}Z`));
      const wakes = new Map<string, BotService.BotWake>();
      let watched = true;
      const review = { taskId: "review", kind: "subagent" as const };
      const read = (n: number, pending: boolean) => {
        const snapshot = peerRead(n, false) as OrchestratorMcpThreadReadResult;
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

it.effect("a quiet linked PR watch stalls once without closing its open-work item", () =>
  Effect.gen(function* () {
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.linkedOpened({
          ...linkedAt,
          title: "Audit",
          machine: "mac",
          callerRun: null,
          kind: "assignment",
        });
        const snapshot = peerRead(1, false) as OrchestratorMcpThreadReadResult;
        const response: OrchestratorMcpThreadReadResult = {
          ...snapshot,
          thread: {
            ...snapshot.thread,
            pendingBackgroundTasks: [
              {
                taskId: "pull-request-watch:github.com/acme/app#1",
                kind: "monitor" as const,
                awaited: true,
              },
            ],
          },
        };
        const poll = followLinkedWorker(
          { readThread: () => Effect.succeed(response) },
          { wakeLinkedWorker: () => Effect.die("the PR watch still holds the work open") },
          linkedScope,
          bot,
          linkedAt,
          0,
          service,
        ).pipe(Effect.orDie);
        yield* poll;
        yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
        yield* poll;
        yield* service.sweep;
        yield* service.sweep;
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.state, "running");
        assert.strictEqual(openWorkOf(w.shells.get(bot))[0]?.stalled, true);
      }),
    );
    assert.deepStrictEqual(
      w.wakes.map((wake) => wake.notification.summary),
      ["Audit looks stalled"],
    );
  }).pipe(provideSql),
);
