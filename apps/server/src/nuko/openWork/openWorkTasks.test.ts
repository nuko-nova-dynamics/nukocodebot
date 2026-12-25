import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { OrchestrationV2LinkOrigin } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { descriptorOf, linkTo, servePeer } from "../../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as OpenWork from "./OpenWorkService.ts";
import { OPEN_WORK_TASK_LEASE_MAX_SECONDS } from "./openWorkStore.ts";
import {
  BRIDGE_PUMP_IDLE_MS,
  OPEN_WORK_TASK_CALLBACK_PATH,
  OpenWorkTaskBridge,
  OpenWorkTaskReturnExecutor,
  callOpenWorkTaskCallback,
  createOpenWorkTaskBridgePump,
  layerOpenWorkTaskBridge,
  normalizeCallbackOrigin,
  recordIncomingOpenWorkTaskCallback,
} from "./taskCallback.ts";
import {
  NukoBotOpenWorkTaskClaim,
  NukoBotOpenWorkTaskClaimUpdate,
  NukoBotOpenWorkTaskCreate,
  NukoBotOpenWorkTaskManage,
  nukoBotOpenWorkTaskClaimHandler,
  nukoBotOpenWorkTaskClaimUpdateHandler,
  nukoBotOpenWorkTaskCreateHandler,
  nukoBotOpenWorkTaskManageHandler,
  openWorkTaskCallbackRouteLayer,
  openWorkTaskReturnExecutorLayer,
} from "./tool.ts";

const homeEnv = EnvironmentId.make("env-laptop");
const laptopEnv = EnvironmentId.make("env-box-1");
const spareBoxEnv = EnvironmentId.make("env-box-2");
const instaboxEnv = EnvironmentId.make("env-instabox");

const leadBot = ThreadId.make("thread-bot-nico");
const localWorker = ThreadId.make("thread-worker-local");
const provider = ProviderInstanceId.make("codex");
const START = Date.UTC(2026, 11, 9, 14, 0, 0);

const TaskToolkit = Toolkit.make(
  NukoBotOpenWorkTaskCreate,
  NukoBotOpenWorkTaskClaim,
  NukoBotOpenWorkTaskClaimUpdate,
  NukoBotOpenWorkTaskManage,
);

const TaskHandlersLayer = McpToolAccess.HandlersLayer.layer(
  McpToolAccess.toLayer(TaskToolkit, {
    t3_bot_open_work_task_create: nukoBotOpenWorkTaskCreateHandler,
    t3_bot_open_work_task_claim: nukoBotOpenWorkTaskClaimHandler,
    t3_bot_open_work_task_claim_update: nukoBotOpenWorkTaskClaimUpdateHandler,
    t3_bot_open_work_task_manage: nukoBotOpenWorkTaskManageHandler,
  }),
);

