import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as CodexAdapter from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { ensureRoutine, runRoutineNow } from "./catchUpRoutine.ts";
import { catchUpRoutinePrompt } from "./catchUpRoutinePrompt.ts";
import {
  checkFailures,
  deliverMaintenanceFailures,
  nukoMaintenanceHandlers,
  recordCatchUpRoutineFailure,
  registerNukoMaintenance,
} from "./maintenanceStatus.ts";
import * as RoutineService from "./routines/RoutineService.ts";

it.live("returns both maintenance results only to a bot caller or its heartbeat run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-maintenance-" });
    const report = {
      id: "67c019ba-59cb-4d62-9f61-d077cabcbac5",
      night: "2026-11-28",
      at: "2026-11-28T09:00:00.000Z",
      status: "failed",
      step: "Run changed-file checks",
      reason: "A check failed.",
      logPath: path.join(home, "catch-up", "nightly.log"),
      commit: "a".repeat(40),
      upstream: { bots: "b".repeat(40), main: "c".repeat(40) },
    };
    for (const kind of ["catch-up", "update"]) {
      yield* fs.makeDirectory(path.join(home, kind));
      yield* fs.writeFileString(
        path.join(home, kind, "last.json"),
        JSON.stringify(kind === "catch-up" ? report : { ...report, status: "skipped", step: null }),
      );
    }

    const layer = registerNukoMaintenance(McpHttpServer.toolkitRegistration).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provide(
        Layer.mock(BotService.BotService)({
          isBot: (threadId) => Effect.succeed(threadId === "maintenance-bot"),
        }),
      ),
      Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
      Layer.provide(ServerConfig.layerTest(home, home)),
    );
    const clientInfo = { name: "nuko-maintenance-test", version: "1" };
    const protocolVersion = "2025-06-18";
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      clientCapabilities: {},
      clientInfo,
      protocolVersion,
      initializePayload: { capabilities: {}, clientInfo, protocolVersion },
      getClient: Effect.die("In-process status needs no client connection."),
    });
    const scope: McpInvocationContext.McpThreadInvocationScope = {
      environmentId: EnvironmentId.make("maintenance-test"),
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
      requestNamespace: "maintenance-test",
      client: undefined,
      thread: {
        threadId: ThreadId.make("maintenance-bot"),
        providerSessionId: "maintenance-provider-session",
        providerInstanceId: ProviderInstanceId.make("test-provider"),
        bot: true,
      },
    };
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = server
        .callTool({ name: "t3_bot_nuko_status", arguments: {} })
        .pipe(Effect.provideService(McpSchema.McpServerClient, client));
      const as = (bot: boolean, subagent = false) =>
        call.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread, bot, subagent },
          }),
        );
      expect((yield* as(true)).structuredContent).toMatchObject({
        catchUp: { ...report, upstream: { main: report.upstream.main } },
        update: { status: "skipped" },
      });
      const run = (heartbeatOf?: ThreadId) =>
        call.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: {
              ...scope.thread,
              threadId: ThreadId.make("maintenance-run"),
              bot: false,
              ...(heartbeatOf === undefined ? {} : { heartbeatOf }),
            },
          }),
        );
      expect((yield* run(scope.thread.threadId)).structuredContent).toMatchObject({
        update: { status: "skipped" },
      });
      for (const attempt of [as(false), as(true, true), run()]) {
        const denied = yield* Effect.result(attempt);
        expect(denied._tag === "Failure" || denied.success.isError).toBe(true);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const chief = { id: ThreadId.make("chief"), projectId: ProjectId.make("project") };
const night = "2026-11-28";
const localTime = (hour: number) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day: 2, hour },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );

