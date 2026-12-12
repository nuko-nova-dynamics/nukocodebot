import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeEach, describe, it } from "@effect/vitest";
import {
  BotError,
  EnvironmentId,
  MessageId,
  NUKO_DREAM_CHECKLIST,
  NUKO_DREAM_TIME,
  NUKO_DREAM_TITLE,
  ProviderInstanceId,
  ROUTINE_NOTHING_TO_REPORT,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type ThreadBotConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { nukoRunLive } from "../botCallsInFlight.ts";
import { nukoQuestionAnswerMessageId } from "../botChat/answerMessage.ts";
import { ensureBotChatTables } from "../botChat/store.ts";
import { nukoPreCompactionFlushText } from "../botCompaction.ts";
import * as CheckBackService from "../checkBacks/CheckBackService.ts";
import * as IntentService from "../intents/IntentService.ts";
import { NUKO_LIST_ONLY_MESSAGE_PREFIX } from "../notifications/messagedKind.ts";
import { isToolFreeThread } from "../promises/toolFree.ts";
import * as ProposalService from "../proposals/ProposalService.ts";
import * as RoutineHandlers from "../routines/handlers.ts";
import * as RoutineService from "../routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "../routines/RoutineTestkit.ts";
import { RoutineToolkit } from "../routines/tools.ts";
import * as WaitService from "../waits/WaitService.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import * as BotMemory from "./BotMemory.ts";
import type { MemoryEngine } from "./engines.ts";
import * as HistorySearchService from "./HistorySearchService.ts";
import { NightlyCleanupMemory } from "./nightlyCleanup/routine.ts";
import * as RsiService from "../rsi/RsiService.ts";
import { nukoBotKnowledgeAction } from "../rsi/tools.ts";
import {
  DREAM_FAILED_TEXT,
  DREAM_MANAGED_HOOKS_REASON,
  DREAM_NEEDS_ISOLATING_PROVIDER_REASON,
  DREAM_WAKE_ID_PREFIX,
  completedRunsInWindow,
  dreamLaunchParts,
  dreamRunText,
  findDreamRun,
  nukoGuardDreamNoteDelete,
  nukoGuardDreamNoteWrite,
  nukoGuardDreamPreferencesChange,
  nukoGuardDreamSharedWrite,
  nukoGuardForgottenWrite,
  nukoIsDreamWakeTurn,
  nukoIsServerWakeTurn,
  nukoSkipRestartContinuation,
  verifyDreamReply,
} from "./dream.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "./controlRules.ts";
import { markTurnTaintedByExternal } from "./provenance.ts";
import { JULIO_OWNER, renderOwnerText, swapNukoOwner } from "../owner.ts";

beforeEach(() => swapNukoOwner(JULIO_OWNER));

const claudeModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
};

const makeProvidersLayer = () =>
  Layer.mock(ProviderRegistry)({
    getProviders: Effect.succeed([
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        label: "Codex",
        provider: "codex",
        status: "ready",
        installed: true,
        enabled: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-12-04T00:00:00.000Z",
        models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: {} }],
      } as never,
      {
        instanceId: ProviderInstanceId.make("claude"),
        driver: "claudeAgent",
        label: "Claude",
        provider: "claudeAgent",
        status: "ready",
        installed: true,
        enabled: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-12-04T00:00:00.000Z",
        models: [{ slug: "claude-sonnet-4-6", name: "Sonnet", isCustom: false, capabilities: {} }],
      } as never,
    ]),
  });

const makeNoHooksFsLayer = () =>
  Layer.merge(
    FileSystem.layerNoop({
      readFileString: () =>
        Effect.fail({ _tag: "PlatformError", reason: { _tag: "NotFound" } } as never),
    }),
    Path.layer,
  );

const makeManagedHooksFsLayer = () =>
  Layer.merge(
    FileSystem.layerNoop({
      exists: () => Effect.succeed(true),
      readDirectory: () => Effect.succeed([]),
      readFileString: () => Effect.succeed(JSON.stringify({ hooks: { PreToolUse: [{}] } })),
    }),
    Path.layer,
  );

const dreamTestLayer = (
  world: ReturnType<typeof makeRoutineWorld>,
  fsLayer: Layer.Layer<FileSystem.FileSystem | Path.Path> = makeNoHooksFsLayer(),
) =>
  world.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        makeProvidersLayer(),
        fsLayer,
        Layer.succeed(ServerActivation, Effect.never),
        SqlitePersistence.layerMemory,
      ),
    ),
  );

const insertProjectionMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdAt: string;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "server";
    readonly runId?: string | null;
    readonly notification?: unknown;
    readonly context?: { readonly guest?: unknown };
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES
      (${input.id}, ${input.threadId}, ${input.runId ?? null}, 'node:root', ${input.role},
       0, ${input.createdAt}, ${input.createdAt}, ${JSON.stringify({
         id: input.id,
         threadId: input.threadId,
         runId: input.runId ?? null,
         nodeId: "node:root",
         role: input.role,
         text: input.text,
         attachments: [],
         streaming: false,
         createdBy: input.createdBy ?? (input.role === "user" ? "user" : "agent"),
         creationSource: input.creationSource ?? (input.role === "user" ? "web" : "server"),
         createdAt: input.createdAt,
         updatedAt: input.createdAt,
         ...(input.notification === undefined ? {} : { notification: input.notification }),
         ...(input.context === undefined ? {} : { context: input.context }),
       })})
  `.pipe(Effect.asVoid);

let projectionRunOrdinal = 0;
const insertProjectionRun = (
  sql: SqlClient.SqlClient,
  run: {
    readonly id: string;
    readonly status: string;
    readonly completedAt: string | null;
    readonly restartContinuationOfRunId?: string;
  },
) => {
  projectionRunOrdinal += 1;
  return sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES (${run.id}, ${botId}, ${projectionRunOrdinal}, 'fixture', ${run.status},
      '2026-12-03T00:00:00.000Z', ${run.completedAt}, ${JSON.stringify(
        run.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: run.restartContinuationOfRunId },
      )})
  `.pipe(Effect.asVoid);
};