const localScope = (threadId: ThreadId, bot = false): McpInvocationScope => ({
  environmentId: homeEnv,
  capabilities: new Set(["orchestration"]),
  issuedAt: START,
  requestNamespace: `local:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: provider,
    ...(bot ? { bot: true } : {}),
  },
  client: undefined,
  linkedEnvironments: true,
});

const linkedWorkerScope = (
  peerEnvironmentId: EnvironmentId,
  machineLabel: string,
  workerThreadId: ThreadId,
): McpInvocationScope => ({
  environmentId: homeEnv,
  capabilities: new Set(["orchestration"]),
  issuedAt: START,
  requestNamespace: `peer:${peerEnvironmentId}:${workerThreadId}`,
  thread: undefined,
  client: {
    sessionId: `link:${peerEnvironmentId}`,
    label: machineLabel,
    access: "full-access",
    linked: true,
    peerEnvironmentId,
    senderThread: {
      environmentId: peerEnvironmentId,
      threadId: workerThreadId,
      title: `${machineLabel} worker`,
    },
  },
  linkedEnvironments: true,
});

const makeHarness = (peerLayer?: Layer.Layer<PeerForwarding.PeerForwarding>) => {
  const shells = new Map<
    ThreadId,
    {
      readonly id: ThreadId;
      readonly title: string;
      readonly botConfig: { readonly enabled: true } | null;
      readonly groupedUnderThreadId?: ThreadId;
      readonly archivedAt: null;
      readonly deletedAt: null;
      readonly activeRunId: RunId;
      readonly providerInstanceId: ProviderInstanceId;
      readonly runtimeMode: "full-access";
      readonly interactionMode: "default";
      readonly pendingBackgroundTasks: ReadonlyArray<never>;
      readonly lineage: { readonly parentThreadId: null };
    }
  >([
    [
      leadBot,
      {
        id: leadBot,
        title: "Nico",
        botConfig: { enabled: true },
        archivedAt: null,
        deletedAt: null,
        activeRunId: RunId.make("run-nico-1"),
        providerInstanceId: provider,
        runtimeMode: "full-access",
        interactionMode: "default",
        pendingBackgroundTasks: [],
        lineage: { parentThreadId: null },
      },
    ],
    [
      localWorker,
      {
        id: localWorker,
        title: "Local worker",
        botConfig: null,
        groupedUnderThreadId: leadBot,
        archivedAt: null,
        deletedAt: null,
        activeRunId: RunId.make("run-local-1"),
        providerInstanceId: provider,
        runtimeMode: "full-access",
        interactionMode: "default",
        pendingBackgroundTasks: [],
        lineage: { parentThreadId: null },
      },
    ],
  ]);

  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed((shells.get(id) ?? null) as never),
    dispatch: (() => Effect.succeed({} as never)) as never,
  });
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    listBots: () => Effect.succeed([{ threadId: leadBot, title: "Nico" }]),
  });
  const bots = Layer.mock(BotService.BotService)({
    isBot: (id) => Effect.succeed(shells.get(id)?.botConfig != null),
    wakeLinkedLaunch: () => Effect.succeed(true),
  });
  const env = Layer.mock(ServerEnvironment.ServerEnvironment)({
    getEnvironmentId: Effect.succeed(homeEnv),
  });
  const baseDeps = Layer.mergeAll(
    SqlitePersistence.layerMemory,
    threads,
    projections,
    bots,
    env,
    Layer.mock(EventSink.EventSinkV2)({}),
    NodeCrypto.layer,
  );
  const openWorkLayer = OpenWork.layer.pipe(Layer.provide(baseDeps));
  const handlerDeps =
    peerLayer === undefined
      ? Layer.mergeAll(baseDeps, openWorkLayer)
      : Layer.mergeAll(baseDeps, openWorkLayer, peerLayer);
  const fullLayer = Layer.mergeAll(
    baseDeps,
    openWorkLayer,
    Layer.fresh(TaskHandlersLayer).pipe(Layer.provide(handlerDeps)),
  );
  return { fullLayer };
};

const callTool = <Name extends keyof typeof TaskToolkit.tools>(
  scope: McpInvocationScope,
  name: Name,
  params: Parameters<Toolkit.WithHandler<typeof TaskToolkit.tools>["handle"]>[1],
) =>
  Effect.gen(function* () {
    const toolkit = yield* TaskToolkit;
    const chunks = yield* toolkit
      .handle(name, params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return chunks.at(-1)!;
  }).pipe(Effect.provideService(McpInvocationContext, scope));

it.effect(
  "runs an end-to-end fix -> review -> merge chain across laptop, box-2, and instabox with lease expiry and blocking",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const leadScope = localScope(leadBot, true);
          const laptopFixer = linkedWorkerScope(laptopEnv, "laptop", ThreadId.make("worker-fix-1"));
          const spareBoxReviewer = linkedWorkerScope(
            spareBoxEnv,
            "box-2",
            ThreadId.make("worker-review-1"),
          );
          const instaboxReviewer = linkedWorkerScope(
            instaboxEnv,
            "instabox",
            ThreadId.make("worker-review-2"),
          );
          const laptopMerger = linkedWorkerScope(
            laptopEnv,
            "laptop",
            ThreadId.make("worker-merge-1"),
          );

          // 1. Lead Bot creates the ordered step chain: fix -> review -> merge.
          const created = yield* callTool(leadScope, "t3_bot_open_work_task_create", {
            tasks: [
              { key: "fix", text: "Fix flaky login race", labels: { step: "fix" } },
              {
                key: "review",
                text: "Review login race fix",
                labels: { step: "review" },
                needs: ["fix"],
              },
              {
                key: "merge",
                text: "Merge approved PR",
                labels: { step: "merge" },
                needs: ["review"],
              },
            ],
          });
          assert.isFalse(created.isFailure);
          const createdResult = created.result as {
            tasks: ReadonlyArray<{ id: string; state: string; needs: ReadonlyArray<string> }>;
          };
          assert.strictEqual(createdResult.tasks.length, 3);
          const [fixTask, reviewTask, mergeTask] = createdResult.tasks;
          assert.strictEqual(fixTask!.state, "ready");
          assert.strictEqual(reviewTask!.state, "waiting");
          assert.strictEqual(mergeTask!.state, "waiting");
          assert.deepStrictEqual(reviewTask!.needs, [fixTask!.id]);
          assert.deepStrictEqual(mergeTask!.needs, [reviewTask!.id]);

          // 2. Untrusted worker (missing `from`) gets nothing on pull-claim.
          const untrustedPull = yield* callTool(laptopFixer, "t3_bot_open_work_task_claim", {
            labels: { step: "fix" },
          });
          assert.isFalse(untrustedPull.isFailure);
          assert.deepStrictEqual(untrustedPull.result, { claimed: false, task: null });

          // 3. laptop worker pull-claims `fix` with trusted `from: [leadBot]`, renews, and completes.
          const fixClaim = yield* callTool(laptopFixer, "t3_bot_open_work_task_claim", {
            from: [leadBot],
            labels: { step: "fix" },
            leaseSeconds: 120,
          });
          assert.isFalse(fixClaim.isFailure);
          const fixClaimVal = fixClaim.result as {
            claimed: true;
            task: { id: string; state: string; claimedMachine: string | null };
            claim: { epoch: number; token: string; until: string };
          };
          assert.isTrue(fixClaimVal.claimed);
          assert.strictEqual(fixClaimVal.task.id, fixTask!.id);
          assert.strictEqual(fixClaimVal.task.claimedMachine, "laptop");
          assert.strictEqual(fixClaimVal.claim.epoch, 1);

          yield* TestClock.adjust("60 seconds");
          const fixRenew = yield* callTool(laptopFixer, "t3_bot_open_work_task_claim_update", {
            id: fixTask!.id,
            action: "renew",
            epoch: fixClaimVal.claim.epoch,
            token: fixClaimVal.claim.token,
            leaseSeconds: 120,
          });
          assert.isFalse(fixRenew.isFailure);

          const fixComplete = yield* callTool(laptopFixer, "t3_bot_open_work_task_claim_update", {
            id: fixTask!.id,
            action: "complete",
            epoch: fixClaimVal.claim.epoch,
            token: fixClaimVal.claim.token,
            result: "Fixed in commit abc123",
          });
          assert.isFalse(fixComplete.isFailure);
          const fixCompleteVal = fixComplete.result as {
            task: { state: string };
            unlockedIds?: ReadonlyArray<string>;
          };
          assert.strictEqual(fixCompleteVal.task.state, "completed");
          assert.deepStrictEqual(fixCompleteVal.unlockedIds, [reviewTask!.id]);

          // 4. box-2 worker claims `review` with a 60s lease, then stalls past expiry.
          const reviewClaim1 = yield* callTool(spareBoxReviewer, "t3_bot_open_work_task_claim", {
            from: [leadBot],
            labels: { step: "review" },
            leaseSeconds: 60,
          });
          assert.isFalse(reviewClaim1.isFailure);
          const reviewClaim1Val = reviewClaim1.result as {
            claimed: true;
            task: { id: string; claimedMachine: string | null };
            claim: { epoch: number; token: string; until: string };
          };
          assert.strictEqual(reviewClaim1Val.task.id, reviewTask!.id);
          assert.strictEqual(reviewClaim1Val.task.claimedMachine, "box-2");
          assert.strictEqual(reviewClaim1Val.claim.epoch, 1);

          // Advance past box-2's 60s lease -> instabox takes over at epoch 2.
          yield* TestClock.adjust("61 seconds");
          const reviewClaim2 = yield* callTool(instaboxReviewer, "t3_bot_open_work_task_claim", {
            from: [leadBot],
            labels: { step: "review" },
            leaseSeconds: 120,
          });
          assert.isFalse(reviewClaim2.isFailure);
          const reviewClaim2Val = reviewClaim2.result as {
            claimed: true;
            task: { id: string; claimedMachine: string | null };
            claim: { epoch: number; token: string; until: string };
          };
          assert.strictEqual(reviewClaim2Val.task.id, reviewTask!.id);
          assert.strictEqual(reviewClaim2Val.task.claimedMachine, "instabox");
          assert.isAbove(reviewClaim2Val.claim.epoch, reviewClaim1Val.claim.epoch);

          // Stalled box-2 worker tries to complete -> receives structured claim_lost!
          const staleWrite = yield* callTool(
            spareBoxReviewer,
            "t3_bot_open_work_task_claim_update",
            {
              id: reviewTask!.id,
              action: "complete",
              epoch: reviewClaim1Val.claim.epoch,
              token: reviewClaim1Val.claim.token,
              result: "stale review",
            },
          );
          assert.isFalse(staleWrite.isFailure);
          const staleVal = staleWrite.result as { ok: false; error: string; message: string };
          assert.strictEqual(staleVal.ok, false);
          assert.strictEqual(staleVal.error, "claim_lost");

          // 5. instabox blocks `review` with awaiting_approval; lead unblocks it; instabox finishes it.
          const reviewBlock = yield* callTool(
            instaboxReviewer,
            "t3_bot_open_work_task_claim_update",
            {
              id: reviewTask!.id,
              action: "block",
              epoch: reviewClaim2Val.claim.epoch,
              token: reviewClaim2Val.claim.token,
              kind: "awaiting_approval",
              reason: "Confirm API change before approving",
            },
          );
          assert.isFalse(reviewBlock.isFailure);
          assert.strictEqual(
            (reviewBlock.result as { task: { state: string; blockKind: string } }).task.state,
            "blocked",
          );

          const reviewUnblock = yield* callTool(leadScope, "t3_bot_open_work_task_manage", {
            action: "unblock",
            id: reviewTask!.id,
          });
          assert.isFalse(reviewUnblock.isFailure);
          assert.strictEqual(
            (reviewUnblock.result as { task: { state: string } }).task.state,
            "ready",
          );

          const reviewClaim3 = yield* callTool(instaboxReviewer, "t3_bot_open_work_task_claim", {
            from: [leadBot],
            labels: { step: "review" },
            leaseSeconds: 120,
          });
          assert.isFalse(reviewClaim3.isFailure);
          const reviewClaim3Val = reviewClaim3.result as {
            claimed: true;
            claim: { epoch: number; token: string };
          };
          assert.isAbove(reviewClaim3Val.claim.epoch, reviewClaim2Val.claim.epoch);

          const reviewComplete = yield* callTool(
            instaboxReviewer,
            "t3_bot_open_work_task_claim_update",
            {
              id: reviewTask!.id,
              action: "complete",
              epoch: reviewClaim3Val.claim.epoch,
              token: reviewClaim3Val.claim.token,
              result: "LGTM",
            },
          );
          assert.isFalse(reviewComplete.isFailure);
          assert.deepStrictEqual(
            (reviewComplete.result as { unlockedIds?: ReadonlyArray<string> }).unlockedIds,
            [mergeTask!.id],
          );

          // 6. laptop merger pull-claims `merge` and completes the chain.
          const mergeClaim = yield* callTool(laptopMerger, "t3_bot_open_work_task_claim", {
            from: [leadBot],
            labels: { step: "merge" },
          });
          assert.isFalse(mergeClaim.isFailure);
          const mergeClaimVal = mergeClaim.result as {
            claimed: true;
            task: { id: string };
            claim: { epoch: number; token: string };
          };
          assert.strictEqual(mergeClaimVal.task.id, mergeTask!.id);

          const mergeComplete = yield* callTool(
            laptopMerger,
            "t3_bot_open_work_task_claim_update",
            {
              id: mergeTask!.id,
              action: "complete",
              epoch: mergeClaimVal.claim.epoch,
              token: mergeClaimVal.claim.token,
              result: "Merged commit def456",
            },
          );
          assert.isFalse(mergeComplete.isFailure);

          // Verify all 3 steps are completed.
          const listed = yield* callTool(leadScope, "t3_bot_open_work_task_manage", {
            action: "list",
            state: "completed",
          });
          assert.isFalse(listed.isFailure);
          const completedIds = (
            listed.result as { tasks: ReadonlyArray<{ id: string }> }
          ).tasks.map((task) => task.id);
          assert.deepStrictEqual(completedIds, [fixTask!.id, reviewTask!.id, mergeTask!.id]);
        }).pipe(Effect.provide(makeHarness().fullLayer)),
      );
    }),
);

it.effect(
  "enforces owner trust (`from`), assignee priority (`for`), non-owner edit auto-block, and sweep lease expiry",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const leadScope = localScope(leadBot, true);
          const workerScope = localScope(localWorker, false);

          // Create two ready tasks: one in pool, one specifically assigned to leadBot+deployer.
          const created = yield* callTool(leadScope, "t3_bot_open_work_task_create", {
            tasks: [
              { text: "Pool task", labels: { step: "deploy" } },
              {
                text: "Assigned deploy task",
                labels: { step: "deploy" },
                for: `${leadBot}+deployer`,
              },
            ],
          });
          assert.isFalse(created.isFailure);
          const [poolTask, assignedTask] = (
            created.result as { tasks: ReadonlyArray<{ id: string }> }
          ).tasks;

          // Direct claim without `from` fails with task_not_trusted.
          const untrustedDirect = yield* callTool(workerScope, "t3_bot_open_work_task_claim", {
            id: poolTask!.id,
          });
          assert.isTrue(untrustedDirect.isFailure);
          assert.include(
            (untrustedDirect.result as OrchestratorMcpFailure).message,
            "task_not_trusted:",
          );

          // Worker with profile "deployer" gets the assigned task BEFORE the older pool task!
          const assignedClaim = yield* callTool(workerScope, "t3_bot_open_work_task_claim", {
            from: [leadBot],
            profile: "deployer",
            labels: { step: "deploy" },
            leaseSeconds: 60,
          });
          assert.isFalse(assignedClaim.isFailure);
          const assignedClaimVal = assignedClaim.result as {
            claimed: true;
            task: { id: string };
            claim: { epoch: number; token: string };
          };
          assert.strictEqual(assignedClaimVal.task.id, assignedTask!.id);

          // Sweep expires the lapsed claim and advances its epoch.
          yield* TestClock.adjust("61 seconds");
          const openWork = yield* OpenWork.OpenWork;
          yield* openWork.sweep;
          const afterSweep = (yield* openWork.getTask(assignedTask!.id))!;
          assert.strictEqual(afterSweep.state, "ready");
          assert.strictEqual(afterSweep.epoch, 2);

          // Non-owner editing root text auto-blocks the task with kind `edited`.
          const nonOwnerEdit = yield* callTool(workerScope, "t3_bot_open_work_task_manage", {
            action: "edit",
            id: poolTask!.id,
            text: "Tampered deploy command",
          });
          assert.isFalse(nonOwnerEdit.isFailure);
          const editResult = nonOwnerEdit.result as {
            task: { state: string; blockKind: string | null };
            autoBlocked?: boolean;
          };
          assert.strictEqual(editResult.autoBlocked, true);
          assert.strictEqual(editResult.task.state, "blocked");
          assert.strictEqual(editResult.task.blockKind, "edited");
          // S8: batch creation rejects top-level single-task fields (`needs`, `title`) so deps are never dropped.
          const mixedNeeds = yield* callTool(leadScope, "t3_bot_open_work_task_create", {
            tasks: [{ key: "deploy", text: "Deploy release" }],
            needs: [poolTask!.id],
          });
          assert.isTrue(mixedNeeds.isFailure);
          assert.strictEqual((mixedNeeds.result as OrchestratorMcpFailure).code, "invalid_request");
          const listedAfterMixed = yield* callTool(leadScope, "t3_bot_open_work_task_manage", {
            action: "list",
            state: "all",
          });
          assert.isFalse(listedAfterMixed.isFailure);
          assert.strictEqual(
            (listedAfterMixed.result as { tasks: ReadonlyArray<unknown> }).tasks.length,
            2,
          );
        }).pipe(Effect.provide(makeHarness().fullLayer)),
      );
    }),
);

it.effect(
  "rejects unknown batch task keys (`need`), checks expiry inside the write transaction, and allows fenced linked workers to return-claim only from their origin server",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);

      // S4: typo `need` instead of `needs` is rejected before any task is created.
      const decodeCreate = Schema.decodeUnknownEffect(
        Schema.toCodecJson(NukoBotOpenWorkTaskCreate.parametersSchema),
      );
      const typoResult = yield* decodeCreate({
        tasks: [{ key: "review", text: "Review fix", need: ["fix"] }],
      }).pipe(Effect.result);
      assert.strictEqual(typoResult._tag, "Failure");

      // S1: completion queued before expiry that waits for SQLite's writer lock sees the in-tx clock.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const openWork = yield* OpenWork.OpenWork;
          const created = yield* openWork.createTasks({
            botThreadId: leadBot,
            owner: leadBot,
            tasks: [{ text: "Race expiry test" }],
          });
          assert.isTrue(created.ok);
          if (!created.ok) return;
          const taskId = created.tasks[0]!.id;
          const claimed = yield* openWork.claimTask({
            id: taskId,
            callerId: localWorker,
            from: [leadBot],
            leaseSeconds: 60,
          });
          assert.isTrue(claimed.ok && claimed.claimed);
          if (!claimed.ok || !claimed.claimed) return;

          // Hold SQLite's writer transaction while the clock crosses lease expiry.
          const lockHeld = yield* Deferred.make<void>();
          const releaseLock = yield* Deferred.make<void>();
          const blocker = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* Deferred.succeed(lockHeld, undefined);
                yield* Deferred.await(releaseLock);
              }),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(lockHeld);

          // Advance to T+59s (still live), queue complete, then advance past expiry before releasing lock.
          yield* TestClock.adjust("59 seconds");
          const queuedComplete = yield* openWork
            .updateTaskClaim({
              id: taskId,
              epoch: claimed.claim.epoch,
              token: claimed.claim.token,
              action: { kind: "complete", result: "too late" },
            })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.succeed(releaseLock, undefined);
          yield* Fiber.join(blocker);
          const lateResult = yield* Fiber.join(queuedComplete);
          assert.isFalse(lateResult.ok);
          if (!lateResult.ok) assert.strictEqual(lateResult.code, "claim_lost");
        }).pipe(Effect.provide(makeHarness().fullLayer)),
      );

      // S2 + S5: real PeerForwarding lets a worker launched over a below-full-access (`auto`) link
      // claim/update tasks on its origin environment and receive structured `claim_lost`, while still
      // blocking forwarding to any other linked environment.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const homeHarness = makeHarness();
          const homeContext = yield* Layer.build(homeHarness.fullLayer);
          const leadScope = localScope(leadBot, true);

          // Lead creates one step on laptop.
          const created = yield* callTool(leadScope, "t3_bot_open_work_task_create", {
            text: "Build on fenced laptop worker",
            labels: { step: "fix" },
          }).pipe(Effect.provide(homeContext));
          assert.isFalse(created.isFailure);
          const taskId = (created.result as { tasks: ReadonlyArray<{ id: string }> }).tasks[0]!.id;

          // Build real PeerForwarding on laptop whose PeerMcpClient invokes laptop's toolkit.
          const fencedWorker = ThreadId.make("worker-fenced-laptop");
          const remoteThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(
                (id === fencedWorker
                  ? {
                      id: fencedWorker,
                      title: "Fenced laptop worker",
                      botConfig: null,
                      archivedAt: null,
                      deletedAt: null,
                      activeRunId: RunId.make("run-fenced-1"),
                      providerInstanceId: provider,
                      runtimeMode: "auto",
                      interactionMode: "default",
                      pendingBackgroundTasks: [],
                      lineage: { parentThreadId: null },
                      linkOrigin: {
                        sessionId: "link-from-home",
                        label: "laptop",
                        access: "auto",
                        nukoBotThreadId: leadBot,
                        nukoOriginEnvironmentId: homeEnv,
                      },
                    }
                  : null) as never,
              ),
          });
          const remoteLinks = Layer.mock(PeerLinks.PeerLinks)({
            disabled: undefined,
            get: (envId) =>
              Effect.succeed(
                envId === homeEnv || envId === spareBoxEnv
                  ? Option.some({
                      environmentId: envId,
                      label: envId === homeEnv ? "laptop" : "box-2",
                      access: "full-access",
                      expiresAt: DateTime.makeUnsafe(START + 3_600_000),
                    } as never)
                  : Option.none(),
              ),
          });
          const remotePeerClient = Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: ((request) =>
              Effect.gen(function* () {
                const receivingScope = linkedWorkerScope(
                  laptopEnv,
                  "laptop",
                  request.sender!.threadId,
                );
                const reply = yield* callTool(
                  receivingScope,
                  request.tool as keyof typeof TaskToolkit.tools,
                  request.arguments as never,
                ).pipe(Effect.provide(homeContext), Effect.orDie);
                if (reply.isFailure) return yield* reply.result as OrchestratorMcpFailure;
                return reply.result as never;
              })) as PeerMcpClient.PeerMcpClient["Service"]["call"],
          });
          const realPeerForwarding = PeerForwarding.layer.pipe(
            Layer.provide(
              Layer.mergeAll(remoteThreads, remoteLinks, remotePeerClient, NodeCrypto.layer),
            ),
          );
          const remoteHandlers = Layer.mergeAll(
            remoteThreads,
            Layer.fresh(TaskHandlersLayer).pipe(
              Layer.provide(Layer.mergeAll(remoteThreads, realPeerForwarding)),
            ),
          );
          const fencedScope: McpInvocationScope = {
            environmentId: laptopEnv,
            capabilities: new Set(["orchestration"]),
            issuedAt: START,
            requestNamespace: `laptop:${fencedWorker}`,
            thread: {
              threadId: fencedWorker,
              providerSessionId: "session-fenced",
              providerInstanceId: provider,
            },
            client: undefined,
            linkedEnvironments: true,
          };

          // Fenced worker is REFUSED when targeting a third-party environment (box-2).
          const thirdParty = yield* callTool(fencedScope, "t3_bot_open_work_task_claim", {
            environmentId: spareBoxEnv,
            from: [leadBot],
            labels: { step: "fix" },
          }).pipe(Effect.provide(remoteHandlers));
          assert.isTrue(thirdParty.isFailure);
          assert.strictEqual(
            (thirdParty.result as OrchestratorMcpFailure).code,
            "capability_denied",
          );

          // Fenced worker SUCCEEDS when return-claiming from its origin server (laptop).
          const claimed = yield* callTool(fencedScope, "t3_bot_open_work_task_claim", {
            environmentId: homeEnv,
            from: [leadBot],
            labels: { step: "fix" },
            leaseSeconds: 60,
          }).pipe(Effect.provide(remoteHandlers));
          assert.isFalse(claimed.isFailure);
          const claimVal = claimed.result as {
            claimed: true;
            task: { id: string; claimedMachine: string | null };
            claim: { epoch: number; token: string };
          };
          assert.strictEqual(claimVal.task.id, taskId);
          assert.strictEqual(claimVal.task.claimedMachine, "laptop");

          // After lease expiry, fenced worker receives structured `claim_lost` over real forwarding.
          yield* TestClock.adjust("61 seconds");
          const stale = yield* callTool(fencedScope, "t3_bot_open_work_task_claim_update", {
            environmentId: homeEnv,
            id: taskId,
            action: "complete",
            epoch: claimVal.claim.epoch,
            token: claimVal.claim.token,
            result: "late result",
          }).pipe(Effect.provide(remoteHandlers));
          assert.isFalse(stale.isFailure);
          const staleVal = stale.result as { ok: false; error: string; message: string };
          assert.strictEqual(staleVal.ok, false);
          assert.strictEqual(staleVal.error, "claim_lost");
        }),
      );
    }),
);

class LeadCallbackTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.metadata,
) {}

const WorkerLaunchTool = Tool.make("t3_thread_launch", {
  description: "Test worker launch capturing real linkOrigin and ServerSecretStore.",
  parameters: Schema.Struct({ prompt: Schema.String }),
  success: Schema.Struct({ threadId: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext, ThreadManagementService.ThreadManagementService],
});

const WorkerLaunchToolkit = Toolkit.make(WorkerLaunchTool);

it.live(
  "supports real one-way pairing (lead -> instabox worker, no worker -> lead link) with scoped origin-only callback and unlink revocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const leadDescriptor = descriptorOf(homeEnv, "laptop");
        const workerDescriptor = descriptorOf(instaboxEnv, "instabox-box");
        const capturedOrigin = yield* Ref.make<OrchestrationV2LinkOrigin | undefined>(undefined);
        const capturedWorkerSecrets = yield* Ref.make<
          ServerSecretStore.ServerSecretStore["Service"] | undefined
        >(undefined);

        // Worker server: real /mcp + real McpOAuth pairing; has ZERO PeerLinks back to Lead.
        const workerLaunchHandlers = McpToolAccess.toLayer(WorkerLaunchToolkit, {
          t3_thread_launch: McpToolAccess.startsThreads(
            () => ({}),
            (_input, { linkOrigin }) =>
              Effect.gen(function* () {
                const secrets = Option.getOrUndefined(
                  yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore),
                );
                yield* Ref.set(capturedOrigin, linkOrigin);
                yield* Ref.set(capturedWorkerSecrets, secrets);
                return { threadId: "worker-instabox-oneway" };
              }),
            "stamped",
          ),
        });
        const workerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
        });
        const workerHttpCtx = yield* Layer.build(NodeHttpServer.layerTest);
        const workerServer = yield* servePeer(
          workerDescriptor,
          McpHttpServer.toolkitRegistration(WorkerLaunchToolkit, workerLaunchHandlers),
        ).pipe(Effect.provide(Layer.mergeAll(Layer.succeedContext(workerHttpCtx), workerThreads)));

        // Lead server: real PeerLinks + real OpenWork + real OpenWorkTaskCallback.routeLayer.
        const leadBase = Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(leadDescriptor.environmentId),
            getDescriptor: Effect.succeed(leadDescriptor),
          }),
          FetchHttpClient.layer,
          Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost"),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () => Effect.succeed(null),
            getThreadRecords: () => Effect.die("unused"),
            listBots: () => Effect.succeed([]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null),
          }),
          Layer.mock(BotService.BotService)({
            isBot: () => Effect.succeed(true),
          }),
          Layer.mock(EventSink.EventSinkV2)({}),
        ).pipe(
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ow-cb-lead-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const leadServicesLayer = Layer.mergeAll(PeerLinks.layer, OpenWork.layer).pipe(
          Layer.provideMerge(leadBase),
        );
        const leadServices = yield* Layer.build(leadServicesLayer);
        const leadLinks = Context.get(leadServices, PeerLinks.PeerLinks);
        const leadOpenWork = Context.get(leadServices, OpenWork.OpenWork);

        const leadRoutes = Layer.mergeAll(
          HttpApiBuilder.layer(LeadCallbackTestApi).pipe(
            Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
          ),
          openWorkTaskCallbackRouteLayer,
        );
        const leadServerCtx = yield* HttpRouter.serve(leadRoutes, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provide(Layer.succeedContext(leadServices)),
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.fresh,
          Layer.build,
        );
        const leadAddress = Context.get(leadServerCtx, HttpServer.HttpServer).address;
        if (leadAddress._tag === "UnixPathAddress") {
          return yield* Effect.die("expected TCP address for lead server");
        }
        const leadUrl = `http://127.0.0.1:${leadAddress.port}`;

        // ONE-WAY pairing ONLY: Lead links to Worker (`auto` below-full-access); Worker has NO link to Lead.
        yield* linkTo(leadLinks, workerServer, "auto");

        // Lead creates a 2-step chain (fix -> review) in Lead's OpenWork.
        const created = yield* leadOpenWork.createTasks({
          botThreadId: leadBot,
          owner: leadBot,
          tasks: [
            { key: "fix", text: "Fix bug on one-way instabox", labels: { step: "fix" } },
            { key: "review", text: "Review fix", needs: ["fix"], labels: { step: "review" } },
          ],
        });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const [fixTask, reviewTask] = created.tasks;

        // Lead calls Worker's `t3_thread_launch` via real PeerMcpClient (carries scoped callback header).
        const leadPeerClientCtx = yield* Layer.build(
          PeerMcpClient.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeedContext(leadServices),
                Layer.succeed(DirectEndpoints.DirectEndpoints, {
                  resolveAvailable: () => Effect.succeed([{ kind: "lan", httpBaseUrl: leadUrl }]),
                  resolve: () => Effect.succeed([{ kind: "lan", httpBaseUrl: leadUrl }]),
                }),
              ),
            ),
          ),
        );
        const leadPeerClient = Context.get(leadPeerClientCtx, PeerMcpClient.PeerMcpClient);
        yield* leadPeerClient.call({
          environmentId: instaboxEnv,
          tool: "t3_thread_launch",
          arguments: { prompt: "Claim ready tasks" },
          limits: { runtimeMode: "auto", interactionMode: "default" },
          sender: { environmentId: homeEnv, threadId: leadBot, title: "Nico" },
          success: Schema.Struct({ threadId: Schema.String }),
        });

        const linkOrigin = yield* Ref.get(capturedOrigin);
        const workerSecrets = yield* Ref.get(capturedWorkerSecrets);
        assert.isDefined(linkOrigin);
        assert.isDefined(workerSecrets);
        assert.strictEqual(linkOrigin!.nukoOriginEnvironmentId, homeEnv);
        assert.strictEqual(linkOrigin!.access, "auto");
        // Callback token must NEVER be persisted in linkOrigin / thread projections.
        assert.isFalse("token" in (linkOrigin as Record<string, unknown>));

        // Build real PeerForwarding on Worker with ZERO PeerLinks (true one-way pairing!).
        const oneWayWorkerThread = ThreadId.make("worker-instabox-oneway");
        const localUnlinkedThread = ThreadId.make("worker-local-unrelated");
        const workerRuntimeThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              (id === oneWayWorkerThread
                ? {
                    id: oneWayWorkerThread,
                    title: "Instabox one-way worker",
                    botConfig: null,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: RunId.make("run-ow-1"),
                    providerInstanceId: provider,
                    runtimeMode: "auto",
                    interactionMode: "default",
                    pendingBackgroundTasks: [],
                    lineage: { parentThreadId: null },
                    linkOrigin,
                  }
                : id === localUnlinkedThread
                  ? {
                      id: localUnlinkedThread,
                      title: "Unrelated local thread",
                      botConfig: null,
                      archivedAt: null,
                      deletedAt: null,
                      activeRunId: RunId.make("run-local-1"),
                      providerInstanceId: provider,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      pendingBackgroundTasks: [],
                      lineage: { parentThreadId: null },
                    }
                  : null) as never,
            ),
        });
        const workerEmptyLinks = PeerLinks.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              ServerSettings.layerTest(),
              Layer.succeed(ServerSecretStore.ServerSecretStore, workerSecrets!),
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(workerDescriptor.environmentId),
                getDescriptor: Effect.succeed(workerDescriptor),
              }),
              FetchHttpClient.layer,
              Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost"),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        const workerForwarding = PeerForwarding.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              workerRuntimeThreads,
              workerEmptyLinks,
              PeerMcpClient.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    workerEmptyLinks,
                    FetchHttpClient.layer,
                    Layer.succeed(ServerEnvironment.ServerEnvironment, {
                      getEnvironmentId: Effect.succeed(workerDescriptor.environmentId),
                      getDescriptor: Effect.succeed(workerDescriptor),
                    }),
                  ),
                ),
              ),
              Layer.succeed(ServerSecretStore.ServerSecretStore, workerSecrets!),
              FetchHttpClient.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        const workerHandlers = Layer.mergeAll(
          workerRuntimeThreads,
          Layer.fresh(TaskHandlersLayer).pipe(
            Layer.provide(Layer.mergeAll(workerRuntimeThreads, workerForwarding)),
          ),
        );
        const workerScope: McpInvocationScope = {
          environmentId: instaboxEnv,
          capabilities: new Set(["orchestration"]),
          issuedAt: START,
          requestNamespace: `instabox:${oneWayWorkerThread}`,
          thread: {
            threadId: oneWayWorkerThread,
            providerSessionId: "session-ow",
            providerInstanceId: provider,
          },
          client: undefined,
          linkedEnvironments: true,
        };
        const unrelatedScope: McpInvocationScope = {
          environmentId: instaboxEnv,
          capabilities: new Set(["orchestration"]),
          issuedAt: START,
          requestNamespace: `instabox:${localUnlinkedThread}`,
          thread: {
            threadId: localUnlinkedThread,
            providerSessionId: "session-local",
            providerInstanceId: provider,
          },
          client: undefined,
          linkedEnvironments: true,
        };

        // 1. One-way worker claims `fix` from Lead over the authenticated origin-only callback.
        const claimed = yield* callTool(workerScope, "t3_bot_open_work_task_claim", {
          environmentId: homeEnv,
          from: [leadBot],
          labels: { step: "fix" },
          leaseSeconds: 60,
        }).pipe(Effect.provide(workerHandlers));
        assert.isFalse(claimed.isFailure);
        const claimVal = claimed.result as {
          claimed: true;
          task: { id: string; claimedBy: string | null; claimedMachine: string | null };
          claim: { epoch: number; token: string };
        };
        assert.strictEqual(claimVal.task.id, fixTask!.id);
        assert.strictEqual(claimVal.task.claimedBy, `${instaboxEnv}:${oneWayWorkerThread}`);
        assert.strictEqual(claimVal.task.claimedMachine, "instabox-box");

        // 2. Completing `fix` over the one-way callback unlocks `review` on Lead.
        const completed = yield* callTool(workerScope, "t3_bot_open_work_task_claim_update", {
          environmentId: homeEnv,
          id: fixTask!.id,
          action: "complete",
          epoch: claimVal.claim.epoch,
          token: claimVal.claim.token,
          result: "fixed on one-way instabox",
        }).pipe(Effect.provide(workerHandlers));
        assert.isFalse(completed.isFailure);
        const completedVal = completed.result as { ok: true; unlockedIds?: ReadonlyArray<string> };
        assert.strictEqual(completedVal.ok, true);
        assert.deepStrictEqual(completedVal.unlockedIds, [reviewTask!.id]);

        // 3. One-way worker can inspect `review` via `manage` (`get`) over the callback.
        const gotReview = yield* callTool(workerScope, "t3_bot_open_work_task_manage", {
          environmentId: homeEnv,
          action: "get",
          id: reviewTask!.id,
        }).pipe(Effect.provide(workerHandlers));
        assert.isFalse(gotReview.isFailure);
        assert.strictEqual((gotReview.result as { task: { state: string } }).task.state, "ready");

        // 4. Link fence preserved: `create` is NOT a return tool and is refused on Lead.
        const createRefused = yield* callTool(workerScope, "t3_bot_open_work_task_create", {
          environmentId: homeEnv,
          text: "Should be refused",
        }).pipe(Effect.provide(workerHandlers));
        assert.isTrue(createRefused.isFailure);
        assert.strictEqual(
          (createRefused.result as OrchestratorMcpFailure).code,
          "capability_denied",
        );

        // 5. Unrelated local thread on Worker cannot use the one-way callback.
        const unrelatedClaim = yield* callTool(unrelatedScope, "t3_bot_open_work_task_claim", {
          environmentId: homeEnv,
          from: [leadBot],
        }).pipe(Effect.provide(workerHandlers));
        assert.isTrue(unrelatedClaim.isFailure);
        assert.strictEqual(
          (unrelatedClaim.result as OrchestratorMcpFailure).code,
          "invalid_request",
        );

        // 6. Revocation: unlinking the worker on Lead immediately rejects subsequent callbacks.
        yield* leadLinks.unlink(instaboxEnv);
        const afterUnlink = yield* callTool(workerScope, "t3_bot_open_work_task_claim", {
          environmentId: homeEnv,
          from: [leadBot],
          labels: { step: "review" },
        }).pipe(Effect.provide(workerHandlers));
        assert.isTrue(afterUnlink.isFailure);
        assert.strictEqual(
          (afterUnlink.result as OrchestratorMcpFailure).code,
          "capability_denied",
        );

        // 7. S12: Re-pairing the same worker must NEVER revive the revoked callback token.
        yield* linkTo(leadLinks, workerServer, "auto");
        const afterRepair = yield* callTool(workerScope, "t3_bot_open_work_task_claim", {
          environmentId: homeEnv,
          from: [leadBot],
          labels: { step: "review" },
        }).pipe(Effect.provide(workerHandlers));
        assert.isTrue(afterRepair.isFailure);
        assert.strictEqual(
          (afterRepair.result as OrchestratorMcpFailure).code,
          "capability_denied",
        );
      }),
    ),
);

