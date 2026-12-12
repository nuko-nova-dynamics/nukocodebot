// oxlint-disable t3code/no-mock-soup-in-tests -- Moved as-is from a Nuko test that predates the mock ban.
/**
 * Protected regression tests: Julio can turn on a Bot's nightly dream in a turn his own message or card answer
 * started.
 * See docs/nuko/regression-suite/approvals-behest-merge-gate.md.
 */
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";
import * as BotService from "../../../bots/BotService.ts";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../../serverActivation.ts";
import { nukoRunLive } from "../../botCallsInFlight.ts";
import { nukoQuestionAnswerMessageId } from "../../botChat/answerMessage.ts";
import * as CheckBackService from "../../checkBacks/CheckBackService.ts";
import * as IntentService from "../../intents/IntentService.ts";
import * as ProposalService from "../../proposals/ProposalService.ts";
import * as RoutineHandlers from "../../routines/handlers.ts";
import * as RoutineService from "../../routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "../../routines/RoutineTestkit.ts";
import { RoutineToolkit } from "../../routines/tools.ts";
import * as WaitService from "../../waits/WaitService.ts";
import * as WatcherService from "../../watchers/WatcherService.ts";
import * as HistorySearchService from "../../memory/HistorySearchService.ts";
import { beforeEach } from "vite-plus/test";
import { setNukoOwner } from "../../owner.ts";

// These tests assert the text Julio's installs get.
beforeEach(() => setNukoOwner({ name: "Julio", pronouns: "he" }));

// Regression for #453: https://github.com/nuko-nova-dynamics/nuko/pull/453
it.effect(
  "#453 nightly dream turns on in a turn Julio started, and stays off for Bot-only, routine, other-thread and mixed turns",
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