const writeFailure = Effect.fn("test.writeMaintenanceFailure")(function* (
  queue: string,
  index: number,
  overrides: {
    readonly night?: string;
    readonly cycle?: string;
    readonly kind?: "update" | "catch-up";
    readonly status?: "ok";
    readonly reason?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = `67c019ba-59cb-4d62-9f61-d077cabcbac${index}`;
  const file = `${id}.json`;
  yield* fs.writeFileString(
    path.join(queue, file),
    JSON.stringify({
      id,
      night,
      at: `${overrides.night ?? night}T0${index}:00:00.000Z`,
      kind: "catch-up",
      status: "failed",
      step: "Run changed-file checks",
      reason: null,
      logPath: path.join(queue, "nightly.log"),
      commit: null,
      upstream: { main: "c".repeat(40) },
      ...overrides,
    }),
  );
  return file;
});

const emptyProjection = Layer.mock(ProjectionStore.ProjectionStoreV2)({
  getMessagesById: () => Effect.succeed(new Map()),
});

it.effect("delivers failed jobs per cycle/kind and still honors legacy markers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const queue = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-wakes-" });
    const sent: ThreadManagementService.ThreadManagementSendInput[] = [];
    const send = (input: ThreadManagementService.ThreadManagementSendInput) =>
      Effect.sync(() => {
        sent.push(input);
      });
    const retryAfter = new Map<string, number>();
    const catchUp = yield* writeFailure(queue, 1);
    yield* deliverMaintenanceFailures(queue, [catchUp], chief, send, retryAfter);
    const update = yield* writeFailure(queue, 2, { kind: "update", reason: "Build failed." });
    const repeatedCatchUp = yield* writeFailure(queue, 3);
    const cycleNoon = yield* writeFailure(queue, 7, { cycle: `${night}T12` });
    yield* deliverMaintenanceFailures(
      queue,
      [update, repeatedCatchUp, cycleNoon],
      chief,
      send,
      retryAfter,
    );

    expect(sent.map(({ messageId }) => messageId)).toEqual([
      `nuko-maintenance:${night}-catch-up`,
      `nuko-maintenance:${night}-update`,
      `nuko-maintenance:${night}T12-catch-up`,
    ]);
    expect(sent[1]?.text).toContain(
      `Reason: Build failed. Log: ${path.join(queue, "nightly.log")}.`,
    );

    const legacyNight = "2026-11-29";
    const legacyMarker = `sent-${legacyNight}`;
    yield* fs.writeFileString(path.join(queue, legacyMarker), "");
    const oldUpdate = yield* writeFailure(queue, 4, { night: legacyNight, kind: "update" });
    const oldCatchUp = yield* writeFailure(queue, 5, { night: legacyNight });
    const botPaths = yield* writeFailure(queue, 6, { status: "ok", night: legacyNight });
    yield* deliverMaintenanceFailures(
      queue,
      [oldUpdate, oldCatchUp, botPaths],
      chief,
      send,
      retryAfter,
    );
    expect(sent).toHaveLength(4);
    expect(sent[3]?.text).toContain(
      "Nuko catch-up kept ownership of Bot paths changed by upstream.",
    );
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, emptyProjection))),
);