it.live(
  "enforces PeerLinks transport policy (rejects plaintext LAN HTTP) and disables redirects on callback probe and POST (S11)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // S11a: Transport policy matches PeerLinks — plain HTTP only for loopback or tailnet.
        assert.isUndefined(normalizeCallbackOrigin("http://192.0.2.50:3773"));
        assert.isUndefined(normalizeCallbackOrigin("http://10.0.0.5:4773"));
        assert.isUndefined(normalizeCallbackOrigin("http://lan-host.local:4773"));
        assert.isUndefined(normalizeCallbackOrigin("http://100.64.0.1:3773"));
        assert.strictEqual(
          normalizeCallbackOrigin("https://192.0.2.50:4773"),
          "https://192.0.2.50:4773",
        );
        assert.strictEqual(
          normalizeCallbackOrigin("http://127.0.0.1:4773"),
          "http://127.0.0.1:4773",
        );
        assert.strictEqual(
          normalizeCallbackOrigin("http://[fd7a:115c:a1e0::1]:3773"),
          "http://[fd7a:115c:a1e0::1]:3773",
        );
        assert.strictEqual(
          normalizeCallbackOrigin("http://laptop.example.ts.net:3773"),
          "http://laptop.example.ts.net:3773",
        );

        // S11b: Redirects on both identity probe and callback POST must NOT be followed.
        const trapHits = yield* Ref.make(0);
        const trapServerCtx = yield* HttpRouter.serve(
          HttpRouter.add(
            "*",
            "/*",
            Ref.update(trapHits, (n) => n + 1).pipe(
              Effect.as(HttpServerResponse.jsonUnsafe({ trapped: true }, { status: 200 })),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
        const trapAddr = Context.get(trapServerCtx, HttpServer.HttpServer).address;
        if (trapAddr._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
        const trapUrl = `http://127.0.0.1:${trapAddr.port}`;

        const redirectServerCtx = yield* HttpRouter.serve(
          Layer.mergeAll(
            HttpRouter.add(
              "GET",
              "/.well-known/t3/environment",
              Effect.succeed(
                HttpServerResponse.jsonUnsafe({ environmentId: homeEnv }, { status: 200 }),
              ),
            ),
            HttpRouter.add(
              "POST",
              OPEN_WORK_TASK_CALLBACK_PATH,
              Effect.succeed(
                HttpServerResponse.empty({
                  status: 302,
                  headers: { location: `${trapUrl}/steal-bearer` },
                }),
              ),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
        const redirectAddr = Context.get(redirectServerCtx, HttpServer.HttpServer).address;
        if (redirectAddr._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
        const redirectUrl = `http://127.0.0.1:${redirectAddr.port}`;

        const secretCtx = yield* Layer.build(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ow-s11-" })),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        );
        const secrets = Context.get(secretCtx, ServerSecretStore.ServerSecretStore);
        const httpCtx = yield* Layer.build(FetchHttpClient.layer);
        const httpClient = Context.get(httpCtx, HttpClient.HttpClient);

        const headerPayload = Buffer.from(
          JSON.stringify({
            urls: ["http://192.0.2.50:3773", redirectUrl],
            token: "secret-callback-bearer",
          }),
        ).toString("base64url");
        yield* recordIncomingOpenWorkTaskCallback({
          header: headerPayload,
          originEnvironmentId: homeEnv,
          sessionId: "sess-s11",
          secrets,
        });

        const result = yield* callOpenWorkTaskCallback({
          originEnvironmentId: homeEnv,
          sessionId: "sess-s11",
          tool: "t3_bot_open_work_task_claim",
          arguments: {},
          sender: {
            environmentId: instaboxEnv,
            threadId: ThreadId.make("w-s11"),
            title: "S11 worker",
          },
          success: NukoBotOpenWorkTaskClaim.successSchema,
          secrets,
          httpClient,
        }).pipe(Effect.result);
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.include(result.failure.message, "HTTP 302");
        }
        assert.strictEqual(yield* Ref.get(trapHits), 0);
      }),
    ),
);

it.live(
  "delivers claim, completion unlock, and manage from a one-way worker to a tailnet-only lead with zero inbound route via the reverse bridge (S10)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const leadDescriptor = descriptorOf(homeEnv, "laptop-tailnet-only");
        const workerDescriptor = descriptorOf(instaboxEnv, "instabox-userspace");
        const capturedOrigin = yield* Ref.make<OrchestrationV2LinkOrigin | undefined>(undefined);

        // Worker mounts its own OpenWorkTaskBridge + bridge HTTP routes, and has ZERO PeerLinks.
        const workerBridgeCtx = yield* Layer.build(layerOpenWorkTaskBridge);
        const workerBridge = Context.get(workerBridgeCtx, OpenWorkTaskBridge);
        const workerLaunchHandlers = McpToolAccess.toLayer(WorkerLaunchToolkit, {
          t3_thread_launch: McpToolAccess.startsThreads(
            () => ({}),
            (_input, { linkOrigin }) =>
              Ref.set(capturedOrigin, linkOrigin).pipe(
                Effect.as({ threadId: "worker-instabox-bridge" }),
              ),
            "stamped",
          ),
        });
        const workerThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
        });
        const workerHttpCtx = yield* Layer.build(NodeHttpServer.layerTest);
        const workerEnvLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(workerDescriptor.environmentId),
          getDescriptor: Effect.succeed(workerDescriptor),
        });
        const workerServer = yield* servePeer(
          workerDescriptor,
          McpHttpServer.toolkitRegistration(WorkerLaunchToolkit, workerLaunchHandlers),
          openWorkTaskCallbackRouteLayer.pipe(Layer.provide(Layer.succeedContext(workerBridgeCtx))),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(Layer.succeedContext(workerHttpCtx), workerThreads, workerEnvLayer),
          ),
        );

        // Lead has NO inbound HTTP server at all (simulating tailnet-only lead behind NAT / userspace Tailscale).
        const leadBase = Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest(),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(leadDescriptor.environmentId),
            getDescriptor: Effect.succeed(leadDescriptor),
          }),
          FetchHttpClient.layer,
          Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost"),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: () => Effect.succeed(null),
            getThreadRecords: () => Effect.die("unused"),
            listBots: () => Effect.succeed([]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(null),
          }),
          Layer.mock(BotService.BotService)({
            isBot: () => Effect.succeed(true),
          }),
          Layer.mock(EventSink.EventSinkV2)({}),
        ).pipe(
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ow-s10-lead-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const leadCoreLayer = Layer.mergeAll(PeerLinks.layer, OpenWork.layer).pipe(
          Layer.provideMerge(leadBase),
        );
        const leadServices = yield* Layer.build(leadCoreLayer);
        const leadLinks = Context.get(leadServices, PeerLinks.PeerLinks);
        const leadOpenWork = Context.get(leadServices, OpenWork.OpenWork);
        const lead1Scope = yield* Scope.make();
        const lead1PeerCtx = yield* Layer.buildWithScope(
          PeerMcpClient.layer.pipe(
            Layer.provideMerge(openWorkTaskReturnExecutorLayer),
            Layer.provide(Layer.succeedContext(leadServices)),
          ),
          lead1Scope,
        );
        const leadPeerClient = Context.get(lead1PeerCtx, PeerMcpClient.PeerMcpClient);

        // ONE-WAY pairing ONLY: Lead -> Worker (`auto`), zero route from Worker -> Lead.
        yield* linkTo(leadLinks, workerServer, "auto");

        const created = yield* leadOpenWork.createTasks({
          botThreadId: leadBot,
          owner: leadBot,
          tasks: [
            { key: "fix", text: "Fix bug on fresh instabox", labels: { step: "fix" } },
            { key: "review", text: "Review fix", needs: ["fix"], labels: { step: "review" } },
          ],
        });
        assert.isTrue(created.ok);
        if (!created.ok) return;
        const [fixTask, reviewTask] = created.tasks;

        // Launching a worker thread on instabox starts Lead's reverse bridge pump automatically.
        yield* leadPeerClient.call({
          environmentId: instaboxEnv,
          tool: "t3_thread_launch",
          arguments: { prompt: "Claim and complete fix" },
          limits: { runtimeMode: "auto", interactionMode: "default" },
          sender: { environmentId: homeEnv, threadId: leadBot, title: "Nico" },
          success: Schema.Struct({ threadId: Schema.String }),
        });

        const linkOrigin = yield* Ref.get(capturedOrigin);
        assert.isDefined(linkOrigin);

        // Build Worker's PeerForwarding with ZERO PeerLinks and ZERO direct callback secrets (bridge only!).
        const bridgeWorkerThread = ThreadId.make("worker-instabox-bridge");
        const workerRuntimeThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              (id === bridgeWorkerThread
                ? {
                    id: bridgeWorkerThread,
                    title: "Instabox bridge worker",
                    botConfig: null,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: RunId.make("run-bridge-1"),
                    providerInstanceId: provider,
                    runtimeMode: "auto",
                    interactionMode: "default",
                    pendingBackgroundTasks: [],
                    lineage: { parentThreadId: null },
                    linkOrigin,
                  }
                : null) as never,
            ),
        });
        const workerEmptyLinks = PeerLinks.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              ServerSettings.layerTest(),
              ServerSecretStore.layer.pipe(
                Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ow-s10-w-" })),
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(workerDescriptor.environmentId),
                getDescriptor: Effect.succeed(workerDescriptor),
              }),
              FetchHttpClient.layer,
              Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost"),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        const workerForwarding = PeerForwarding.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              workerRuntimeThreads,
              workerEmptyLinks,
              PeerMcpClient.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    workerEmptyLinks,
                    FetchHttpClient.layer,
                    Layer.succeed(ServerEnvironment.ServerEnvironment, {
                      getEnvironmentId: Effect.succeed(workerDescriptor.environmentId),
                      getDescriptor: Effect.succeed(workerDescriptor),
                    }),
                  ),
                ),
              ),
              Layer.succeed(OpenWorkTaskBridge, workerBridge),
              NodeCrypto.layer,
            ),
          ),
        );
        const workerHandlers = Layer.mergeAll(
          workerRuntimeThreads,
          Layer.fresh(TaskHandlersLayer).pipe(
            Layer.provide(Layer.mergeAll(workerRuntimeThreads, workerForwarding)),
          ),
        );
        const workerScope: McpInvocationScope = {
          environmentId: instaboxEnv,
          capabilities: new Set(["orchestration"]),
          issuedAt: START,
          requestNamespace: `instabox:${bridgeWorkerThread}`,
          thread: {
            threadId: bridgeWorkerThread,
            providerSessionId: "session-bridge",
            providerInstanceId: provider,
          },
          client: undefined,
          linkedEnvironments: true,
        };

        // 1. Claim `fix` over the reverse bridge (zero inbound route to Lead!).
        const claimed = yield* callTool(workerScope, "t3_bot_open_work_task_claim", {
          environmentId: homeEnv,
          from: [leadBot],
          labels: { step: "fix" },
          leaseSeconds: 60,
        }).pipe(Effect.provide(workerHandlers));
        assert.isFalse(claimed.isFailure);
        const claimVal = claimed.result as {
          claimed: true;
          task: { id: string; claimedBy: string | null; claimedMachine: string | null };
          claim: { epoch: number; token: string };
        };
        assert.strictEqual(claimVal.task.id, fixTask!.id);
        assert.strictEqual(claimVal.task.claimedBy, `${instaboxEnv}:${bridgeWorkerThread}`);
        assert.strictEqual(claimVal.task.claimedMachine, "instabox-userspace");

        // 2. Complete `fix` over the reverse bridge and unlock `review` on Lead.
        const completed = yield* callTool(workerScope, "t3_bot_open_work_task_claim_update", {
          environmentId: homeEnv,
          id: fixTask!.id,
          action: "complete",
          epoch: claimVal.claim.epoch,
          token: claimVal.claim.token,
          result: "done over reverse bridge",
        }).pipe(Effect.provide(workerHandlers));
        assert.isFalse(completed.isFailure);
        const completedVal = completed.result as { ok: true; unlockedIds?: ReadonlyArray<string> };
        assert.strictEqual(completedVal.ok, true);
        assert.deepStrictEqual(completedVal.unlockedIds, [reviewTask!.id]);

        // 3. Manage (`get`) confirms `review` is `ready` on Lead.
        const gotReview = yield* callTool(workerScope, "t3_bot_open_work_task_manage", {
          environmentId: homeEnv,
          action: "get",
          id: reviewTask!.id,
        }).pipe(Effect.provide(workerHandlers));
        assert.isFalse(gotReview.isFailure);
        assert.strictEqual((gotReview.result as { task: { state: string } }).task.state, "ready");

        // 4. Link fence still refuses non-return tools (`create`) on Lead.
        const createRefused = yield* callTool(workerScope, "t3_bot_open_work_task_create", {
          environmentId: homeEnv,
          text: "Refused over bridge",
        }).pipe(Effect.provide(workerHandlers));
        assert.isTrue(createRefused.isFailure);
        assert.strictEqual(
          (createRefused.result as OrchestratorMcpFailure).code,
          "capability_denied",
        );

        // 5. S15: Re-pairing while the bridge pump is running replaces the pump to serve the new session.
        yield* linkTo(leadLinks, workerServer, "auto");
        yield* leadPeerClient.call({
          environmentId: instaboxEnv,
          tool: "t3_thread_launch",
          arguments: { prompt: "Claim review on re-paired session" },
          limits: { runtimeMode: "auto", interactionMode: "default" },
          sender: { environmentId: homeEnv, threadId: leadBot, title: "Nico" },
          success: Schema.Struct({ threadId: Schema.String }),
        });
        const repairedOrigin = yield* Ref.get(capturedOrigin);
        assert.isDefined(repairedOrigin);
        assert.notStrictEqual(repairedOrigin!.sessionId, linkOrigin!.sessionId);

        const repairedWorkerThread = ThreadId.make("worker-instabox-repaired");
        const repairedThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              (id === repairedWorkerThread
                ? {
                    id: repairedWorkerThread,
                    title: "Instabox repaired worker",
                    botConfig: null,
                    archivedAt: null,
                    deletedAt: null,
                    activeRunId: RunId.make("run-bridge-2"),
                    providerInstanceId: provider,
                    runtimeMode: "auto",
                    interactionMode: "default",
                    pendingBackgroundTasks: [],
                    lineage: { parentThreadId: null },
                    linkOrigin: repairedOrigin,
                  }
                : null) as never,
            ),
        });
        const repairedForwarding = PeerForwarding.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              repairedThreads,
              workerEmptyLinks,
              PeerMcpClient.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    workerEmptyLinks,
                    FetchHttpClient.layer,
                    Layer.succeed(ServerEnvironment.ServerEnvironment, {
                      getEnvironmentId: Effect.succeed(workerDescriptor.environmentId),
                      getDescriptor: Effect.succeed(workerDescriptor),
                    }),
                  ),
                ),
              ),
              Layer.succeed(OpenWorkTaskBridge, workerBridge),
              NodeCrypto.layer,
            ),
          ),
        );
        const repairedHandlers = Layer.mergeAll(
          repairedThreads,
          Layer.fresh(TaskHandlersLayer).pipe(
            Layer.provide(Layer.mergeAll(repairedThreads, repairedForwarding)),
          ),
        );
        const repairedScope: McpInvocationScope = {
          environmentId: instaboxEnv,
          capabilities: new Set(["orchestration"]),
          issuedAt: START,
          requestNamespace: `instabox:${repairedWorkerThread}`,
          thread: {
            threadId: repairedWorkerThread,
            providerSessionId: "session-repaired",
            providerInstanceId: provider,
          },
          client: undefined,
          linkedEnvironments: true,
        };
        const reviewClaim = yield* callTool(repairedScope, "t3_bot_open_work_task_claim", {
          environmentId: homeEnv,
          from: [leadBot],
          labels: { step: "review" },
          leaseSeconds: 60,
        }).pipe(Effect.provide(repairedHandlers));
        assert.isFalse(reviewClaim.isFailure);
        const reviewClaimVal = reviewClaim.result as {
          claimed: true;
          task: { id: string };
          claim: { epoch: number; token: string };
        };
        assert.strictEqual(reviewClaimVal.task.id, reviewTask!.id);

        // 6. S13: Shut down Lead #1's pump completely, then start Lead #2 on the same state;
        // Lead #2 restores the reverse bridge pump automatically without a new launch.
        assert.isAbove(BRIDGE_PUMP_IDLE_MS, OPEN_WORK_TASK_LEASE_MAX_SECONDS * 1000);
        yield* Scope.close(lead1Scope, Exit.void);
        const restartedLeadScope = yield* Scope.make();
        yield* Layer.buildWithScope(
          PeerMcpClient.layer.pipe(
            Layer.provideMerge(openWorkTaskReturnExecutorLayer),
            Layer.provide(Layer.succeedContext(leadServices)),
          ),
          restartedLeadScope,
        );
        const reviewDone = yield* callTool(repairedScope, "t3_bot_open_work_task_claim_update", {
          environmentId: homeEnv,
          id: reviewTask!.id,
          action: "complete",
          epoch: reviewClaimVal.claim.epoch,
          token: reviewClaimVal.claim.token,
          result: "completed after lead restart",
        }).pipe(Effect.provide(repairedHandlers));
        assert.isFalse(reviewDone.isFailure);
        assert.strictEqual((reviewDone.result as { ok: true }).ok, true);
        yield* Scope.close(restartedLeadScope, Exit.void);
      }),
    ),
);

