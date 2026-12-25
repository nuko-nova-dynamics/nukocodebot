import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  isLiveSubagentShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

vi.hoisted(() => {
  process.env.NUKO_HINDSIGHT_URL = "http://memory.invalid/";
  process.env.NUKO_HINDSIGHT_SHARED_BANK = "shared-bank";
  process.env.NUKO_HINDSIGHT_BANK_PREFIX = "bot-";
});

import {
  makeNode,
  makeProviderThread,
  makeRun,
  makeTurnItem,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import { BotService } from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { traceSqlRouting } from "../../persistence/testkit/SqliteRouting.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import { RoutineService } from "../routines/RoutineService.ts";
import { ensureHandBackTables } from "./handBack.ts";
import { archivedStandbyBots, buildStandbySnapshot } from "./snapshot.ts";

const HOME_ENV = EnvironmentId.make("env:home");
const PROJECT_ID = ProjectId.make("project:bots");
const PROVIDER_INSTANCE = ProviderInstanceId.make("claude");
const MODEL_SELECTION = { instanceId: PROVIDER_INSTANCE, model: "test-model" };
const CREATED_AT = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const UPDATED_AT = DateTime.makeUnsafe("2026-12-01T01:00:00.000Z");
const SETTLED_AT = DateTime.makeUnsafe("2026-12-01T01:05:00.000Z");
const ARCHIVED_AT = DateTime.makeUnsafe("2026-12-01T01:10:00.000Z");

const makeThreadRecord = (
  id: ThreadId,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  createdBy: "agent",
  creationSource: "provider",
  id,
  projectId: PROJECT_ID,
  title: `Thread ${id}`,
  providerInstanceId: PROVIDER_INSTANCE,
  modelSelection: MODEL_SELECTION,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const insertThreadRows = Effect.fn("test.insertThreadRows")(function* (
  sql: SqlClient.SqlClient,
  threads: ReadonlyArray<OrchestrationV2AppThread>,
) {
  yield* sql.withTransaction(
    Effect.forEach(
      threads,
      (thread) => {
        const createdAt = DateTime.formatIso(thread.createdAt);
        const updatedAt = DateTime.formatIso(thread.updatedAt);
        const archivedAt =
          thread.archivedAt === null ? null : DateTime.formatIso(thread.archivedAt);
        const deletedAt = thread.deletedAt === null ? null : DateTime.formatIso(thread.deletedAt);
        const payloadJson = JSON.stringify({
          ...thread,
          createdAt,
          updatedAt,
          archivedAt,
          deletedAt,
          settledAt: thread.settledAt === null ? null : DateTime.formatIso(thread.settledAt),
          lastVisitedAt:
            thread.lastVisitedAt === null ? null : DateTime.formatIso(thread.lastVisitedAt),
        });
        return sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id,
            runtime_mode, interaction_mode, active_provider_thread_id,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${thread.id}, ${thread.projectId}, ${thread.title}, ${thread.providerInstanceId},
            ${thread.providerInstanceId}, ${thread.runtimeMode}, ${thread.interactionMode},
            ${thread.activeProviderThreadId}, ${createdAt}, ${updatedAt},
            ${archivedAt}, ${deletedAt}, ${payloadJson}
          )
        `;
      },
      { discard: true },
    ),
  );
});

const insertRun = (
  sql: SqlClient.SqlClient,
  run: Pick<OrchestrationV2Run, "id" | "threadId" | "ordinal" | "status"> & {
    readonly payloadExtra?: Record<string, unknown>;
    readonly completedAt?: string | null;
  },
) => {
  const requestedAt = "2026-12-01T01:00:00.000Z";
  const completedAt = run.completedAt ?? null;
  return sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status,
      requested_at, completed_at, payload_json
    ) VALUES (
      ${run.id}, ${run.threadId}, ${run.ordinal}, ${PROVIDER_INSTANCE}, NULL, ${run.status},
      ${requestedAt}, ${completedAt},
      ${JSON.stringify({
        id: run.id,
        threadId: run.threadId,
        ordinal: run.ordinal,
        provider: PROVIDER_INSTANCE,
        providerThreadId: null,
        status: run.status,
        requestedAt,
        startedAt: requestedAt,
        completedAt,
        ...run.payloadExtra,
      })}
    )
  `;
};

const testProviderInstance = {
  instanceId: PROVIDER_INSTANCE,
  driverKind: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  textGeneration: fromRunner("Fixture", () => Effect.succeed(""), { toolFree: true }),
} as unknown as ProviderInstance;

const makeTestLayer = (onGetThreadShell?: (id: ThreadId) => void) => {
  const dbLayer = SqlitePersistence.layerMemory;
  const realProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(dbLayer),
  );
  const wrappedProjection = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureHandBackTables(sql);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      return {
        ...store,
        getThreadShell: (id: ThreadId) => {
          onGetThreadShell?.(id);
          return store.getThreadShell(id);
        },
      };
    }),
  ).pipe(Layer.provideMerge(realProjection));

  const registryLayer = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed([testProviderInstance]),
        getInstance: (id) =>
          Effect.succeed(id === PROVIDER_INSTANCE ? testProviderInstance : undefined),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

  const settingsLayer = ServerSettings.layerTest({
    textGenerationModelSelection: MODEL_SELECTION,
  });

  const textGenerationLayer = TextGeneration.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        registryLayer,
        TextGenerators.layer,
        Layer.succeed(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          {} as SourceControlProviderRegistry.SourceControlProviderRegistry["Service"],
        ),
        ProviderInstallationGate.layer,
      ),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected http request")),
      ),
    ),
    Layer.provide(settingsLayer),
    Layer.provide(NodeCrypto.layer),
  );

  return Layer.mergeAll(
    wrappedProjection,
    registryLayer,
    settingsLayer,
    textGenerationLayer,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-standby-snapshot-" }),
    Layer.succeed(
      ServerEnvironmentIdentity,
      ServerEnvironmentIdentity.of({ getEnvironmentId: Effect.succeed(HOME_ENV) }),
    ),
    Layer.succeed(BotService, {
      watches: () => Effect.succeed([]),
    } as unknown as BotService["Service"]),
    Layer.succeed(RoutineService, {
      list: () => Effect.succeed({ routines: [], timeZone: null }),
    } as unknown as RoutineService["Service"]),
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

const legacyStandbyWorkers = Effect.fn("test.legacyStandbyWorkers")(function* (
  botThreadId: ThreadId,
) {
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const grouped = yield* projection.listGroupedWorkerIds(botThreadId);
  const shells = yield* Effect.forEach([...grouped].sort(), (id) => projection.getThreadShell(id), {
    concurrency: 8,
  });
  return shells.flatMap((shell) =>
    shell &&
    !shell.archivedAt &&
    (isLiveSubagentShell(shell) ||
      shell.settledOverride === "active" ||
      (!shell.settledAt && shell.settledOverride !== "settled"))
      ? [
          {
            environmentId: HOME_ENV,
            threadId: shell.id,
            name: shell.title,
            runId: shell.activeRunId,
            seenAt: DateTime.formatIso(shell.updatedAt),
          },
        ]
      : [],
  );
});

it.effect(
  "pre-filters 4,306 grouped workers with 0 output differences, >99.8% fewer getThreadShell calls, and indexed SQL plan",
  () => {
    let shellCalls = 0;
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const botId = ThreadId.make("thread:bot:scale");
      const bot = makeThreadRecord(botId, {
        createdBy: "user",
        creationSource: "web",
        title: "Scale Bot",
        botConfig: { enabled: true, muteChildren: false },
      });

      const workers: Array<OrchestrationV2AppThread> = [];
      for (let i = 0; i < 4300; i++) {
        workers.push(
          makeThreadRecord(ThreadId.make(`thread:worker:settled:${String(i).padStart(4, "0")}`), {
            groupedUnderThreadId: botId,
            settledAt: SETTLED_AT,
            settledOverride: i % 2 === 0 ? "settled" : null,
          }),
        );
      }
      for (let i = 0; i < 3; i++) {
        workers.push(
          makeThreadRecord(ThreadId.make(`thread:worker:unsettled:${i}`), {
            groupedUnderThreadId: botId,
            settledAt: null,
            settledOverride: null,
          }),
        );
      }
      const activeOverrideId = ThreadId.make("thread:worker:override-active");
      workers.push(
        makeThreadRecord(activeOverrideId, {
          groupedUnderThreadId: botId,
          settledAt: SETTLED_AT,
          settledOverride: "active",
        }),
      );
      const liveSubagentId = ThreadId.make("thread:worker:settled-live-subagent");
      workers.push(
        makeThreadRecord(liveSubagentId, {
          groupedUnderThreadId: botId,
          settledAt: SETTLED_AT,
          settledOverride: "settled",
          lineage: {
            parentThreadId: botId,
            relationshipToParent: "subagent",
            rootThreadId: botId,
          },
        }),
      );
      const archivedId = ThreadId.make("thread:worker:archived");
      workers.push(
        makeThreadRecord(archivedId, {
          groupedUnderThreadId: botId,
          archivedAt: ARCHIVED_AT,
          settledAt: null,
          settledOverride: null,
        }),
      );

      yield* insertThreadRows(sql, [bot, ...workers]);
      yield* insertRun(sql, {
        id: RunId.make("run:live-subagent"),
        threadId: liveSubagentId,
        ordinal: 1,
        status: "running",
      });

      shellCalls = 0;
      const expectedWorkers = yield* legacyStandbyWorkers(botId);
      const oldShellCalls = shellCalls;

      shellCalls = 0;
      const traced = traceSqlRouting();
      const snapshot = yield* traced.trace(buildStandbySnapshot(botId, null));
      const newShellCalls = shellCalls;

      assert.deepEqual(snapshot.workers, expectedWorkers);
      assert.equal(oldShellCalls, 4306);
      assert.equal(newShellCalls, 5);

      const workerQuery = traced.queries.find((entry) =>
        entry.query.includes("$.groupedUnderThreadId"),
      );
      assert.isDefined(workerQuery);
      const planRows = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${workerQuery.query}`,
        [botId],
      );
      const plan = planRows.map((row) => row.detail).join("\n");
      assert.include(plan, "nuko_projection_threads_group_idx");
      assert.notInclude(plan, "SCAN t");
    }).pipe(Effect.provide(makeTestLayer(() => void shellCalls++)));
  },
);

it.effect("matches legacy output losslessly across every isLiveSubagentShell source", () => {
  let shellCalls = 0;
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const botId = ThreadId.make("thread:bot:live-sources");
    const bot = makeThreadRecord(botId, {
      createdBy: "user",
      creationSource: "web",
      title: "Live Sources Bot",
      botConfig: { enabled: true, muteChildren: false },
    });

    const settledWorker = (
      id: string,
      extra: Partial<OrchestrationV2AppThread> = {},
    ): OrchestrationV2AppThread =>
      makeThreadRecord(ThreadId.make(id), {
        groupedUnderThreadId: botId,
        settledAt: SETTLED_AT,
        settledOverride: "settled",
        ...extra,
      });

    const liveRunId = ThreadId.make("thread:live:run-running");
    const queuedRunId = ThreadId.make("thread:live:run-queued");
    const waitingRunId = ThreadId.make("thread:live:run-waiting");
    const runlessNodeId = ThreadId.make("thread:live:runless-node");
    const runtimeReqId = ThreadId.make("thread:live:runtime-request");
    const linkReqId = ThreadId.make("thread:live:link-request");
    const bgTurnItemId = ThreadId.make("thread:live:bg-turn-item");
    const providerBgId = ThreadId.make("thread:live:provider-bg-task");
    const watchedPrId = ThreadId.make("thread:live:watched-pr");
    const owedDeliveryId = ThreadId.make("thread:live:owed-delivery");
    const archivedLiveId = ThreadId.make("thread:neg:archived-live");
    const completedIdleId = ThreadId.make("thread:neg:completed-idle");
    const unwatchedPrId = ThreadId.make("thread:neg:unwatched-pr");
    const overrideSettledNullAtId = ThreadId.make("thread:neg:override-settled-null-at");

    const providerThreadId = ProviderThreadId.make("pt:bg-task");
    const threads: Array<OrchestrationV2AppThread> = [
      bot,
      settledWorker(liveRunId),
      settledWorker(queuedRunId),
      settledWorker(waitingRunId),
      settledWorker(runlessNodeId, {
        lineage: {
          parentThreadId: botId,
          relationshipToParent: "subagent",
          rootThreadId: botId,
        },
      }),
      settledWorker(runtimeReqId),
      settledWorker(linkReqId),
      settledWorker(bgTurnItemId),
      settledWorker(providerBgId, { activeProviderThreadId: providerThreadId }),
      settledWorker(watchedPrId, {
        pullRequests: [
          {
            host: "github.com",
            repository: "acme/web",
            number: 42,
            url: "https://github.com/acme/web/pull/42",
            source: "manual",
            linkedAt: "2026-12-01T01:00:00.000Z",
            snapshot: null,
            stack: null,
            watch: {
              startedAt: "2026-12-01T01:00:00.000Z",
              headSha: "abc1234",
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-12-01T01:00:00.000Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
              checksPending: true,
            },
          },
        ],
      }),
      settledWorker(owedDeliveryId),
      settledWorker(archivedLiveId, { archivedAt: ARCHIVED_AT }),
      settledWorker(completedIdleId),
      settledWorker(unwatchedPrId, {
        pullRequests: [
          {
            host: "github.com",
            repository: "acme/web",
            number: 99,
            url: "https://github.com/acme/web/pull/99",
            source: "manual",
            linkedAt: "2026-12-01T01:00:00.000Z",
            snapshot: null,
            stack: null,
          },
        ],
      }),
      makeThreadRecord(overrideSettledNullAtId, {
        groupedUnderThreadId: botId,
        settledAt: null,
        settledOverride: "settled",
      }),
    ];
    yield* insertThreadRows(sql, threads);

    yield* insertRun(sql, {
      id: RunId.make("run:r1"),
      threadId: liveRunId,
      ordinal: 1,
      status: "running",
    });
    yield* insertRun(sql, {
      id: RunId.make("run:r2"),
      threadId: queuedRunId,
      ordinal: 1,
      status: "queued",
    });
    yield* insertRun(sql, {
      id: RunId.make("run:r3"),
      threadId: waitingRunId,
      ordinal: 1,
      status: "waiting",
    });
    yield* insertRun(sql, {
      id: RunId.make("run:r-arch"),
      threadId: archivedLiveId,
      ordinal: 1,
      status: "running",
    });
    yield* insertRun(sql, {
      id: RunId.make("run:r-idle"),
      threadId: completedIdleId,
      ordinal: 1,
      status: "completed",
      completedAt: "2026-12-01T01:01:00.000Z",
    });

    yield* store.apply(
      nodeUpdatedEvent(
        "event:runless-node",
        makeNode(runlessNodeId, NodeId.make("node:runless"), UPDATED_AT, {
          kind: "root_turn",
          status: "running",
          runId: null,
        }),
      ),
    );

    const runtimeReq: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("req:pending"),
      nodeId: NodeId.make("node:req"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: UPDATED_AT,
      resolvedAt: null,
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests (
        runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
        created_at, resolved_at, payload_json
      ) VALUES (
        ${runtimeReq.id}, ${runtimeReqId}, ${runtimeReq.nodeId}, NULL, 'user_input', 'pending',
        '2026-12-01T01:00:00.000Z', NULL,
        ${JSON.stringify({
          ...runtimeReq,
          createdAt: "2026-12-01T01:00:00.000Z",
        })}
      )
    `;

    yield* store.apply(
      turnItemUpdatedEvent(
        "event:link-waiting",
        makeTurnItem(linkReqId, TurnItemId.make("item:link-waiting"), UPDATED_AT, {
          type: "link_request",
          nodeId: NodeId.make("node:link-waiting"),
          status: "waiting",
          title: "Link machine",
          hint: "vps",
          reason: "Connect",
          linkStatus: "pending",
        }),
      ),
    );

    const bgRunId = RunId.make("run:bg-completed");
    yield* store.apply(
      runEvent(
        "event:bg-run",
        "run.created",
        makeRun(bgTurnItemId, bgRunId, UPDATED_AT, {
          status: "completed",
          completedAt: UPDATED_AT,
        }),
      ),
    );
    yield* store.apply(
      turnItemUpdatedEvent(
        "event:bg-subagent",
        makeTurnItem(bgTurnItemId, TurnItemId.make("item:bg-subagent"), UPDATED_AT, {
          type: "subagent",
          runId: bgRunId,
          status: "running",
          title: "Child worker",
          subagentId: NodeId.make("node:bg-subagent"),
          origin: "provider_native",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: PROVIDER_INSTANCE,
          childThreadId: null,
          prompt: "work",
          result: null,
        }),
      ),
    );

    yield* store.apply(
      runEvent(
        "event:pt-run",
        "run.created",
        makeRun(providerBgId, RunId.make("run:pt-completed"), UPDATED_AT, {
          status: "completed",
          completedAt: UPDATED_AT,
        }),
      ),
    );
    yield* store.apply(
      providerThreadUpdatedEvent(
        "event:pt-bg",
        makeProviderThread(providerBgId, providerThreadId, UPDATED_AT, {
          providerInstanceId: PROVIDER_INSTANCE,
          pendingBackgroundTasks: [
            { taskId: "bg-1", kind: "background_task", description: "indexing" },
          ],
        }),
      ),
    );

    const owedRunId = RunId.make("run:owed-delivery");
    const owedSubagentNodeId = NodeId.make("node:owed-subagent");
    yield* insertRun(sql, {
      id: owedRunId,
      threadId: owedDeliveryId,
      ordinal: 1,
      status: "completed",
      completedAt: "2026-12-01T01:01:00.000Z",
      payloadExtra: {
        delegatedCompletion: {
          disposition: "open",
          delivery: { messageId: "msg:wake-1" },
        },
      },
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, run_id, parent_node_id, provider, origin, status,
        completion_delivery_state, started_at, completed_at, updated_at, payload_json
      ) VALUES (
        ${owedSubagentNodeId}, ${owedDeliveryId}, ${owedRunId}, 'node:parent',
        ${PROVIDER_INSTANCE}, 'app_owned', 'completed', 'pending',
        '2026-12-01T01:00:00.000Z', '2026-12-01T01:01:00.000Z', '2026-12-01T01:01:00.000Z',
        ${JSON.stringify({ id: owedSubagentNodeId, threadId: owedDeliveryId, runId: owedRunId })}
      )
    `;
    yield* store.apply(
      turnItemUpdatedEvent(
        "event:owed-subagent",
        makeTurnItem(owedDeliveryId, TurnItemId.make("item:owed-subagent"), UPDATED_AT, {
          type: "subagent",
          runId: owedRunId,
          nodeId: owedSubagentNodeId,
          status: "completed",
          title: "Finished delegate awaiting delivery",
          subagentId: owedSubagentNodeId,
          origin: "app_owned",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: PROVIDER_INSTANCE,
          childThreadId: null,
          prompt: "delegate",
          result: "done",
        }),
      ),
    );

    const expectedWorkers = yield* legacyStandbyWorkers(botId);
    shellCalls = 0;
    const snapshot = yield* buildStandbySnapshot(botId, null);

    assert.deepEqual(snapshot.workers, expectedWorkers);
    assert.deepEqual(
      snapshot.workers.map((w) => w.threadId),
      [
        bgTurnItemId,
        linkReqId,
        owedDeliveryId,
        providerBgId,
        queuedRunId,
        liveRunId,
        waitingRunId,
        runlessNodeId,
        runtimeReqId,
        watchedPrId,
      ].sort(),
    );
    assert.equal(shellCalls, 10);
  }).pipe(Effect.provide(makeTestLayer(() => void shellCalls++)));
});

it.effect("handles empty grouped workers and empty threads cleanly", () => {
  let shellCalls = 0;
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(yield* archivedStandbyBots(), []);

    const botId = ThreadId.make("thread:bot:empty");
    yield* insertThreadRows(sql, [
      makeThreadRecord(botId, {
        createdBy: "user",
        creationSource: "web",
        title: "Solo Bot",
        botConfig: { enabled: true, muteChildren: false },
      }),
    ]);

    const snapshot = yield* buildStandbySnapshot(botId, null);
    assert.deepEqual(snapshot.workers, []);
    assert.equal(shellCalls, 0);
  }).pipe(Effect.provide(makeTestLayer(() => void shellCalls++)));
});

it.effect(
  "archivedStandbyBots uses project_settled_idx and filters out stand-ins and subagents",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const archivedBotId = ThreadId.make("thread:bot:archived-real");
      const standInId = ThreadId.make("thread:bot:archived-standin");
      const subagentBotId = ThreadId.make("thread:bot:archived-subagent");
      const activeBotId = ThreadId.make("thread:bot:active");

      const rows: Array<OrchestrationV2AppThread> = [
        makeThreadRecord(activeBotId, {
          createdBy: "user",
          creationSource: "web",
          title: "Active Bot",
          botConfig: { enabled: true, muteChildren: false },
        }),
        makeThreadRecord(archivedBotId, {
          projectId: ProjectId.make("project:archive-a"),
          createdBy: "user",
          creationSource: "web",
          title: "Archived Bot",
          archivedAt: ARCHIVED_AT,
          botConfig: { enabled: true, muteChildren: false },
        }),
        makeThreadRecord(standInId, {
          projectId: ProjectId.make("project:archive-b"),
          createdBy: "user",
          creationSource: "web",
          title: "Archived Stand-in",
          archivedAt: ARCHIVED_AT,
          botConfig: {
            enabled: true,
            muteChildren: false,
            standbyOf: { homeEnvironmentId: HOME_ENV, botThreadId: archivedBotId },
          },
        }),
        makeThreadRecord(subagentBotId, {
          projectId: ProjectId.make("project:archive-b"),
          title: "Archived Subagent",
          archivedAt: ARCHIVED_AT,
          lineage: {
            parentThreadId: archivedBotId,
            relationshipToParent: "subagent",
            rootThreadId: archivedBotId,
          },
          botConfig: { enabled: true, muteChildren: false },
        }),
      ];
      for (let i = 0; i < 200; i++) {
        rows.push(
          makeThreadRecord(ThreadId.make(`thread:unarchived:${i}`), {
            projectId: ProjectId.make(`project:work-${i % 5}`),
            settledAt: SETTLED_AT,
          }),
        );
      }
      yield* insertThreadRows(sql, rows);

      const traced = traceSqlRouting();
      const bots = yield* traced.trace(archivedStandbyBots());
      assert.deepEqual(
        bots.map((bot) => bot.id),
        [archivedBotId],
      );

      const archivedQuery = traced.queries.find((entry) =>
        entry.query.includes("orchestration_v2_projection_threads_project_settled_idx"),
      );
      assert.isDefined(archivedQuery);
      const planRows = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${archivedQuery.query}`,
      );
      const plan = planRows.map((row) => row.detail).join("\n");
      assert.include(plan, "orchestration_v2_projection_threads_project_settled_idx");
      assert.notInclude(plan, "SCAN t");
    }).pipe(Effect.provide(makeTestLayer())),
);