it.effect(
  "records a catch-up agent's failure on the night after a failed six-hour cycle, once",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-cycle-" });
      const directory = path.join(home, "catch-up");
      yield* fs.makeDirectory(directory);
      const last = path.join(directory, "last.json");
      yield* fs.writeFileString(
        last,
        JSON.stringify({
          id: "67c019ba-59cb-4d62-9f61-d077cabcbac1",
          night: "2026-12-01",
          cycle: "2026-12-01T18",
          at: "2026-12-01T23:00:00.000Z",
          status: "failed",
          step: null,
          reason: null,
          logPath: path.join(directory, "early.log"),
          commit: "a".repeat(40),
          upstream: { main: "b".repeat(40) },
        }),
      );
      const fail = (hour: number, reason: string) =>
        recordCatchUpRoutineFailure(ThreadId.make("catch-up-worker"), localTime(hour), reason).pipe(
          Effect.provide(ServerConfig.layerTest(home, home)),
        );
      yield* fail(4, "Verify failed three times.");
      expect(JSON.parse(yield* fs.readFileString(last))).toMatchObject({
        status: "failed",
        cycle: "2026-12-02T01",
        reason: "Verify failed three times.",
      });
      yield* fail(6, "Again.");
      expect(JSON.parse(yield* fs.readFileString(last)).reason).toBe("Verify failed three times.");
      expect(yield* fs.readDirectory(path.join(home, "maintenance-failures"))).toHaveLength(1);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "keeps a catch-up cycle open when a restart cuts its agent's run after a skip, not after a failure",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-restart-" });
      const directory = path.join(home, "catch-up");
      yield* fs.makeDirectory(directory);
      const last = path.join(directory, "last.json");
      const queue = path.join(home, "maintenance-failures");
      const attempt = (status: "skipped" | "failed", reason: string) =>
        fs.writeFileString(
          path.join(directory, "attempt.json"),
          JSON.stringify({
            id: "1d0f6ab4-2a43-4c8e-9a51-1e0f6b3c2d11",
            night: "2026-12-02",
            cycle: "2026-12-02T01",
            at: localTime(2),
            threadId: "catch-up-worker",
            status,
            step: status === "failed" ? "Run Bot and Nuko tests" : null,
            reason,
            logPath: path.join(directory, "verify.log"),
            commit: null,
            upstream: { main: null },
          }),
        );
      const end = (restarted: boolean) =>
        recordCatchUpRoutineFailure(
          ThreadId.make("catch-up-worker"),
          localTime(1),
          "The run's turn cancelled.",
          restarted,
        ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));

      yield* attempt("skipped", "Another maintenance job is running.");
      yield* end(true);
      // catch-up.ts treats only a non-skipped record of the cycle as finished.
      expect(JSON.parse(yield* fs.readFileString(last))).toMatchObject({
        status: "skipped",
        cycle: "2026-12-02T01",
      });
      expect(yield* fs.exists(queue)).toBe(true);
      expect(yield* fs.readDirectory(queue)).toEqual([]);

      // The agent giving up after the skip still ends the cycle, with its own reason, not the
      // skip's.
      yield* end(false);
      expect(JSON.parse(yield* fs.readFileString(last))).toMatchObject({
        status: "failed",
        reason: "The run's turn cancelled.",
      });
      expect(yield* fs.readDirectory(queue)).toHaveLength(1);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reads the worker's own attempt, which another routine run cannot replace", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-restart-" });
    const directory = path.join(home, "catch-up");
    yield* fs.makeDirectory(path.join(directory, "attempts"), { recursive: true });
    const record = (threadId: string, status: "skipped" | "failed") =>
      JSON.stringify({
        id: "1d0f6ab4-2a43-4c8e-9a51-1e0f6b3c2d11",
        night: "2026-12-02",
        cycle: "2026-12-02T01",
        at: localTime(2),
        threadId,
        status,
        step: null,
        reason: status === "failed" ? "Merge failed." : "Another maintenance job is running.",
        logPath: path.join(directory, "verify.log"),
        commit: null,
        upstream: { main: null },
      });
    // A second worker failed later; this worker's own record says it skipped.
    yield* fs.writeFileString(
      path.join(directory, "attempt.json"),
      record("second-worker", "failed"),
    );
    yield* fs.writeFileString(
      path.join(
        directory,
        "attempts",
        // sha256("catch-up-worker"), first 32 hex digits, as catch-up.ts names the file.
        "442eda2e2d37b248cdcd8217f50b9a96.json",
      ),
      record("catch-up-worker", "skipped"),
    );
    yield* recordCatchUpRoutineFailure(
      ThreadId.make("catch-up-worker"),
      localTime(1),
      "The run's turn cancelled.",
      true,
    ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
    expect(JSON.parse(yield* fs.readFileString(path.join(directory, "last.json"))).status).toBe(
      "skipped",
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("records a failed check as the cycle's failure even when a restart ends the run", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-restart-" });
    const directory = path.join(home, "catch-up");
    yield* fs.makeDirectory(directory);
    yield* fs.writeFileString(
      path.join(directory, "attempt.json"),
      JSON.stringify({
        id: "1d0f6ab4-2a43-4c8e-9a51-1e0f6b3c2d11",
        night: "2026-12-02",
        cycle: "2026-12-02T01",
        at: localTime(2),
        threadId: "catch-up-worker",
        status: "failed",
        step: "Run Bot and Nuko tests",
        reason: "3 tests failed.",
        logPath: path.join(directory, "verify.log"),
        commit: null,
        upstream: { main: null },
      }),
    );
    yield* recordCatchUpRoutineFailure(
      ThreadId.make("catch-up-worker"),
      localTime(1),
      "The run's turn cancelled.",
      true,
    ).pipe(Effect.provide(ServerConfig.layerTest(home, home)));
    expect(JSON.parse(yield* fs.readFileString(path.join(directory, "last.json")))).toMatchObject({
      status: "failed",
      step: "Run Bot and Nuko tests",
      reason: "3 tests failed.",
    });
    expect(yield* fs.readDirectory(path.join(home, "maintenance-failures"))).toHaveLength(1);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexAdapter.CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Maintenance tests do not open a provider session."),
} satisfies ProviderAdapter.ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const replay = ProviderReplayHarness.layerWithRegistry(
  { name: "nuko-maintenance-replay" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: database, runEffectWorker: false },
);
const layerReplay = Layer.mergeAll(
  ThreadManagementService.layer.pipe(
    Layer.provide(replay),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provide(ServerSettings.layerTest()),
  ),
  replay,
  ProjectionStore.layer.pipe(Layer.provide(database), Layer.provide(NodeCrypto.layerDigest)),
  NodeServices.layer,
);

it.effect("marks a newly accepted notice when its send reports a projection error", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const queue = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-wakes-" });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-chief"),
      threadId: chief.id,
      projectId: chief.projectId,
      title: "Chief",
      modelSelection: { instanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      botConfig: { enabled: true, muteChildren: false, chief: true },
      createdBy: "user",
      creationSource: "server",
    });
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const retryAfter = new Map<string, number>();
    const file = yield* writeFailure(queue, 1);
    const marker = `sent-${night}-catch-up`;
    yield* deliverMaintenanceFailures(queue, [file], chief, threads.sendToThread, retryAfter);
    expect(yield* fs.readDirectory(queue)).toEqual([marker]);
    expect(retryAfter.size).toBe(0);

    yield* fs.remove(path.join(queue, marker));
    const replayFile = yield* writeFailure(queue, 2);
    yield* deliverMaintenanceFailures(
      queue,
      [replayFile],
      chief,
      () => Effect.die("A stored notice must not be sent again."),
      retryAfter,
    );
    expect(yield* fs.readDirectory(queue)).toEqual([marker]);
    const { messages } = yield* orchestrator.getThreadRecords(chief.id, ["messages"]);
    expect(messages.map(({ id }) => id)).toEqual([`nuko-maintenance:${night}-catch-up`]);
  }).pipe(Effect.provide(layerReplay)),
);