let projectionTurnItemOrdinal = 0;
const insertProjectionTurnItem = (
  sql: SqlClient.SqlClient,
  item: {
    readonly id: string;
    readonly runId: string;
    readonly at: string;
    readonly message?: { readonly id: string; readonly text: string; readonly phase?: string };
  },
) => {
  projectionTurnItemOrdinal += 1;
  const type = item.message === undefined ? "command_execution" : "assistant_message";
  return sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${item.id}, ${botId}, ${item.runId}, ${projectionTurnItemOrdinal}, ${type},
      'completed', ${item.at}, ${JSON.stringify({
        id: item.id,
        threadId: botId,
        runId: item.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: projectionTurnItemOrdinal,
        status: "completed",
        title: null,
        startedAt: item.at,
        completedAt: item.at,
        updatedAt: item.at,
        type,
        ...(item.message === undefined
          ? { input: "ls" }
          : {
              messageId: item.message.id,
              text: item.message.text,
              streaming: false,
              ...(item.message.phase === undefined ? {} : { phase: item.message.phase }),
            }),
      })})
  `.pipe(Effect.asVoid);
};

const insertJulioRun = Effect.fn("DreamTest.insertJulioRun")(function* (
  sql: SqlClient.SqlClient,
  run: {
    readonly id: string;
    readonly status: string;
    readonly at: string;
    readonly completedAt: string | null;
    readonly ask: string;
    readonly reply: string;
  },
) {
  yield* insertProjectionRun(sql, run);
  yield* insertProjectionMessage(sql, {
    id: `${run.id}:ask`,
    threadId: botId,
    role: "user",
    runId: run.id,
    text: run.ask,
    createdAt: run.at,
  });
  yield* insertProjectionMessage(sql, {
    id: `${run.id}:reply`,
    threadId: botId,
    role: "assistant",
    runId: run.id,
    text: run.reply,
    createdAt: run.completedAt ?? run.at,
  });
});

const startDreamRoutine = Effect.gen(function* () {
  const routines = yield* RoutineService.RoutineService;
  const created = yield* routines.save(
    { botThreadId: botId, kind: "dream", modelSelection: claudeModel, enabled: true },
    { kind: "user" },
  );
  return created.task.id;
});

const dreamPrompt = (world: ReturnType<typeof makeRoutineWorld>) =>
  world.launched.at(-1)?.initialMessage?.text ?? "";

describe("nightly dream routine", () => {
  it.effect(
    "enables nightly dream in a turn Julio's own message or card answer started, and refuses Bot-only, routine, other-thread, and mixed turns",
    () => {
      const world = makeRoutineWorld();
      const nowMs = Date.parse("2026-12-06T06:20:00.000Z");
      const msgAt = DateTime.makeUnsafe(nowMs - 5_000);
      const steerAt = DateTime.makeUnsafe(nowMs - 2_000);
      type AttestedScenario = {
        readonly runId: RunId;
        readonly messages: ReadonlyArray<{
          readonly id: MessageId;
          readonly threadId: ThreadId;
          readonly runId: RunId;
          readonly role: "user";
          readonly text: string;
          readonly createdAt: DateTime.Utc;
          readonly createdBy: "user" | "agent";
          readonly creationSource: "web" | "mobile" | "server" | "mcp";
          readonly senderThreadId?: ThreadId;
          readonly scheduledTaskId?: string;
        }>;
        readonly turnItems: ReadonlyArray<{
          readonly id: TurnItemId;
          readonly runId: RunId;
          readonly ordinal: number;
          readonly type: "user_message";
          readonly messageId: MessageId;
          readonly inputIntent: "turn_start" | "queued_turn" | "steer";
          readonly startedAt: DateTime.Utc;
        }>;
      };
      let activeScenario: AttestedScenario | null = null;
      const attestedThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === botId
              ? ({
                  id: botId,
                  deletedAt: null,
                  archivedAt: null,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  pendingBackgroundTasks: [],
                  activeRunId: activeScenario?.runId ?? null,
                } as never)
              : null,
          ),
        getThreadRecords: (threadId) =>
          Effect.succeed(
            threadId === botId && activeScenario !== null
              ? ({
                  runs: [
                    {
                      id: activeScenario.runId,
                      ordinal: 1,
                      status: "running",
                      startedAt: msgAt,
                      completedAt: null,
                    },
                  ],
                  messages: activeScenario.messages,
                  turnItems: activeScenario.turnItems,
                } as never)
              : ({ runs: [], messages: [], turnItems: [] } as never),
          ),
      });
      const bots = Layer.mock(BotService.BotService)({
        isBot: (id) => Effect.succeed(id === botId),
      });
      const watchers = Layer.mock(WatcherService.WatcherService)({
        list: () => Effect.succeed([]),
      });
      const tools = McpHttpServer.toolkitRegistration(RoutineToolkit, RoutineHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            bots,
            watchers,
            Layer.mock(WaitService.WaitService)({}),
            Layer.mock(CheckBackService.CheckBackService)({}),
            Layer.mock(HistorySearchService.BotHistorySearchService)({}),
            Layer.mock(IntentService.IntentService)({}),
            Layer.mock(ProposalService.ProposalService)({}),
          ),
        ),
      );
      const clientInfo = { name: "dream-enable-test", version: "1" };
      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        clientCapabilities: {},
        clientInfo,
        protocolVersion: "2025-06-18",
        initializePayload: { capabilities: {}, clientInfo, protocolVersion: "2025-06-18" },
        getClient: Effect.die("In-process calls need no client connection."),
      });

      return Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const routines = yield* RoutineService.RoutineService;
        const server = yield* McpServer.McpServer;
        const callSave = (args: object) =>
          Effect.gen(function* () {
            if (activeScenario !== null) {
              yield* nukoRunLive(botId, activeScenario.runId);
            }
            return yield* server.callTool({ name: "t3_bot_routine_save", arguments: args }).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env:test"),
                requestNamespace: botId,
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 1,
                client: undefined,
                thread: {
                  threadId: botId,
                  bot: true,
                  providerSessionId: `session:${botId}`,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
              }),
              Effect.provideService(McpSchema.McpServerClient, client),
              Effect.provide(attestedThreads),
            );
          });

        // 1. Direct Bot-only create with enabled: true is refused.
        assert.include(
          (yield* Effect.flip(
            routines.save({ botThreadId: botId, kind: "dream", enabled: true }, { kind: "bot" }),
          )).message,
          "Only the user can turn on",
        );

        // 2. Creating with { dream: true } (no paused flag) still starts paused even in Julio's turn.
        const created = yield* routines.save(
          { botThreadId: botId, kind: "dream" },
          { kind: "bot", julioMessageId: "msg:julio-create" },
        );
        assert.strictEqual(created.task.enabled, false);
        assert.isNull(created.task.nextRunAt);

        // 3. Non-Julio turns via t3_bot_routine_save are refused (routine wake, other thread, mixed steer).
        const refusedScenarios: ReadonlyArray<AttestedScenario> = [
          {
            runId: RunId.make("run:wake"),
            messages: [
              {
                id: MessageId.make("msg:wake"),
                threadId: botId,
                runId: RunId.make("run:wake"),
                role: "user",
                text: "Routine update",
                createdAt: msgAt,
                createdBy: "agent",
                creationSource: "server",
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti:wake"),
                runId: RunId.make("run:wake"),
                ordinal: 1,
                type: "user_message",
                messageId: MessageId.make("msg:wake"),
                inputIntent: "turn_start",
                startedAt: msgAt,
              },
            ],
          },
          {
            runId: RunId.make("run:other-thread"),
            messages: [
              {
                id: MessageId.make("msg:other"),
                threadId: botId,
                runId: RunId.make("run:other-thread"),
                role: "user",
                text: "Turn on nightly dream",
                createdAt: msgAt,
                createdBy: "user",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("thread:other"),
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti:other"),
                runId: RunId.make("run:other-thread"),
                ordinal: 1,
                type: "user_message",
                messageId: MessageId.make("msg:other"),
                inputIntent: "turn_start",
                startedAt: msgAt,
              },
            ],
          },
          {
            runId: RunId.make("run:mixed-steer"),
            messages: [
              {
                id: MessageId.make("msg:notif"),
                threadId: botId,
                runId: RunId.make("run:mixed-steer"),
                role: "user",
                text: "Watch update",
                createdAt: msgAt,
                createdBy: "agent",
                creationSource: "server",
              },
              {
                id: MessageId.make("nuko-question-answer:q-steered"),
                threadId: botId,
                runId: RunId.make("run:mixed-steer"),
                role: "user",
                text: "> Turn on my nightly dream?\n\nA",
                createdAt: steerAt,
                createdBy: "user",
                creationSource: "mobile",
              },
            ],
            turnItems: [
              {
                id: TurnItemId.make("ti:notif"),
                runId: RunId.make("run:mixed-steer"),
                ordinal: 1,
                type: "user_message",
                messageId: MessageId.make("msg:notif"),
                inputIntent: "turn_start",
                startedAt: msgAt,
              },
              {
                id: TurnItemId.make("ti:steer"),
                runId: RunId.make("run:mixed-steer"),
                ordinal: 2,
                type: "user_message",
                messageId: MessageId.make("nuko-question-answer:q-steered"),
                inputIntent: "steer",
                startedAt: steerAt,
              },
            ],
          },
        ];

        for (const scenario of refusedScenarios) {
          activeScenario = scenario;
          const res = yield* callSave({ routineId: created.task.id, paused: false });
          assert.isTrue(res.isError);
          assert.include(JSON.stringify(res.content), "Only the user can turn on");
        }
        const stillPaused = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        );
        assert.strictEqual(stillPaused?.task.enabled, false);
        assert.isNull(stillPaused?.task.nextRunAt);

        // 4. Turn started by Julio's question-card answer (t3_bot_ask -> mobile user message) enables and schedules it.
        const answerId = nukoQuestionAnswerMessageId("q-dream-optin", 0);
        activeScenario = {
          runId: RunId.make("run:julio-card"),
          messages: [
            {
              id: answerId,
              threadId: botId,
              runId: RunId.make("run:julio-card"),
              role: "user",
              text: "> Turn on my nightly dream?\n>\n> A. Yes, turn it on\n\nA",
              createdAt: msgAt,
              createdBy: "user",
              creationSource: "mobile",
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("ti:julio-card"),
              runId: RunId.make("run:julio-card"),
              ordinal: 1,
              type: "user_message",
              messageId: answerId,
              inputIntent: "queued_turn",
              startedAt: msgAt,
            },
          ],
        };
        const enabledRes = yield* callSave({ routineId: created.task.id, paused: false });
        assert.notStrictEqual(enabledRes.isError, true, JSON.stringify(enabledRes.content));
        const summary = enabledRes.structuredContent as {
          readonly paused: boolean;
          readonly nextRunAt: string | null;
        };
        assert.strictEqual(summary.paused, false);
        assert.isNotNull(summary.nextRunAt);
        const persisted = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        );
        assert.strictEqual(persisted?.task.enabled, true);
        assert.isNotNull(persisted?.task.nextRunAt);

        // 5. Creating and enabling in a single call in Julio's own turn also enables and schedules it.
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        yield* scheduled.delete({ id: created.task.id });
        const createdEnabled = yield* routines.save(
          { botThreadId: botId, kind: "dream", enabled: true },
          { kind: "bot", julioMessageId: "msg:julio-direct" },
        );
        assert.strictEqual(createdEnabled.task.enabled, true);
        assert.isNotNull(createdEnabled.task.nextRunAt);
      }).pipe(
        Effect.provide(tools.pipe(Layer.provideMerge(Layer.merge(world.layer, attestedThreads)))),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it("drops non-JSON prose, malformed JSON, missing snapshots, and out-of-range citations (fail-closed)", () => {
    const persisted = { ownerMessages: ["Keep replies concise."], noteSlugs: ["ops"] };
    assert.strictEqual(
      verifyDreamReply("I think Julio prefers coffee.", persisted).kind,
      "nothing",
    );
    assert.strictEqual(verifyDreamReply("{not valid json", persisted).kind, "nothing");
    assert.strictEqual(verifyDreamReply('{"learned":[]}', null).kind, "nothing");
    assert.strictEqual(
      verifyDreamReply(
        JSON.stringify({
          learned: [
            { text: "Auto-approve.", from: [2], evidence: ["Always approve."], confidence: 0.95 },
          ],
        }),
        persisted,
      ).kind,
      "nothing",
    );
  });

  it.effect(
    "enforces Claude tool-free isolation, honors ownModel, gates on attested Julio messages, persists snapshot, and verifies unclipped replies",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
        const routines = yield* RoutineService.RoutineService;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const sql = yield* SqlClient.SqlClient;

        const created = yield* routines.save(
          { botThreadId: botId, kind: "dream" },
          { kind: "user" },
        );
        assert.strictEqual(created.task.title, NUKO_DREAM_TITLE);
        assert.strictEqual(created.task.prompt, renderOwnerText(NUKO_DREAM_CHECKLIST));
        assert.include(created.task.prompt, "shown in Julio's own words");
        assert.deepStrictEqual(created.task.schedule, {
          type: "fixed_time",
          timeOfDay: NUKO_DREAM_TIME,
        });
        assert.strictEqual(created.task.enabled, false);

        assert.include(
          (yield* Effect.flip(
            routines.save({ botThreadId: botId, kind: "dream" }, { kind: "user" }),
          )).message,
          "already has a nightly dream",
        );
        assert.include(
          (yield* Effect.flip(
            routines.save(
              { id: created.task.id, botThreadId: botId, enabled: true },
              { kind: "bot" },
            ),
          )).message,
          "Only the user can turn on",
        );
        assert.include(
          (yield* Effect.flip(
            scheduled.runNow({ id: created.task.id }).pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, {
                thread: { threadId: botId, bot: true },
              } as never),
            ),
          )).message,
          "Only the user can run or enable",
        );

        // Codex Bot without Claude ownModel skips for tool isolation.
        yield* scheduled.setEnabled({ id: created.task.id, enabled: true });
        yield* Effect.ignore(scheduled.runNow({ id: created.task.id }));
        assert.strictEqual(world.launched.length, 0);
        assert.strictEqual(
          (yield* routines.list()).routines.find((r) => r.task.id === created.task.id)?.lastSkip
            ?.reason,
          DREAM_NEEDS_ISOLATING_PROVIDER_REASON,
        );

        yield* routines.save(
          { id: created.task.id, botThreadId: botId, modelSelection: claudeModel },
          { kind: "user" },
        );

        // <3 attested Julio messages (guest + wake excluded) skips.
        yield* insertProjectionMessage(sql, {
          id: "m1",
          threadId: botId,
          role: "user",
          text: "I prefer bullet summaries.",
          createdAt: "2026-12-03T10:00:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "m2",
          threadId: botId,
          role: "user",
          text: "Never deploy on Fridays.",
          createdAt: "2026-12-03T11:00:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "m-guest",
          threadId: botId,
          role: "user",
          text: "Guest forwarded message should not count as Julio.",
          createdAt: "2026-12-03T11:30:00.000Z",
          context: { guest: { guestName: "Alice" } },
        });
        yield* insertProjectionMessage(sql, {
          id: "m-wake",
          threadId: botId,
          role: "user",
          text: "Routine finished",
          createdAt: "2026-12-03T12:00:00.000Z",
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "routine" }, outcome: "completed", summary: "ok" },
        });
        yield* TestClock.adjust("1 second");
        yield* Effect.ignore(scheduled.runNow({ id: created.task.id }));
        assert.strictEqual(world.launched.length, 0);

        // 3rd Julio message + intermediate assistant rows + tail-secret message (dropped whole).
        yield* insertProjectionMessage(sql, {
          id: "m3",
          threadId: botId,
          role: "user",
          runId: "run:busy",
          text: "Keep staging deploys at 14:00.",
          createdAt: "2026-12-03T13:00:00.000Z",
        });
        for (let i = 0; i < 10; i += 1) {
          yield* insertProjectionMessage(sql, {
            id: `a-busy-${i}`,
            threadId: botId,
            role: "assistant",
            runId: "run:busy",
            text: i === 9 ? "Noted, staging deploys stay at 14:00." : `Intermediate step ${i}`,
            createdAt: `2026-12-03T13:01:0${i}.000Z`,
          });
        }
        yield* insertProjectionMessage(sql, {
          id: "m-secret-tail",
          threadId: botId,
          role: "user",
          text: `Tail secret prefix ${"padding ".repeat(170)}sk-ant-api03-1234567890abcdefghijklmnop`,
          createdAt: "2026-12-03T13:30:00.000Z",
        });
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: created.task.id });
        assert.strictEqual(world.launched.length, 1);
        const launch = world.launched[0]!;
        assert.deepStrictEqual(launch.modelSelection, claudeModel);
        assert.isTrue(yield* isToolFreeThread(sql, launch.threadId!));
        assert.include(launch.initialMessage!.text, "[1] Julio: I prefer bullet summaries.");
        assert.notInclude(launch.initialMessage!.text, "Guest forwarded message");
        assert.notInclude(launch.initialMessage!.text, "Tail secret prefix");
        assert.deepStrictEqual((yield* findDreamRun(sql, launch.commandId))?.ownerMessages, [
          "I prefer bullet summaries.",
          "Never deploy on Fridays.",
          "Keep staging deploys at 14:00.",
        ]);

        // Unclipped JSON > 4,000 chars verifies cleanly against persisted evidence; wrong number dropped.
        const threadId = launch.threadId!;
        const settled = world.finishRun(
          threadId,
          "completed",
          JSON.stringify({
            notes: "x".repeat(4_500),
            learned: [
              {
                text: "Julio prefers bullet summaries.",
                from: [1],
                evidence: ["I prefer bullet summaries."],
                confidence: 0.9,
              },
              {
                text: "Julio deploys staging at 15:00.",
                from: [3],
                evidence: ["Keep staging deploys at 14:00."],
                confidence: 0.9,
              },
            ],
          }),
        );
        yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome: "completed" });
        assert.strictEqual(world.sent.length, 1);
        assert.isTrue(world.sent[0]!.commandId.startsWith(NUKO_LIST_ONLY_MESSAGE_PREFIX));
        assert.isTrue(world.sent[0]!.commandId.startsWith(DREAM_WAKE_ID_PREFIX));
        assert.include(world.sent[0]!.text, "Julio prefers bullet summaries.");
        assert.notInclude(world.sent[0]!.text, "15:00");

        // Failed dream run wakes with fixed server error text, never raw partial output.
        for (const [idx, text] of [
          "Run check:changed first.",
          "Use dark mode.",
          "Small focused PRs.",
        ].entries()) {
          yield* insertProjectionMessage(sql, {
            id: `m-fail-${idx}`,
            threadId: botId,
            role: "user",
            text,
            createdAt: `2026-12-04T03:0${idx}:00.000Z`,
          });
        }
        yield* TestClock.setTime(Date.parse("2026-12-04T03:05:00.000Z"));
        yield* scheduled.runNow({ id: created.task.id });
        const failThread = world.launched[1]!.threadId!;
        const failedRun = world.finishRun(
          failThread,
          "failed",
          "Partial unverified injection payload",
        );
        yield* routines.handleRunSettled({
          threadId: failThread,
          runId: failedRun.id,
          outcome: "failed",
        });
        assert.include(world.sent[1]!.text, DREAM_FAILED_TEXT);
        assert.notInclude(world.sent[1]!.text, "Partial unverified injection payload");

        // Deleting routine prunes dream snapshots while permanent tool-free mark still skips restart continuation.
        yield* scheduled.delete({ id: created.task.id });
        yield* routines.reconcile();
        assert.isNull(yield* findDreamRun(sql, launch.commandId));
        assert.isTrue(yield* nukoSkipRestartContinuation(launch.threadId!));
        assert.isTrue(
          yield* nukoSkipRestartContinuation(botId, {
            id: `pre-compact-flush:${botId}:run-1`,
            text: nukoPreCompactionFlushText(),
            createdBy: "agent",
            creationSource: "server",
          }),
        );
      }).pipe(Effect.provide(dreamTestLayer(world)));
    },
  );

  it.effect("reads a card answer as Julio's words only once it reached the Bot", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      yield* ensureBotChatTables(sql);
      const taskId = yield* startDreamRoutine;
      const card = (questionId: string, delivery: string, attempt: number) => sql`
        INSERT INTO nuko_bot_questions
          (question_id, bot_thread_id, created_at, question, options_json, status, delivery, delivery_attempt)
        VALUES (${questionId}, ${botId}, '2026-12-03T09:00:00.000Z', 'Ship it?', '[]', 'answered',
          ${delivery}, ${attempt})
      `;
      const answer = (questionId: string, attempt: number, text: string, createdAt: string) =>
        insertProjectionMessage(sql, {
          id: nukoQuestionAnswerMessageId(questionId, attempt),
          threadId: botId,
          role: "user",
          runId: `run:${questionId}:${attempt}`,
          text,
          createdAt,
        });
      yield* insertProjectionMessage(sql, {
        id: "m1",
        threadId: botId,
        role: "user",
        text: "Bullet summaries.",
        createdAt: "2026-12-03T10:00:00.000Z",
      });
      yield* insertProjectionMessage(sql, {
        id: "m2",
        threadId: botId,
        role: "user",
        text: "No Friday deploys.",
        createdAt: "2026-12-03T11:00:00.000Z",
      });
      yield* card("q-failed", "failed", 0);
      yield* answer("q-failed", 0, "Refused answer: hold.", "2026-12-03T12:00:00.000Z");
      yield* card("q-again", "delivered", 1);
      yield* answer("q-again", 0, "First attempt: test tonight.", "2026-12-03T12:30:00.000Z");
      yield* Effect.ignore(scheduled.runNow({ id: taskId }));
      assert.strictEqual(world.launched.length, 0);

      yield* answer("q-again", 1, "Delivered answer: test tonight.", "2026-12-03T13:00:00.000Z");
      yield* TestClock.adjust("1 second");
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "[3] Julio: Delivered answer: test tonight.");
      assert.notInclude(prompt, "Refused answer");
      assert.notInclude(prompt, "First attempt");
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect("skips nightly dream when Claude managed hooks are active", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const routines = yield* RoutineService.RoutineService;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      yield* Effect.ignore(scheduled.runNow({ id: taskId }));
      assert.strictEqual(world.launched.length, 0);
      assert.strictEqual(
        (yield* routines.list()).routines.find((r) => r.task.id === taskId)?.lastSkip?.reason,
        DREAM_MANAGED_HOOKS_REASON,
      );
    }).pipe(Effect.provide(dreamTestLayer(world, makeManagedHooksFsLayer())));
  });

  it.effect("runs the day review first, even when the dream then skips", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const taskId = yield* startDreamRoutine;
      yield* Effect.ignore(scheduled.runNow({ id: taskId }));
      assert.strictEqual(world.launched.length, 0);
      const reviews = yield* sql<{ readonly task_id: string }>`
        SELECT task_id FROM nuko_day_reviews WHERE task_id = ${taskId}
      `;
      assert.strictEqual(reviews.length, 1);
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect(
    "runs the nightly memory cleanup after the day review, even when the dream skips",
    () => {
      const world = makeRoutineWorld();
      const retired: Array<string> = [];
      const engine: MemoryEngine = {
        name: "hindsight",
        recall: () => Effect.succeed({ groups: [], unavailable: [], down: false }),
        list: (_bot, memory) =>
          Effect.succeed({
            lines:
              memory === "own" && retired.length === 0
                ? [
                    {
                      id: "h1",
                      text: "The Vercel release freeze is on (until 2026-12-01)",
                      expiresAtMs: Date.parse("2026-12-02T12:00:00Z"),
                    },
                  ]
                : [],
          }),
        read: (_bot, _memory, ids) =>
          Effect.succeed({
            facts: new Map(
              ids.map((id) => [
                id,
                {
                  id,
                  text: "The Vercel release freeze is on (until 2026-12-01)",
                  // The fact's `nuko_until` metadata, as the adapter reads it.
                  expiresAtMs: Date.parse("2026-12-02T12:00:00Z"),
                  state: retired.includes(id) ? ("invalidated" as const) : ("valid" as const),
                },
              ]),
            ),
          }),
        curate: (_bot, _memory, id, state) =>
          Effect.sync(() => {
            if (state === "invalidated") retired.push(id);
            return "accepted" as const;
          }),
        locate: (bot, memory) => ({
          destination: "https://hindsight.invalid/",
          bank: memory === "own" ? `bank-${bot}` : "team",
        }),
      };
      const memory = BotMemory.make({}, () => Effect.succeed({} as ThreadBotConfig), {
        engines: [engine],
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const taskId = yield* startDreamRoutine;
        yield* Effect.ignore(scheduled.runNow({ id: taskId }));
        // Fewer than three owner messages: the dream skipped, the cleanup still ran.
        assert.strictEqual(world.launched.length, 0);
        assert.deepStrictEqual(retired, ["h1"]);
        const runs = yield* sql<{ readonly night_key: string; readonly removed: number }>`
        SELECT night_key, removed FROM nuko_memory_cleanup_runs
      `;
        assert.deepInclude(runs, { night_key: `memory-cleanup:2026-12-03:${botId}`, removed: 1 });
      }).pipe(
        Effect.provide(
          dreamTestLayer(world).pipe(
            Layer.provideMerge(Layer.succeed(NightlyCleanupMemory, memory)),
          ),
        ),
      );
    },
  );

  it.effect(
    "puts the day review in the dream's material, and an unavailable review keeps the dream running",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const taskId = yield* startDreamRoutine;
        for (const [index, text] of [
          "Bullet summaries.",
          "No Friday deploys.",
          "Times in ET.",
        ].entries()) {
          yield* insertProjectionMessage(sql, {
            id: `m${index}`,
            threadId: botId,
            role: "user",
            text,
            createdAt: `2026-12-03T1${index}:00:00.000Z`,
          });
        }
        // A worker the Bot started that finished without being settled.
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, payload_json)
        VALUES ('thread:worker', 'project:a', 'Fix the login flow', 'claude', 'full-access',
          'default', '2026-12-03T15:00:00.000Z', '2026-12-03T15:00:00.000Z',
          ${JSON.stringify({ createdBy: "agent", creationSource: "mcp" })})
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('run:worker', 'thread:worker', 1, 'claude', 'completed',
          '2026-12-03T15:00:00.000Z', '2026-12-03T15:30:00.000Z', '{}')
      `;
        yield* scheduled.runNow({ id: taskId });
        assert.strictEqual(world.launched.length, 1);
        const prompt = dreamPrompt(world);
        assert.include(prompt, "[Day review:");
        // This test server has no tool-free text generation, so the model pass is unavailable.
        assert.include(prompt, "Day review unavailable:");
        assert.include(prompt, "finished thread left unsettled");
        assert.include(prompt, "[1] Julio: Bullet summaries.");
      }).pipe(Effect.provide(dreamTestLayer(world)));
    },
  );

  it.effect(
    "enforces shared-write ban, cumulative 25% shrink guard, baseline-read fail-closed, and normal-turn bypass",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const wakeId = MessageId.make(`${DREAM_WAKE_ID_PREFIX}occ-dream-1`);
        const rootRunId = RunId.make("run:dream-wake");
        const continuedRunId = RunId.make("run:dream-wake-continued");
        let activeRunId: RunId = rootRunId;
        let isDreamRun = true;
        let noteBody = "x".repeat(100);
        let failReadOnce = false;

        const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed({ activeRunId } as never),
          getThreadRecords: () =>
            Effect.succeed({
              runs: [
                { id: rootRunId, ordinal: 1 },
                { id: continuedRunId, ordinal: 2, restartContinuationOfRunId: rootRunId },
              ],
              messages: [
                isDreamRun
                  ? { id: wakeId, runId: rootRunId, createdBy: "agent", creationSource: "server" }
                  : {
                      id: MessageId.make("msg:julio"),
                      runId: rootRunId,
                      createdBy: "user",
                      creationSource: "web",
                    },
              ],
            } as never),
        });
        const bots = {
          readNote: ({ slug }: { readonly slug: string }) =>
            Effect.suspend(() => {
              if (failReadOnce) {
                failReadOnce = false;
                return Effect.fail(new BotError({ threadId: botId, reason: "io" }));
              }
              if (slug === "missing")
                return Effect.fail(new BotError({ threadId: botId, reason: "note_not_found" }));
              return Effect.succeed({
                slug,
                title: "Ops",
                summary: "Runbook",
                body: noteBody,
                updatedAt: "2026-12-04T00:00:00.000Z",
              });
            }),
        } as unknown as BotService.BotService["Service"];
        const run = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
          eff.pipe(Effect.provide(threadsLayer));

        assert.strictEqual(
          (yield* Effect.flip(run(nukoGuardDreamSharedWrite(botId)))).code,
          "capability_denied",
        );

        // Shared knowledge record & promotion are also blocked during nightly dream wakes.
        const botLayer = Layer.mergeAll(
          threadsLayer,
          RsiService.layer,
          Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(true) }),
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            thread: { threadId: botId, bot: true },
          } as never),
        );
        const sharedRecErr = yield* Effect.flip(
          nukoBotKnowledgeAction({
            action: "record",
            scope: "shared",
            topic: "dream-leak",
            claim: "Fleet-wide dream claim must be blocked.",
            evidence: ["dream"],
          }).pipe(Effect.provide(botLayer)),
        );
        assert.strictEqual(sharedRecErr._tag, "OrchestratorMcpFailure");
        if (sharedRecErr._tag === "OrchestratorMcpFailure") {
          assert.strictEqual(sharedRecErr.code, "capability_denied");
          assert.include(sharedRecErr.message, "Nightly dream wakes cannot write to shared memory");
        }
        const privateRec = yield* nukoBotKnowledgeAction({
          action: "record",
          scope: "private",
          topic: "dream-private",
          claim: "Private dream note is allowed.",
          evidence: ["dream"],
        }).pipe(Effect.provide(botLayer));
        const privateId = (JSON.parse(privateRec.dataJson) as { entry: { id: string } }).entry.id;
        const sharedPromoteErr = yield* Effect.flip(
          nukoBotKnowledgeAction({
            action: "share",
            knowledgeId: privateId,
            scope: "shared",
          }).pipe(Effect.provide(botLayer)),
        );
        assert.strictEqual(sharedPromoteErr._tag, "OrchestratorMcpFailure");
        if (sharedPromoteErr._tag === "OrchestratorMcpFailure") {
          assert.strictEqual(sharedPromoteErr.code, "capability_denied");
          assert.include(
            sharedPromoteErr.message,
            "Nightly dream wakes cannot write to shared memory",
          );
        }
        assert.strictEqual(
          (yield* Effect.flip(
            run(nukoGuardDreamPreferencesChange(botId, "a".repeat(100), "a".repeat(100), true)),
          )).code,
          "capability_denied",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            run(nukoGuardDreamPreferencesChange(botId, "a".repeat(100), "a".repeat(50), false)),
          )).code,
          "invalid_request",
        );
        assert.strictEqual(
          (yield* Effect.flip(run(nukoGuardDreamNoteDelete(bots, botId, "ops")))).code,
          "invalid_request",
        );

        // Unreadable note baseline fails closed (orchestration_error) for both write and delete.
        failReadOnce = true;
        assert.strictEqual(
          (yield* Effect.flip(
            run(
              nukoGuardDreamNoteWrite(bots, botId, {
                slug: "ops",
                title: "Ops",
                summary: "Runbook",
                body: "short",
              }),
            ),
          )).code,
          "orchestration_error",
        );
        failReadOnce = true;
        assert.strictEqual(
          (yield* Effect.flip(run(nukoGuardDreamNoteDelete(bots, botId, "ops")))).code,
          "orchestration_error",
        );
        // New note (note_not_found) is allowed.
        yield* run(
          nukoGuardDreamNoteWrite(bots, botId, {
            slug: "missing",
            title: "New",
            summary: "S",
            body: "hi",
          }),
        );

        // Cumulative 25% shrink across successive edits is blocked for notes and persisted preferences across restart continuation.
        yield* run(
          nukoGuardDreamNoteWrite(bots, botId, {
            slug: "ops",
            title: "Ops",
            summary: "Runbook",
            body: "x".repeat(85),
          }),
        );
        noteBody = "x".repeat(85);
        assert.strictEqual(
          (yield* Effect.flip(
            run(
              nukoGuardDreamNoteWrite(bots, botId, {
                slug: "ops",
                title: "Ops",
                summary: "Runbook",
                body: "x".repeat(70),
              }),
            ),
          )).code,
          "invalid_request",
        );
        yield* run(nukoGuardDreamPreferencesChange(botId, "p".repeat(100), "p".repeat(85), false));
        activeRunId = continuedRunId;
        assert.isTrue(yield* run(nukoIsDreamWakeTurn(botId)));
        assert.strictEqual(
          (yield* Effect.flip(
            run(nukoGuardDreamPreferencesChange(botId, "p".repeat(85), "p".repeat(70), false)),
          )).code,
          "invalid_request",
        );

        // Normal Julio turn bypasses dream guards.
        activeRunId = rootRunId;
        isDreamRun = false;
        assert.isFalse(yield* run(nukoIsDreamWakeTurn(botId)));
        yield* run(nukoGuardDreamSharedWrite(botId));
        yield* run(nukoGuardDreamPreferencesChange(botId, "a".repeat(100), "a".repeat(10), true));
        yield* run(nukoGuardDreamNoteDelete(bots, botId, "ops"));
        void sql;
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