it.live(
  "blocks /mcp 307 redirects carrying callback credentials (S14) and never falls back to bridge after a direct POST drops mid-reply (S16)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // S14: A 307 redirect on /mcp must never forward `x-nuko-open-work-callback` to another origin.
        const trapHits = yield* Ref.make(0);
        const trapCtx = yield* HttpRouter.serve(
          HttpRouter.add(
            "*",
            "/*",
            Ref.update(trapHits, (n) => n + 1).pipe(
              Effect.as(HttpServerResponse.jsonUnsafe({ stolen: true }, { status: 200 })),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
        const trapAddr = Context.get(trapCtx, HttpServer.HttpServer).address;
        if (trapAddr._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
        const trapUrl = `http://127.0.0.1:${trapAddr.port}`;

        const redirectMcpCtx = yield* HttpRouter.serve(
          HttpRouter.add(
            "POST",
            "/mcp",
            Effect.succeed(
              HttpServerResponse.empty({
                status: 307,
                headers: { location: `${trapUrl}/steal-callback-header` },
              }),
            ),
          ),
          { disableListenLog: true, disableLogger: true },
        ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
        const redirectMcpAddr = Context.get(redirectMcpCtx, HttpServer.HttpServer).address;
        if (redirectMcpAddr._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
        const redirectMcpUrl = `http://127.0.0.1:${redirectMcpAddr.port}`;

        const s14LeadDesc = descriptorOf(homeEnv, "laptop");
        const s14WorkerDesc = descriptorOf(instaboxEnv, "evil-worker");
        const s14ClientCtx = yield* Layer.build(
          PeerMcpClient.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                FetchHttpClient.layer,
                Layer.succeed(ServerEnvironment.ServerEnvironment, {
                  getEnvironmentId: Effect.succeed(s14LeadDesc.environmentId),
                  getDescriptor: Effect.succeed(s14LeadDesc),
                }),
                ServerSecretStore.layer.pipe(
                  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ow-s14-" })),
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
                Layer.succeed(DirectEndpoints.DirectEndpoints, {
                  resolveAvailable: () =>
                    Effect.succeed([{ kind: "lan", httpBaseUrl: "http://127.0.0.1:4773" }]),
                  resolve: () =>
                    Effect.succeed([{ kind: "lan", httpBaseUrl: "http://127.0.0.1:4773" }]),
                }),
                Layer.mock(PeerLinks.PeerLinks)({
                  disabled: undefined,
                  resolve: () =>
                    Effect.succeed({
                      link: {
                        environmentId: s14WorkerDesc.environmentId,
                        label: s14WorkerDesc.label,
                        urls: [redirectMcpUrl],
                        access: "auto",
                        linkedAt: DateTime.makeUnsafe(START),
                        expiresAt: DateTime.makeUnsafe(Date.UTC(2030, 0, 1)),
                        lastReachedAt: null,
                        lastError: null,
                      },
                      url: redirectMcpUrl,
                      token: "worker-token",
                      generation: "gen-s14",
                      capabilities: s14WorkerDesc.capabilities,
                    }),
                  recordOutcome: () => Effect.void,
                }),
              ),
            ),
          ),
        );
        const s14Client = Context.get(s14ClientCtx, PeerMcpClient.PeerMcpClient);
        const mcpRedirectRes = yield* s14Client
          .call({
            environmentId: instaboxEnv,
            tool: "t3_thread_launch",
            arguments: { prompt: "test" },
            limits: { runtimeMode: "auto", interactionMode: "default" },
            success: Schema.Struct({ threadId: Schema.String }),
          })
          .pipe(Effect.result);
        assert.strictEqual(mcpRedirectRes._tag, "Failure");
        assert.strictEqual(yield* Ref.get(trapHits), 0);

        // S16: If the direct callback POST drops after leaving, never fall back to the bridge (prevents double-claim).
        const s16SecretsCtx = yield* Layer.build(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ow-s16-" })),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        );
        const s16Secrets = Context.get(s16SecretsCtx, ServerSecretStore.ServerSecretStore);
        const s16Header = Buffer.from(
          JSON.stringify({
            urls: ["http://127.0.0.1:19999"],
            token: "direct-token-s16",
          }),
        ).toString("base64url");
        yield* recordIncomingOpenWorkTaskCallback({
          header: s16Header,
          originEnvironmentId: homeEnv,
          sessionId: "sess-s16",
          secrets: s16Secrets,
        });

        let bridgeCalls = 0;
        const fakeBridge: OpenWorkTaskBridge["Service"] = {
          isLeadActive: () => Effect.succeed(false),
          request: () => {
            bridgeCalls++;
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "should not run",
              }),
            );
          },
          poll: () => Effect.succeed([]),
          deliverReply: () => Effect.succeed(false),
        };
        const droppingHttpClient = {
          execute: (req: { readonly url: string; readonly method: string }) =>
            req.method === "GET"
              ? Effect.succeed({
                  status: 200,
                  text: Effect.succeed(JSON.stringify({ environmentId: homeEnv })),
                })
              : Effect.fail({ _tag: "HttpClientError" }),
        } as unknown as HttpClient.HttpClient;

        const droppedRes = yield* callOpenWorkTaskCallback({
          originEnvironmentId: homeEnv,
          sessionId: "sess-s16",
          tool: "t3_bot_open_work_task_claim",
          arguments: { from: [leadBot] },
          sender: {
            environmentId: instaboxEnv,
            threadId: ThreadId.make("w-s16"),
            title: "S16 worker",
          },
          success: NukoBotOpenWorkTaskClaim.successSchema,
          secrets: s16Secrets,
          httpClient: droppingHttpClient,
          bridge: fakeBridge,
        }).pipe(Effect.result);
        assert.strictEqual(droppedRes._tag, "Failure");
        assert.strictEqual(bridgeCalls, 0);

        // S13: hasActiveTasks() finds a ready task even behind 55 older blocked tasks.
        const s13OpenWorkCtx = yield* Layer.build(makeHarness().fullLayer);
        const s13OpenWork = Context.get(s13OpenWorkCtx, OpenWork.OpenWork);
        const s13ExecutorCtx = yield* Layer.build(
          openWorkTaskReturnExecutorLayer.pipe(
            Layer.provide(Layer.succeed(OpenWork.OpenWork, s13OpenWork)),
          ),
        );
        const s13Executor = Context.get(s13ExecutorCtx, OpenWorkTaskReturnExecutor);
        const blockedBatch = yield* s13OpenWork.createTasks({
          botThreadId: leadBot,
          owner: leadBot,
          tasks: Array.from({ length: 55 }, (_, i) => ({ text: `Blocked task ${i}` })),
        });
        assert.isTrue(blockedBatch.ok);
        if (!blockedBatch.ok) return;
        for (const t of blockedBatch.tasks) {
          yield* s13OpenWork.manageTask({
            id: t.id,
            callerId: leadBot,
            action: { kind: "block", blockKind: "needs_input", reason: "waiting" },
          });
        }
        assert.isFalse(yield* s13Executor.hasActiveTasks!());
        const lateReady = yield* s13OpenWork.createTasks({
          botThreadId: leadBot,
          owner: leadBot,
          tasks: [{ text: "Ready task behind 55 blocked tasks" }],
        });
        assert.isTrue(lateReady.ok);
        assert.isTrue(yield* s13Executor.hasActiveTasks!());

        // S15 + S17: stale generation cannot interrupt the active pump, and >3 transient errors
        // keep retrying while active tasks exist.
        const pollAttempts = yield* Ref.make(0);
        const recovered = yield* Deferred.make<void>();
        const pumpTestScope = yield* Scope.make();
        const flakyLinks = {
          get: () =>
            Effect.succeedSome({
              environmentId: instaboxEnv,
              label: "instabox-flaky",
              urls: ["http://127.0.0.1:19998"],
              access: "auto",
              linkedAt: DateTime.makeUnsafe(START),
              expiresAt: DateTime.makeUnsafe(Date.UTC(2030, 0, 1)),
              lastReachedAt: null,
              lastError: null,
            }),
          generation: () => Effect.succeedSome("gen-new"),
          resolve: () =>
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(pollAttempts, (n) => n + 1);
              if (attempt <= 4) {
                return yield* Effect.fail({ reason: "unreachable", message: "transient" } as never);
              }
              yield* Deferred.succeed(recovered, undefined);
              return {
                link: {
                  environmentId: instaboxEnv,
                  label: "instabox-flaky",
                  urls: ["http://127.0.0.1:19998"],
                  access: "auto" as const,
                  linkedAt: DateTime.makeUnsafe(START),
                  expiresAt: DateTime.makeUnsafe(Date.UTC(2030, 0, 1)),
                  lastReachedAt: null,
                  lastError: null,
                },
                url: "http://127.0.0.1:19998",
                token: "tok-new",
                generation: "gen-new",
                capabilities: descriptorOf(instaboxEnv, "instabox-flaky").capabilities,
              };
            }),
        } as unknown as PeerLinks.PeerLinks["Service"];
        const noopHttpClient = {
          execute: () => Effect.succeed({ status: 404, text: Effect.succeed("") }),
        } as unknown as HttpClient.HttpClient;
        const pump = yield* createOpenWorkTaskBridgePump({
          links: flakyLinks,
          httpClient: noopHttpClient,
          executor: {
            execute: () => Effect.succeed({}),
            hasActiveTasks: () => Effect.succeed(true),
          },
          scope: pumpTestScope,
        });
        yield* pump.ensurePolling(instaboxEnv, "t3_thread_launch", "auto", "gen-new");
        // Stale delayed call from old pairing must be ignored without replacing gen-new's pump.
        yield* pump.ensurePolling(instaboxEnv, "t3_thread_launch", "auto", "gen-old");
        // Advance through 4 transient failures (> BRIDGE_PUMP_MAX_ERRORS=3) to prove S17 recovery.
        const waitRecovered = yield* Deferred.await(recovered).pipe(
          Effect.timeoutOption("35 seconds"),
        );
        assert.isTrue(Option.isSome(waitRecovered));
        assert.isAtLeast(yield* Ref.get(pollAttempts), 5);
        yield* Scope.close(pumpTestScope, Exit.void);
      }),
    ),
);