it.effect("sends maintenance failures to the root chief even when the child is listed first", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-chief-" });
    const queue = path.join(home, "maintenance-failures");
    yield* fs.makeDirectory(queue);
    yield* writeFailure(queue, 1);
    const root = McpToolAccessTestkit.idleThreadProjection(
      McpToolAccessTestkit.liveThreadShell(chief.id),
    ).thread;
    const realChief = {
      ...root,
      ...chief,
      botConfig: { enabled: true, muteChildren: false, chief: true } as const,
    };
    const child = {
      ...realChief,
      id: ThreadId.make("secret-tool-child"),
      title: "t3-code/request_secret",
      lineage: {
        rootThreadId: chief.id,
        parentThreadId: chief.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const sent: ThreadId[] = [];
    yield* checkFailures(new Map()).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            listBots: () =>
              Effect.succeed([child, realChief].map(({ id, title }) => ({ threadId: id, title }))),
            findThread: (id) =>
              Effect.succeed(id === child.id ? child : id === realChief.id ? realChief : null),
            getMessagesById: () => Effect.succeed(new Map()),
          }),
          ServerConfig.layerTest(home, home),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: ({ threadId }) =>
              Effect.sync(() => {
                sent.push(threadId);
                return {} as never;
              }),
          }),
        ),
      ),
    );
    expect(sent).toEqual([chief.id]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("starts the catch-up routine on request, and never a paused one", () =>
  Effect.gen(function* () {
    const checkout = "/home/user/nuko";
    const projectId = ProjectId.make("nuko-checkout");
    const started: string[] = [];
    const start = (enabled: boolean) =>
      runRoutineNow(checkout).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(WorkspacePaths.WorkspacePaths)({
              normalizeWorkspaceRoot: () => Effect.succeed(checkout),
            }),
            Layer.mock(ProjectService.ProjectService)({
              snapshot: Effect.succeed({
                projects: [{ id: projectId, workspaceRoot: checkout, deletedAt: null } as never],
                updatedAt: "2026-12-02T00:00:00.000Z",
              }),
            }),
            Layer.mock(RoutineService.RoutineService)({
              list: () =>
                Effect.succeed({
                  routines: [
                    {
                      task: { id: "catch-up", projectId, prompt: catchUpRoutinePrompt, enabled },
                      disabledReason: null,
                      pausedWithBot: false,
                    } as never,
                  ],
                  runThreadIds: [],
                }),
            }),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              runNow: ({ id }) =>
                Effect.sync(() => {
                  started.push(id);
                  return { task: {} as never, threadId: ThreadId.make("catch-up-worker") };
                }),
            }),
          ),
        ),
      );
    expect(yield* start(true)).toEqual({ threadId: "catch-up-worker" });
    const paused = yield* Effect.flip(start(false));
    expect(paused.message).toBe("The Nuko catch-up routine is paused.");
    expect(started).toEqual(["catch-up"]);
    expect(typeof ensureRoutine).toBe("function");
    expect(nukoMaintenanceHandlers).toBeDefined();
  }),
);