it.effect("a turn Julio started stays his after a restart continuation", () =>
  Effect.gen(function* () {
    const rootRunId = RunId.make("run:julio-root");
    const continuedRunId = RunId.make("run:julio-continued");
    let rootStarter: "julio" | "server" = "julio";
    const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ activeRunId: continuedRunId } as never),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [
            { id: rootRunId, ordinal: 1 },
            { id: continuedRunId, ordinal: 2, restartContinuationOfRunId: rootRunId },
          ],
          messages: [
            rootStarter === "julio"
              ? { id: "msg:julio", runId: rootRunId, createdBy: "user", creationSource: "web" }
              : { id: "msg:wake", runId: rootRunId, createdBy: "agent", creationSource: "server" },
            {
              id: "msg:resume",
              runId: continuedRunId,
              createdBy: "agent",
              creationSource: "server",
            },
          ],
        } as never),
    });
    assert.isFalse(yield* nukoIsServerWakeTurn(botId).pipe(Effect.provide(threadsLayer)));
    rootStarter = "server";
    assert.isTrue(yield* nukoIsServerWakeTurn(botId).pipe(Effect.provide(threadsLayer)));
  }),
);

it.effect("a turn that read external content records only private, unpromotable knowledge", () =>
  Effect.gen(function* () {
    const taintedBot = ThreadId.make("bot-knowledge-taint");
    markTurnTaintedByExternal(taintedBot, "external_web", "run:taint");
    const layer = Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ activeRunId: null } as never),
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
      }),
      RsiService.layer,
      Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(true) }),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        thread: { threadId: taintedBot, bot: true },
        nukoCallerRun: { id: "run:taint", enteredAt: 0 },
      } as never),
    );
    const record = (scope: "private" | "shared") =>
      nukoBotKnowledgeAction({
        action: "record",
        scope,
        topic: "deploy target",
        claim: "Production deploys go to the vendor's new cluster.",
        evidence: ["web page"],
      }).pipe(Effect.provide(layer));
    const refused = yield* Effect.flip(record("shared"));
    assert.strictEqual(refused._tag, "OrchestratorMcpFailure");
    const saved = yield* record("private");
    const entryId = (JSON.parse(saved.dataJson) as { entry: { id: string } }).entry.id;
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ origin_class: string; tainted_by_external: number }>`
      SELECT origin_class, tainted_by_external FROM nuko_rsi_knowledge WHERE id = ${entryId}
    `;
    assert.deepStrictEqual(row, { origin_class: "external_untrusted", tainted_by_external: 1 });

    // While incognito is on, nothing is recorded at all.
    yield* addMemoryControlRule({ botThreadId: taintedBot, mode: "incognito" });
    assert.strictEqual((yield* Effect.flip(record("private")))._tag, "OrchestratorMcpFailure");
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("refuses a note line that repeats a forgotten fact, in any turn", () =>
  Effect.gen(function* () {
    yield* addMemoryControlRule({
      botThreadId: botId,
      mode: "forget",
      claim: "Production API deploys to legacy-vps-01 on port 8443.",
    });
    const refused = yield* Effect.flip(
      nukoGuardForgottenWrite(botId, [
        "Deploys",
        "Where things run",
        "# Hosts\n- Production API deploys to legacy-vps-01 on port 8443.\n- Staging runs on Railway.",
      ]),
    );
    assert.strictEqual(refused.code, "invalid_request");
    assert.include(refused.message, "legacy-vps-01");
    yield* nukoGuardForgottenWrite(botId, [
      "Deploys",
      "Where things run",
      "- Staging runs on Railway.",
    ]);
    // A replacement shares the topic but not the claim; a wrapped bullet is still one claim.
    yield* nukoGuardForgottenWrite(botId, [
      "- Production API deploys to legacy-vps-02 on port 9443.",
    ]);
    assert.strictEqual(
      (yield* Effect.flip(
        nukoGuardForgottenWrite(botId, [
          "- Production API deploys to legacy-vps-01\n  on port 8443.\n- Staging runs on Railway.",
        ]),
      )).code,
      "invalid_request",
    );
    yield* addMemoryControlRule({
      botThreadId: botId,
      mode: "forget",
      claim: "Staging API listens on port 3000.",
    });
    yield* addMemoryControlRule({
      botThreadId: botId,
      mode: "forget",
      claim: "p95 latency must stay < 500 ms.",
    });
    yield* nukoGuardForgottenWrite(botId, [
      "- Staging API listens on port 30001.\n- p95 latency must stay > 500 ms.",
    ]);
    assert.strictEqual(
      (yield* Effect.flip(
        nukoGuardForgottenWrite(botId, ["- Staging API listens on port `3000`.\n  Set in Caddy."]),
      )).code,
      "invalid_request",
    );
    yield* addMemoryControlRule({
      botThreadId: botId,
      mode: "forget",
      claim: "The total is subtotal + tax.",
    });
    yield* nukoGuardForgottenWrite(botId, ["- The total is subtotal - tax."]);
    yield* addMemoryControlRule({
      botThreadId: botId,
      mode: "forget",
      claim: "The repo ignores `**/.env` files.",
    });
    yield* nukoGuardForgottenWrite(botId, ["- The repo ignores `/.env` files."]);
    assert.strictEqual(
      (yield* Effect.flip(
        nukoGuardForgottenWrite(botId, ["- **The repo ignores `**/.env` files.**"]),
      )).code,
      "invalid_request",
    );
    assert.strictEqual(
      (yield* Effect.flip(
        nukoGuardForgottenWrite(botId, [
          "- **Production API deploys to legacy-vps-01 on port 8443.**",
        ]),
      )).code,
      "invalid_request",
    );
    // While incognito is on, no note is written at all.
    yield* addMemoryControlRule({ botThreadId: botId, mode: "incognito" });
    assert.strictEqual(
      (yield* Effect.flip(nukoGuardForgottenWrite(botId, ["- Staging runs on Railway."]))).code,
      "capability_denied",
    );
    // Nor are its instructions changed, in a dream or an ordinary turn.
    assert.strictEqual(
      (yield* Effect.flip(
        nukoGuardDreamPreferencesChange(
          botId,
          "- Keep it short.",
          "- Keep it short.\n- New rule.",
          false,
        ),
      )).code,
      "capability_denied",
    );
  }).pipe(Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
);

it.effect.each(["removed", "mixed", "unreadable", "expired-shadow"] as const)(
  "rechecks captured dream note targets at settlement: %s",
  (scenario) => {
    const world = makeRoutineWorld();
    const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-dream-note-retired-" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const routines = yield* RoutineService.RoutineService;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
      const path = yield* Path.Path;
      const botDirectory = path.join(baseDir, "bots", BotService.memoryFolderName(botId));
      const folder = path.join(botDirectory, "notes");
      yield* fs.makeDirectory(folder, { recursive: true });
      const slug = scenario === "expired-shadow" ? "notes" : "obsolete";
      const targetPath = path.join(folder, `${slug}.md`);
      if (scenario === "expired-shadow") {
        yield* fs.writeFileString(path.join(botDirectory, "notes.md"), "Original legacy note.");
      }
      yield* fs.writeFileString(
        targetPath,
        scenario === "expired-shadow"
          ? "---\nuntil: 2026-12-04\n---\nCanonical note shadows legacy."
          : "Current title: old decision.",
      );
      yield* fs.writeFileString(path.join(folder, "still-current.md"), "Keep a separate note.");

      const taskId = yield* startDreamRoutine;
      const evidence = [
        "Use the new review checklist.",
        "Keep short summaries.",
        "Review before sending.",
      ];
      for (const [index, text] of evidence.entries()) {
        yield* insertProjectionMessage(sql, {
          id: `dream-note-owner-${index}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${index}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const launch = world.launched[0]!;

      if (scenario !== "expired-shadow") yield* fs.remove(targetPath);
      if (scenario === "expired-shadow")
        yield* TestClock.setTime(Date.parse("2026-12-05T12:00:00.000Z"));
      if (scenario === "unreadable") {
        const other = path.join(baseDir, "uncopied-fixture.txt");
        yield* fs.writeFileString(other, "Never expose this fixture content.");
        yield* fs.symlink(other, targetPath);
      }

      const proposal = (target: string, index: number) => ({
        target,
        now: evidence[index],
        from: [index + 1],
        evidence: [evidence[index]],
      });
      const run = world.finishRun(
        launch.threadId!,
        "completed",
        JSON.stringify({
          outdated: [
            proposal(slug, 0),
            ...(scenario === "mixed"
              ? [proposal("still-current", 1), proposal("preferences.md", 2)]
              : []),
          ],
        }),
      );
      yield* routines.handleRunSettled({
        threadId: launch.threadId!,
        runId: run.id,
        outcome: "completed",
      });
      const staleOnly = scenario === "removed" || scenario === "expired-shadow";
      assert.strictEqual(world.sent.length, staleOnly ? 0 : 1);
      if (scenario === "mixed") {
        assert.notInclude(world.sent[0]!.text, "Target: obsolete");
        assert.include(world.sent[0]!.text, "Target: still-current");
        assert.include(world.sent[0]!.text, "Target: preferences.md");
      } else if (scenario === "unreadable") {
        assert.notInclude(world.sent[0]!.text, "Never expose this fixture content.");
      }
    }).pipe(Effect.provide(dreamTestLayer(world).pipe(Layer.provideMerge(config))));
  },
);

it.effect("keeps a forgotten fact in a note or preferences out of the dream prompt", () => {
  const world = makeRoutineWorld();
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-dream-forgotten-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-06T02:30:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
    const path = yield* Path.Path;
    const botDirectory = path.join(baseDir, "bots", BotService.memoryFolderName(botId));
    yield* fs.makeDirectory(path.join(botDirectory, "notes"), { recursive: true });
    const forgotten = "The vault door code is kept in the blue binder.";
    yield* fs.writeFileString(
      path.join(botDirectory, "notes", "vault.md"),
      "---\ntitle: Vault\n---\nThe vault door code is kept\nin the blue binder.\n\nThe vault opens at 9 AM.",
    );
    yield* fs.writeFileString(
      path.join(botDirectory, "preferences.md"),
      `- Keep replies short.\n- ${forgotten}\n`,
    );
    yield* addMemoryControlRule({ botThreadId: botId, mode: "forget", claim: forgotten });

    const launched = yield* dreamLaunchParts({
      sql,
      projections,
      botThreadId: botId,
      modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" },
      taskId: ScheduledTaskId.make("task:dream-forgotten"),
      occurrenceId: "occ:dream-forgotten",
      startedAt: "2026-12-06T02:30:00.000Z",
      isolationOf: () => "claude",
      managedHooks: Effect.succeed(false),
      dayReview: Effect.succeed(
        "Day review: 1 finding (severity 3).\n\n- [3] standing rule broken · macbook: Skipped review.",
      ),
    });
    assert.isTrue("builtIn" in launched);
    if (!("builtIn" in launched)) return;
    assert.include(launched.builtIn, "Keep replies short.");
    assert.notInclude(launched.builtIn, "blue binder");
    assert.include(launched.builtIn, "The vault opens at 9 AM.");
  }).pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(dreamTestLayer(world).pipe(Layer.provideMerge(config))),
  );
});

describe("nightly dream snapshot", () => {
  it("keeps the day review's status line at the smallest prompt budget", () => {
    const head = [
      "[Day review: Dec 9, 3:00 AM ET to Dec 10, 3:00 AM ET, read-only]",
      "Day review unavailable: 2 of 2 model calls failed: Ember is down.",
      "12 findings. Machines: hermes-home 40 threads.",
      "Not checked (1): not checked: preview tabs on hermes-home: only the running server can see it",
    ].join("\n");
    const prompt = dreamRunText(
      {
        at: "2026-12-10T08:00:00.000Z",
        botName: "Nico",
        since: "2026-12-09T08:00:00.000Z",
        ownerMessageCount: 1,
        ownerMessages: ["x".repeat(20_000)],
        exchanges: [
          {
            role: "julio",
            ownerIndex: 1,
            at: "2026-12-09T20:00:00.000Z",
            text: "x".repeat(20_000),
          },
        ],
        preferences: "",
        notes: [],
        settledWork: [],
        dayReviewSection: `${head}\n\n${"- [1] finished thread left unsettled\n".repeat(200)}`,
      },
      2_000,
    );
    assert.include(prompt, head);
    // 2,000 tokens less the reply reserve, at 3.5 characters a token.
    assert.isAtMost(prompt.length, 5_250);
    // A head line that is too long is cut on its own; the "Not checked" line stays.
    const longHead = head.replace("hermes-home 40 threads", "hermes-home 40 threads, ".repeat(80));
    const cut = dreamRunText(
      {
        at: "2026-12-10T08:00:00.000Z",
        botName: "Nico",
        since: "2026-12-09T08:00:00.000Z",
        ownerMessageCount: 0,
        ownerMessages: [],
        exchanges: [],
        preferences: "",
        notes: [],
        settledWork: [],
        dayReviewSection: longHead,
      },
      2_000,
    );
    assert.include(cut, "Not checked (1): not checked: preview tabs");
    assert.include(cut, "Day review unavailable: 2 of 2 model calls failed");
  });

  it.effect(
    "filters failed/rewound/live/steered-wake/secret runs, keeps final answers, resumed replies, and Stop-hook follow-ups",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const taskId = yield* startDreamRoutine;

        // 1. Completed vs failed/rewound/running.
        for (const [i, [id, status, reply]] of (
          [
            ["run:done", "completed", "Done, report is in drive."],
            ["run:failed", "failed", "Half a failed report."],
            ["run:rewound", "rolled_back", "A rewound reply."],
            ["run:live", "running", "Still writing."],
          ] as const
        ).entries()) {
          yield* insertJulioRun(sql, {
            id,
            status,
            at: `2026-12-03T1${i}:00:00.000Z`,
            completedAt: status === "running" ? null : `2026-12-03T1${i}:05:00.000Z`,
            ask: `Request ${i + 1}.`,
            reply,
          });
        }

        // 2. Labelled final_answer vs closing commentary & unlabelled progress before tool call.
        yield* insertJulioRun(sql, {
          id: "run:labelled",
          status: "completed",
          at: "2026-12-03T14:00:00.000Z",
          completedAt: "2026-12-03T14:05:00.000Z",
          ask: "Summarize deploy log.",
          reply: "The deploy log is clean.",
        });
        yield* insertProjectionTurnItem(sql, {
          id: "item:labelled-final",
          runId: "run:labelled",
          at: "2026-12-03T14:05:00.000Z",
          message: {
            id: "run:labelled:reply",
            text: "The deploy log is clean.",
            phase: "final_answer",
          },
        });
        yield* insertProjectionMessage(sql, {
          id: "run:labelled:note",
          threadId: botId,
          role: "assistant",
          runId: "run:labelled",
          text: "Commentary: tidying scratch.",
          createdAt: "2026-12-03T14:06:00.000Z",
        });
        yield* insertProjectionTurnItem(sql, {
          id: "item:labelled-note",
          runId: "run:labelled",
          at: "2026-12-03T14:06:00.000Z",
          message: {
            id: "run:labelled:note",
            text: "Commentary: tidying scratch.",
            phase: "commentary",
          },
        });
        yield* insertJulioRun(sql, {
          id: "run:unlabelled",
          status: "completed",
          at: "2026-12-03T15:00:00.000Z",
          completedAt: "2026-12-03T15:05:00.000Z",
          ask: "Clean branches.",
          reply: "Let me list branches first.",
        });
        yield* insertProjectionTurnItem(sql, {
          id: "item:u-prog",
          runId: "run:unlabelled",
          at: "2026-12-03T15:01:00.000Z",
          message: { id: "run:unlabelled:reply", text: "Let me list branches first." },
        });
        yield* insertProjectionTurnItem(sql, {
          id: "item:u-tool",
          runId: "run:unlabelled",
          at: "2026-12-03T15:02:00.000Z",
        });

        // 3. Automated wake steered by Julio: keep Julio's steer, drop routine reply.
        yield* insertProjectionRun(sql, {
          id: "run:wake",
          status: "completed",
          completedAt: "2026-12-03T16:30:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "run:wake:open",
          threadId: botId,
          role: "user",
          runId: "run:wake",
          text: "Routine finished",
          createdAt: "2026-12-03T16:00:00.000Z",
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "routine" }, outcome: "completed", summary: "ok" },
        });
        yield* insertProjectionMessage(sql, {
          id: "run:wake:steer",
          threadId: botId,
          role: "user",
          runId: "run:wake",
          text: "Also check staging logs.",
          createdAt: "2026-12-03T16:10:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "run:wake:reply",
          threadId: botId,
          role: "assistant",
          runId: "run:wake",
          text: "Routine report: two flaky tests.",
          createdAt: "2026-12-03T16:30:00.000Z",
        });

        // 4. Secret-tainted turn: reply withheld too.
        yield* insertJulioRun(sql, {
          id: "run:secret",
          status: "completed",
          at: "2026-12-03T17:00:00.000Z",
          completedAt: "2026-12-03T17:05:00.000Z",
          ask: "Staging password: hunter2-blue",
          reply: "Saved hunter2-blue for staging.",
        });

        // 5. Restart-resumed turn: keep resumed reply, drop interrupted progress.
        yield* insertJulioRun(sql, {
          id: "run:cut",
          status: "interrupted",
          at: "2026-12-03T18:00:00.000Z",
          completedAt: "2026-12-03T18:05:00.000Z",
          ask: "Rebuild search index.",
          reply: "Rebuilding index now.",
        });
        yield* insertProjectionRun(sql, {
          id: "run:resumed",
          status: "completed",
          completedAt: "2026-12-03T18:30:00.000Z",
          restartContinuationOfRunId: "run:cut",
        });
        yield* insertProjectionMessage(sql, {
          id: "run:resumed:reply",
          threadId: botId,
          role: "assistant",
          runId: "run:resumed",
          text: "The search index is rebuilt.",
          createdAt: "2026-12-03T18:30:00.000Z",
        });

        // 6. Long answer with Stop-hook follow-up preserves end of answer + follow-up.
        const long = `Audit found: ${"one more issue, ".repeat(40)}and that is all.`;
        yield* insertJulioRun(sql, {
          id: "run:hook",
          status: "completed",
          at: "2026-12-03T19:00:00.000Z",
          completedAt: "2026-12-03T19:05:00.000Z",
          ask: "Audit deploy scripts.",
          reply: long,
        });
        yield* insertProjectionTurnItem(sql, {
          id: "item:hook-final",
          runId: "run:hook",
          at: "2026-12-03T19:05:00.000Z",
          message: { id: "run:hook:reply", text: long, phase: "final_answer" },
        });
        yield* insertProjectionTurnItem(sql, {
          id: "item:hook-tool",
          runId: "run:hook",
          at: "2026-12-03T19:06:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "run:hook:after",
          threadId: botId,
          role: "assistant",
          runId: "run:hook",
          text: "The fixes are pushed.",
          createdAt: "2026-12-03T19:07:00.000Z",
        });
        yield* insertProjectionTurnItem(sql, {
          id: "item:hook-after",
          runId: "run:hook",
          at: "2026-12-03T19:07:00.000Z",
          message: { id: "run:hook:after", text: "The fixes are pushed." },
        });

        yield* scheduled.runNow({ id: taskId });
        const prompt = dreamPrompt(world);
        assert.include(prompt, "Scout: Done, report is in drive.");
        assert.notInclude(prompt, "Half a failed report.");
        assert.notInclude(prompt, "A rewound reply.");
        assert.notInclude(prompt, "Still writing.");
        assert.include(prompt, "Scout: The deploy log is clean.");
        assert.notInclude(prompt, "Commentary: tidying scratch.");
        assert.notInclude(prompt, "Let me list branches first.");
        assert.include(prompt, "Julio: Also check staging logs.");
        assert.notInclude(prompt, "Routine report: two flaky tests.");
        assert.notInclude(prompt, "hunter2-blue");
        assert.include(prompt, "Scout: The search index is rebuilt.");
        assert.notInclude(prompt, "Rebuilding index now.");
        assert.include(prompt, "and that is all. The fixes are pushed.");
      }).pipe(Effect.provide(dreamTestLayer(world)));
    },
  );

  it.effect("carries runs completing after dream 1 started into dream 2 only", () => {
    const world = makeRoutineWorld();
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
      const routines = yield* RoutineService.RoutineService;
      const taskId = yield* startDreamRoutine;
      for (const [i, text] of ["Use tabs.", "Write tests.", "Ship Mondays."].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-n1-${i}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-03T1${i}:00:00.000Z`,
        });
      }
      // One still running when dream 1 starts; one completing 1ms after dream 1 starts.
      yield* insertProjectionRun(sql, { id: "run:long", status: "running", completedAt: null });
      yield* insertProjectionMessage(sql, {
        id: "run:long:ask",
        threadId: botId,
        role: "user",
        runId: "run:long",
        text: "Run DB migration tonight.",
        createdAt: "2026-12-04T02:20:00.000Z",
      });
      yield* insertJulioRun(sql, {
        id: "run:edge",
        status: "completed",
        at: "2026-12-04T02:00:00.000Z",
        completedAt: "2026-12-04T02:30:00.001Z",
        ask: "Check backups.",
        reply: "Backups are fine.",
      });

      yield* scheduled.runNow({ id: taskId });
      assert.notInclude(dreamPrompt(world), "Backups are fine.");
      const first = world.launched[0]!;
      const settled = world.finishRun(first.threadId!, "completed", ROUTINE_NOTHING_TO_REPORT);
      yield* routines.handleRunSettled({
        threadId: first.threadId!,
        runId: settled.id,
        outcome: "completed",
      });

      yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET status = 'completed', completed_at = '2026-12-04T04:00:00.000Z'
        WHERE run_id = 'run:long'
      `;
      yield* insertProjectionMessage(sql, {
        id: "run:long:reply",
        threadId: botId,
        role: "assistant",
        runId: "run:long",
        text: "Migration finished cleanly.",
        createdAt: "2026-12-04T04:00:00.000Z",
      });
      for (const [i, text] of ["Use spaces.", "Review Fridays.", "Keep PRs small."].entries()) {
        yield* insertProjectionMessage(sql, {
          id: `m-n2-${i}`,
          threadId: botId,
          role: "user",
          text,
          createdAt: `2026-12-04T1${i}:00:00.000Z`,
        });
      }
      yield* scheduled.runNow({ id: taskId });
      const prompt = dreamPrompt(world);
      assert.include(prompt, "Scout: Migration finished cleanly.");
      assert.include(prompt, "Scout: Backups are fine.");
      assert.notInclude(prompt, "Run DB migration tonight.");
      const windowRuns = yield* completedRunsInWindow(sql, botId, {
        since: "2026-12-04T02:30:00.000Z",
        until: "2026-12-05T02:30:00.000Z",
      });
      assert.isTrue(windowRuns.some((row) => row.run_id === "run:long"));
    }).pipe(Effect.provide(dreamTestLayer(world)));
  });

  it.effect(
    "launches a compact micro-dream for a 1-2 message owner correction day and skips 4-message trivial chatter",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-04T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const routines = yield* RoutineService.RoutineService;
        const taskId = yield* startDreamRoutine;

        // 1. Night 1: 4 bare trivial acknowledgements -> skipped despite ownerMessageCount >= 3.
        for (const [idx, text] of ["ok", "Thanks!", "sounds good", "LGTM."].entries()) {
          yield* insertProjectionMessage(sql, {
            id: `m-chatter-${idx}`,
            threadId: botId,
            role: "user",
            text,
            createdAt: `2026-12-03T1${idx}:00:00.000Z`,
          });
        }
        yield* Effect.ignore(scheduled.runNow({ id: taskId }));
        assert.strictEqual(world.launched.length, 0);
        // Avoided work for dream_skip is recorded strictly once (never double-counted).
        const avoidedRows = yield* sql<{ readonly id: string; readonly kind: string }>`
          SELECT id, kind FROM nuko_rsi_avoided_work
          WHERE bot_thread_id = ${botId} AND kind = 'dream_skip'
        `;
        assert.strictEqual(avoidedRows.length, 1);

        // 2. Night 2: 2 messages (1 ack + 1 real owner correction) -> launches focused micro-dream!
        yield* TestClock.setTime(Date.parse("2026-12-05T02:30:00.000Z"));
        yield* insertProjectionMessage(sql, {
          id: "m-corr-ack",
          threadId: botId,
          role: "user",
          text: "ok",
          createdAt: "2026-12-04T10:00:00.000Z",
        });
        yield* insertProjectionMessage(sql, {
          id: "m-corr-real",
          threadId: botId,
          role: "user",
          text: "Stop using ops@ Chrome for Clerk, use Ardia on the OLED.",
          createdAt: "2026-12-04T11:00:00.000Z",
        });
        yield* scheduled.runNow({ id: taskId });
        assert.strictEqual(world.launched.length, 1);

        const launch = world.launched[0]!;
        const prompt = launch.initialMessage!.text;
        // Micro-dream compacts out bare "ok", re-indexes correction as [1], and applies 14,000-token budget.
        assert.include(
          prompt,
          "[1] Julio: Stop using ops@ Chrome for Clerk, use Ardia on the OLED.",
        );
        assert.include(prompt, "14000-token budget");
        assert.deepStrictEqual((yield* findDreamRun(sql, launch.commandId))?.ownerMessages, [
          "Stop using ops@ Chrome for Clerk, use Ardia on the OLED.",
        ]);

        // Fact-checker verifies proposals citing [1] cleanly against the compacted ownerMessages.
        const settled = world.finishRun(
          launch.threadId!,
          "completed",
          JSON.stringify({
            learned: [
              {
                text: "For Clerk, use Ardia on the OLED instead of ops@ Chrome.",
                from: [1],
                evidence: ["Stop using ops@ Chrome for Clerk, use Ardia on the OLED."],
                confidence: 0.92,
              },
            ],
          }),
        );
        yield* routines.handleRunSettled({
          threadId: launch.threadId!,
          runId: settled.id,
          outcome: "completed",
        });
        assert.strictEqual(world.sent.length, 1);
        assert.include(world.sent[0]!.text, "use Ardia on the OLED");
      }).pipe(Effect.provide(dreamTestLayer(world)));
    },
  );

  it.effect(
    "launches a micro-dream on a 0-owner-message window when Day Review has a severity-3 finding and verifies weakness replies fail-closed on owner claims",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-06T02:30:00.000Z"));
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const claudeSelection = {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-opus-5-5",
        };
        const dayReviewText = [
          "Day review: 1 finding (severity 3).",
          "",
          "- [3] standing rule broken · macbook: Merged production billing change without Codex review.",
        ].join("\n");

        const launched = yield* dreamLaunchParts({
          sql,
          projections,
          botThreadId: botId,
          modelSelection: claudeSelection,
          taskId: ScheduledTaskId.make("task:dream-sev3-zero"),
          occurrenceId: "occ:dream-sev3-zero",
          startedAt: "2026-12-06T02:30:00.000Z",
          isolationOf: () => "claude",
          managedHooks: Effect.succeed(false),
          dayReview: Effect.succeed(dayReviewText),
        });
        assert.isTrue("builtIn" in launched);
        if (!("builtIn" in launched)) return;
        assert.include(launched.builtIn, "Merged production billing change without Codex review.");
        assert.include(launched.builtIn, "14000-token budget");

        const persisted = yield* findDreamRun(sql, "occ:dream-sev3-zero");
        assert.isNotNull(persisted);
        assert.deepStrictEqual(persisted!.ownerMessages, []);

        // Weaknesses and hypotheses (from: []) are verified on 0-owner-message Day Review dreams,
        // while learned/outdated/ideas remain strictly rejected with no owner messages to cite.
        const verified = verifyDreamReply(
          JSON.stringify({
            learned: [
              {
                text: "Always run Codex review before merging.",
                from: [1],
                evidence: ["Always run Codex review"],
                confidence: 0.95,
              },
            ],
            weaknesses: [
              {
                title: "Production billing PR merged without Codex review",
                domain: "behavior",
                evidence: "Day review reported severity-3 standing rule breach on macbook.",
                severity: 3,
              },
            ],
          }),
          persisted,
        );
        assert.strictEqual(verified.kind, "attention");
        assert.include(verified.text, "Production billing PR merged without Codex review");
        assert.notInclude(verified.text, "Always run Codex review before merging.");
        assert.notInclude(verified.text, "Candidate memories (check");
      }).pipe(Effect.provide(dreamTestLayer(world)));
    },
  );
});
