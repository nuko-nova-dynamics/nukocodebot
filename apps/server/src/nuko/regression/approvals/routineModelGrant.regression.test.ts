// oxlint-disable t3code/no-mock-soup-in-tests -- Moved as-is from a Nuko test that predates the mock ban.
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  RunId,
  type ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { NukoBotTurn } from "@t3tools/contracts/nuko/botTurnNote";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as BotService from "../../../bots/BotService.ts";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../../serverActivation.ts";
import * as CheckBackService from "../../checkBacks/CheckBackService.ts";
import * as HistorySearchService from "../../memory/HistorySearchService.ts";
import { nukoAttestedTurn, nukoBotTurn, nukoCaptureWithThreads } from "../../botTurnNote.ts";
import { nukoRunLive } from "../../botCallsInFlight.ts";
import * as WatcherService from "../../watchers/WatcherService.ts";
import { RoutineToolkit, routineToolHandlers } from "../../routines/mcp.ts";
import * as RoutineService from "../../routines/RoutineService.ts";
import { makeRoutineWorld, model } from "../../routines/RoutineTestkit.ts";

const deepseek: ModelSelection = {
  instanceId: ProviderInstanceId.make("openrouter"),
  model: "deepseek-v4.1-flash",
};

interface ScenarioMessage {
  readonly id: MessageId;
  readonly text: string;
  readonly createdAt: DateTime.Utc;
  readonly createdBy: "user" | "agent";
  readonly creationSource: "web" | "mcp" | "server";
  readonly senderThreadId?: ThreadId;
  readonly nukoBotTurn?: NukoBotTurn;
  readonly nukoBotGroup?: OrchestrationV2ConversationMessage["nukoBotGroup"];
  readonly linkedSender?: OrchestrationV2ConversationMessage["linkedSender"];
}

interface AttestedRunScenario {
  readonly runId: RunId;
  readonly messages: ReadonlyArray<ScenarioMessage>;
  readonly turnItems: ReadonlyArray<{
    readonly id: TurnItemId;
    readonly ordinal: number;
    readonly messageId: MessageId;
    readonly inputIntent: "turn_start" | "queued_turn" | "steer";
    readonly startedAt: DateTime.Utc;
  }>;
}

const botConfig = (extra: Partial<ThreadBotConfig> = {}): ThreadBotConfig => ({
  enabled: true,
  muteChildren: false,
  ...extra,
});

// Regression for #556
it.effect(
  "#556 a routine's model changes in any turn for its own Bot and reporting Bots, and stays refused for unrelated Bots",
  () => {
    const world = makeRoutineWorld();
    const nicoId = ThreadId.make("thread:nico");
    const managerId = ThreadId.make("thread:manager");
    const churchId = ThreadId.make("thread:church");
    const peerId = ThreadId.make("thread:peer");
    const msgAt = DateTime.makeUnsafe("2026-12-09T23:00:00Z");
    const callAtMs = DateTime.toEpochMillis(msgAt) + 5_000;

    world.addThread(nicoId, {
      title: "Nico",
      botConfig: botConfig({ chief: true }),
    });
    world.addThread(managerId, {
      title: "Ops Manager",
      botConfig: botConfig({ reportsTo: nicoId }),
    });
    world.addThread(churchId, {
      title: "Example Church",
      botConfig: botConfig({ reportsTo: managerId }),
    });
    world.addThread(peerId, {
      title: "Generoso",
      botConfig: botConfig({ reportsTo: nicoId }),
    });

    const activeScenarios = new Map<ThreadId, AttestedRunScenario>();

    const attestedThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.sync(() => {
          const thread = world.threads.get(threadId);
          if (thread === undefined) return null as never;
          const scenario = activeScenarios.get(threadId);
          return {
            ...thread,
            activeRunId: scenario?.runId ?? thread.activeRunId,
            providerInstanceId: ProviderInstanceId.make("codex"),
          } as never;
        }),
      getThreadRecords: (threadId, _fields, filter) =>
        Effect.sync(() => {
          const scenario = activeScenarios.get(threadId);
          if (scenario === undefined) {
            return { runs: [], messages: [], turnItems: [] } as never;
          }
          const runMatches = filter?.runIds === undefined || filter.runIds.includes(scenario.runId);
          const messages: ReadonlyArray<OrchestrationV2ConversationMessage> = scenario.messages.map(
            (message) => ({
              id: message.id,
              threadId,
              runId: scenario.runId,
              nodeId: null,
              role: "user",
              text: message.text,
              attachments: [],
              streaming: false,
              createdAt: message.createdAt,
              updatedAt: message.createdAt,
              createdBy: message.createdBy,
              creationSource: message.creationSource,
              ...(message.senderThreadId === undefined
                ? {}
                : { senderThreadId: message.senderThreadId }),
              ...(message.nukoBotTurn === undefined ? {} : { nukoBotTurn: message.nukoBotTurn }),
              ...(message.nukoBotGroup === undefined ? {} : { nukoBotGroup: message.nukoBotGroup }),
              ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
            }),
          );
          const turnItems: ReadonlyArray<OrchestrationV2TurnItem> = scenario.turnItems.map(
            (item) =>
              ({
                id: item.id,
                threadId,
                runId: scenario.runId,
                ordinal: item.ordinal,
                type: "user_message",
                messageId: item.messageId,
                inputIntent: item.inputIntent,
                startedAt: item.startedAt,
                status: "completed",
              }) as unknown as OrchestrationV2TurnItem,
          );
          return {
            runs: runMatches
              ? [
                  {
                    id: scenario.runId,
                    ordinal: 1,
                    userMessageId: scenario.messages.at(-1)!.id,
                    startedAt: msgAt,
                    completedAt: null,
                    status: "running",
                  },
                ]
              : [],
            messages: messages.filter(
              (message) =>
                (filter?.messageRunIds === undefined ||
                  (message.runId !== null && filter.messageRunIds.includes(message.runId))) &&
                (filter?.messageRoles === undefined || filter.messageRoles.includes(message.role)),
            ),
            turnItems: turnItems.filter(
              (item) =>
                (filter?.turnItemRunId === undefined || item.runId === filter.turnItemRunId) &&
                (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(item.type)),
            ),
          } as never;
        }),
    });

    const botsLayer = Layer.mock(BotService.BotService)({
      isBot: (threadId) => Effect.succeed(world.threads.get(threadId)?.botConfig != null),
      otherBots: (excludeId) =>
        Effect.sync(() =>
          [...world.threads.values()]
            .filter(
              (thread) =>
                thread.id !== excludeId &&
                thread.botConfig != null &&
                thread.deletedAt === null &&
                thread.archivedAt === null,
            )
            .map((thread) => ({ threadId: thread.id, name: thread.title })),
        ),
    });

    const tools = McpHttpServer.toolkitRegistration(RoutineToolkit, routineToolHandlers).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(botsLayer),
      Layer.provide(Layer.mock(WatcherService.WatcherService)({ list: () => Effect.succeed([]) })),
      Layer.provide(Layer.mock(CheckBackService.CheckBackService)({})),
      Layer.provide(Layer.mock(HistorySearchService.BotHistorySearchService)({})),
      Layer.provide(attestedThreads),
    );

    const clientInfo = { name: "manager-model-attestation-test", version: "1" };
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      clientCapabilities: {},
      clientInfo,
      protocolVersion: "2025-06-18",
      initializePayload: { capabilities: {}, clientInfo, protocolVersion: "2025-06-18" },
      getClient: Effect.die("In-process calls need no client connection."),
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(callAtMs);
      const routines = yield* RoutineService.RoutineService;
      const server = yield* McpServer.McpServer;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      const routine = yield* routines.save(
        { botThreadId: churchId, title: "Church inbox", prompt: "Check inbox." },
        { kind: "bot" },
      );
      const churchHeartbeat = yield* routines.save(
        { botThreadId: churchId, kind: "heartbeat" },
        { kind: "bot" },
      );
      const churchWebhook = yield* routines.save(
        {
          botThreadId: churchId,
          title: "Inbound hook",
          prompt: "Handle hook.",
          schedule: { type: "webhook" },
        },
        { kind: "bot" },
      );
      assert.isString(churchWebhook.task.webhook?.url);
      const nicoRoutine = yield* routines.save(
        { botThreadId: nicoId, title: "Morning brief", prompt: "Build brief." },
        { kind: "bot" },
      );

      const botTurnFor = (senderId: ThreadId, scenario: AttestedRunScenario) =>
        Effect.gen(function* () {
          activeScenarios.set(senderId, scenario);
          yield* nukoRunLive(senderId, scenario.runId);
          const sender = world.threads.get(senderId)!;
          return yield* nukoCaptureWithThreads(threads)(
            "t3_bot_message",
            nukoBotTurn(threads, sender, false),
          ).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env:home"),
              requestNamespace: senderId,
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 1,
              client: undefined,
              thread: {
                threadId: senderId,
                bot: true,
                providerSessionId: `session:${senderId}`,
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            }),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        });

      const callToolAs = (
        botId: ThreadId,
        scenario: AttestedRunScenario,
        name: "t3_bot_routine_save" | "t3_bot_routine_list",
        args: object = {},
      ) =>
        Effect.gen(function* () {
          activeScenarios.set(botId, scenario);
          yield* nukoRunLive(botId, scenario.runId);
          return yield* nukoCaptureWithThreads(threads)(
            name,
            server.callTool({ name, arguments: args }),
          ).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env:home"),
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
          );
        });

      const callSaveAs = (botId: ThreadId, scenario: AttestedRunScenario, args: object) =>
        callToolAs(botId, scenario, "t3_bot_routine_save", args);

      const singleMessageScenario = (
        runId: string,
        message: Omit<ScenarioMessage, "id" | "createdAt">,
      ): AttestedRunScenario => {
        const messageId = MessageId.make(`msg:${runId}`);
        return {
          runId: RunId.make(runId),
          messages: [{ id: messageId, createdAt: msgAt, ...message }],
          turnItems: [
            {
              id: TurnItemId.make(`ti:${runId}`),
              ordinal: 1,
              messageId,
              inputIntent: "turn_start",
              startedAt: msgAt,
            },
          ],
        };
      };

      // 1. Nico (chief, indirect manager of Example Church) messages Example Church in a turn Alex started -> allowed.
      const nicoOwnerTurn = yield* botTurnFor(
        nicoId,
        singleMessageScenario("nico-alex", {
          text: "Move Example Church's routine to DeepSeek V4.1 Flash.",
          createdBy: "user",
          creationSource: "web",
        }),
      );
      assert.isDefined(nicoOwnerTurn.nukoBotTurn?.personRunId);

      const nicoRelayScenario = singleMessageScenario("church-from-nico-alex", {
        text: "Switch your Church inbox routine to DeepSeek V4.1 Flash.",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: nicoId,
        ...(nicoOwnerTurn.nukoBotTurn === undefined
          ? {}
          : { nukoBotTurn: nicoOwnerTurn.nukoBotTurn }),
      });

      const saved = yield* callSaveAs(churchId, nicoRelayScenario, {
        routineId: routine.task.id,
        modelSelection: deepseek,
      });
      assert.isNotTrue(saved.isError, JSON.stringify(saved.content));
      assert.deepStrictEqual(
        (saved.structuredContent as { readonly ownModel?: ModelSelection }).ownModel,
        deepseek,
      );
      const receiverTurn = yield* nukoAttestedTurn(threads, churchId, {
        id: nicoRelayScenario.runId,
        enteredAt: callAtMs,
      });
      assert.strictEqual(receiverTurn?.attestedBotSender, nicoId);

      // Resetting back to Bot's own model (null) also works in an attested manager turn.
      const reset = yield* callSaveAs(churchId, nicoRelayScenario, {
        routineId: routine.task.id,
        modelSelection: null,
      });
      assert.isNotTrue(reset.isError, JSON.stringify(reset.content));
      assert.isUndefined(
        (reset.structuredContent as { readonly ownModel?: ModelSelection }).ownModel,
      );

      // Direct manager Bot in a turn Alex started also succeeds.
      const managerOwnerTurn = yield* botTurnFor(
        managerId,
        singleMessageScenario("manager-alex", {
          text: "Switch Example Church's routine to DeepSeek.",
          createdBy: "user",
          creationSource: "web",
        }),
      );
      const savedFromDirectManager = yield* callSaveAs(
        churchId,
        singleMessageScenario("church-from-manager-alex", {
          text: "Set Church inbox routine to DeepSeek.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: managerId,
          ...(managerOwnerTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: managerOwnerTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, modelSelection: deepseek },
      );
      assert.isNotTrue(
        savedFromDirectManager.isError,
        JSON.stringify(savedFromDirectManager.content),
      );
      // A fallback-only change takes the same attested delegation.
      const fallbackFromDirectManager = yield* callSaveAs(
        churchId,
        singleMessageScenario("church-fallback-from-manager-alex", {
          text: "Give Church inbox routine a fallback model.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: managerId,
          ...(managerOwnerTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: managerOwnerTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, fallbackModelSelection: model },
      );
      assert.isNotTrue(
        fallbackFromDirectManager.isError,
        JSON.stringify(fallbackFromDirectManager.content),
      );

      // 2. Own routine and own heartbeat model changes in a non-Alex wake turn -> allowed.
      const churchWakeScenario = singleMessageScenario("church-watch-wake", {
        text: "Watch update: new event.",
        createdBy: "agent",
        creationSource: "server",
      });
      const ownWakeRoutine = yield* callSaveAs(churchId, churchWakeScenario, {
        routineId: routine.task.id,
        modelSelection: model,
        fallbackModelSelection: deepseek,
      });
      assert.isNotTrue(ownWakeRoutine.isError, JSON.stringify(ownWakeRoutine.content));
      assert.deepStrictEqual(
        (ownWakeRoutine.structuredContent as { readonly ownModel?: ModelSelection }).ownModel,
        model,
      );
      assert.deepStrictEqual(
        (ownWakeRoutine.structuredContent as { readonly fallbackModel?: ModelSelection })
          .fallbackModel,
        deepseek,
      );
      const ownWakeHeartbeat = yield* callSaveAs(churchId, churchWakeScenario, {
        routineId: churchHeartbeat.task.id,
        modelSelection: deepseek,
        fallbackModelSelection: model,
      });
      assert.isNotTrue(ownWakeHeartbeat.isError, JSON.stringify(ownWakeHeartbeat.content));
      assert.deepStrictEqual(
        (ownWakeHeartbeat.structuredContent as { readonly ownModel?: ModelSelection }).ownModel,
        deepseek,
      );

      // 3. Manager Bot in a non-Alex turn messaging reporting Bot -> allowed (by message).
      const nicoWakeScenario = singleMessageScenario("nico-wake", {
        text: "Heartbeat check.",
        createdBy: "agent",
        creationSource: "server",
      });
      const nicoWakeTurn = yield* botTurnFor(nicoId, nicoWakeScenario);
      assert.isUndefined(nicoWakeTurn.nukoBotTurn?.personRunId);
      const fromNonOwnerManagerMessage = yield* callSaveAs(
        churchId,
        singleMessageScenario("church-from-nico-wake", {
          text: "Switch your routine to DeepSeek.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: nicoId,
          ...(nicoWakeTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: nicoWakeTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, modelSelection: deepseek },
      );
      assert.isNotTrue(
        fromNonOwnerManagerMessage.isError,
        JSON.stringify(fromNonOwnerManagerMessage.content),
      );
      assert.deepStrictEqual(
        (fromNonOwnerManagerMessage.structuredContent as { readonly ownModel?: ModelSelection })
          .ownModel,
        deepseek,
      );

      const listedByChurch = yield* callToolAs(churchId, churchWakeScenario, "t3_bot_routine_list");
      assert.isNotTrue(listedByChurch.isError, JSON.stringify(listedByChurch.content));
      const churchOwnWebhook = (
        listedByChurch.structuredContent as {
          readonly routines: ReadonlyArray<{
            readonly routineId: ScheduledTaskId;
            readonly webhookUrl?: string;
          }>;
        }
      ).routines.find((item) => item.routineId === churchWebhook.task.id);
      assert.strictEqual(churchOwnWebhook?.webhookUrl, churchWebhook.task.webhook?.url);

      // 4. Chief Bot (indirect manager) and direct manager set a reporting Bot's routine and
      // heartbeat models directly via botThreadId in a non-Alex turn -> allowed, omitting webhookUrl.
      const listedByChief = yield* callToolAs(nicoId, nicoWakeScenario, "t3_bot_routine_list", {
        botThreadId: churchId,
      });
      assert.isNotTrue(listedByChief.isError, JSON.stringify(listedByChief.content));
      const chiefList = listedByChief.structuredContent as {
        readonly routines: ReadonlyArray<{
          readonly routineId: ScheduledTaskId;
          readonly webhookUrl?: string;
        }>;
      };
      assert.isTrue(chiefList.routines.some((item) => item.routineId === routine.task.id));
      assert.isTrue(chiefList.routines.some((item) => item.routineId === churchHeartbeat.task.id));
      const chiefListedWebhook = chiefList.routines.find(
        (item) => item.routineId === churchWebhook.task.id,
      );
      assert.isDefined(chiefListedWebhook);
      assert.isUndefined(chiefListedWebhook?.webhookUrl);

      const directWebhookSaveFromChief = yield* callSaveAs(nicoId, nicoWakeScenario, {
        botThreadId: churchId,
        routineId: churchWebhook.task.id,
        modelSelection: deepseek,
      });
      assert.isNotTrue(
        directWebhookSaveFromChief.isError,
        JSON.stringify(directWebhookSaveFromChief.content),
      );
      assert.isUndefined(
        (directWebhookSaveFromChief.structuredContent as { readonly webhookUrl?: string })
          .webhookUrl,
      );

      const directFromChief = yield* callSaveAs(nicoId, nicoWakeScenario, {
        botThreadId: churchId,
        routineId: routine.task.id,
        modelSelection: model,
        fallbackModelSelection: deepseek,
      });
      assert.isNotTrue(directFromChief.isError, JSON.stringify(directFromChief.content));
      assert.deepStrictEqual(
        (directFromChief.structuredContent as { readonly ownModel?: ModelSelection }).ownModel,
        model,
      );

      const managerWakeScenario = singleMessageScenario("manager-wake", {
        text: "Routine update.",
        createdBy: "agent",
        creationSource: "server",
      });
      const directHeartbeatFromManager = yield* callSaveAs(managerId, managerWakeScenario, {
        botThreadId: churchId,
        routineId: churchHeartbeat.task.id,
        modelSelection: null,
        fallbackModelSelection: null,
      });
      assert.isNotTrue(
        directHeartbeatFromManager.isError,
        JSON.stringify(directHeartbeatFromManager.content),
      );
      assert.isUndefined(
        (directHeartbeatFromManager.structuredContent as { readonly ownModel?: ModelSelection })
          .ownModel,
      );
      assert.isUndefined(
        (
          directHeartbeatFromManager.structuredContent as {
            readonly fallbackModel?: ModelSelection;
          }
        ).fallbackModel,
      );

      // 5. Unrelated Bot (peer or subordinate) cannot list or set a model on another Bot's routine.
      const peerWakeScenario = singleMessageScenario("peer-wake", {
        text: "Watch update.",
        createdBy: "agent",
        creationSource: "server",
      });
      const peerListRefused = yield* callToolAs(peerId, peerWakeScenario, "t3_bot_routine_list", {
        botThreadId: churchId,
      });
      assert.isTrue(peerListRefused.isError);
      assert.include(JSON.stringify(peerListRefused.content), "does not report to you");

      const peerSaveRefused = yield* callSaveAs(peerId, peerWakeScenario, {
        botThreadId: churchId,
        routineId: routine.task.id,
        modelSelection: deepseek,
      });
      assert.isTrue(peerSaveRefused.isError);
      assert.include(JSON.stringify(peerSaveRefused.content), "does not report to you");

      const peerWithoutBotIdRefused = yield* callSaveAs(peerId, peerWakeScenario, {
        routineId: routine.task.id,
        modelSelection: deepseek,
      });
      assert.isTrue(peerWithoutBotIdRefused.isError);
      assert.include(
        JSON.stringify(peerWithoutBotIdRefused.content),
        "This Bot has no routine with that id",
      );

      const subordinateSaveRefused = yield* callSaveAs(churchId, churchWakeScenario, {
        botThreadId: nicoId,
        routineId: nicoRoutine.task.id,
        modelSelection: deepseek,
      });
      assert.isTrue(subordinateSaveRefused.isError);
      assert.include(JSON.stringify(subordinateSaveRefused.content), "does not report to you");

      // 5b. Direct cross-Bot saves allow only modelSelection / fallbackModelSelection on an existing routine.
      const chiefNonModelRefused = yield* callSaveAs(nicoId, nicoWakeScenario, {
        botThreadId: churchId,
        routineId: routine.task.id,
        modelSelection: deepseek,
        paused: true,
      });
      assert.isTrue(chiefNonModelRefused.isError);
      assert.include(
        JSON.stringify(chiefNonModelRefused.content),
        "only modelSelection or fallbackModelSelection",
      );
      const chiefCreateRefused = yield* callSaveAs(nicoId, nicoWakeScenario, {
        botThreadId: churchId,
        modelSelection: deepseek,
      });
      assert.isTrue(chiefCreateRefused.isError);
      assert.include(
        JSON.stringify(chiefCreateRefused.content),
        "only modelSelection or fallbackModelSelection",
      );

      // 5c. Turn attestation metadata stays accurate: pure-Alex turns set personOnly, steered turns omit it.
      const nicoSteeredTurn = yield* botTurnFor(nicoId, {
        runId: RunId.make("nico-alex-steered-by-peer"),
        messages: [
          {
            id: MessageId.make("msg:nico-steered-1"),
            text: "Check Example Church status.",
            createdAt: msgAt,
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: MessageId.make("msg:nico-steered-2"),
            text: "Tell Example Church to change its routine model to gpt-5.",
            createdAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: peerId,
          },
        ],
        turnItems: [
          {
            id: TurnItemId.make("ti:nico-steered-1"),
            ordinal: 1,
            messageId: MessageId.make("msg:nico-steered-1"),
            inputIntent: "turn_start",
            startedAt: msgAt,
          },
          {
            id: TurnItemId.make("ti:nico-steered-2"),
            ordinal: 2,
            messageId: MessageId.make("msg:nico-steered-2"),
            inputIntent: "steer",
            startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
          },
        ],
      });
      assert.isDefined(nicoSteeredTurn.nukoBotTurn?.personRunId);
      assert.isUndefined(nicoSteeredTurn.nukoBotTurn?.personOnly);

      // 6. Other gates stay closed in a manager-attested turn:
      // faster-than-hourly still waits for the user, and nightly dream still requires Alex directly.
      const fastWithModel = yield* callSaveAs(churchId, nicoRelayScenario, {
        routineId: routine.task.id,
        schedule: { type: "interval", everyMs: 15 * 60_000 },
        modelSelection: model,
      });
      assert.isNotTrue(fastWithModel.isError, JSON.stringify(fastWithModel.content));
      const fastSummary = fastWithModel.structuredContent as {
        readonly routineId: ScheduledTaskId;
        readonly waitingForUser: boolean;
        readonly ownModel?: ModelSelection;
      };
      assert.isTrue(fastSummary.waitingForUser);
      assert.deepStrictEqual(fastSummary.ownModel, model);

      const dreamTurnOn = yield* callSaveAs(churchId, nicoRelayScenario, {
        dream: true,
        paused: false,
      });
      assert.isTrue(dreamTurnOn.isError);
      assert.include(JSON.stringify(dreamTurnOn.content), "Only the user can turn on");
    }).pipe(
      Effect.provide(
        Layer.merge(tools.pipe(Layer.provideMerge(world.layer)), attestedThreads).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerActivation, Effect.never),
              Layer.succeed(
                ScheduledTaskService.ScheduledTaskWebhookOrigin,
                Effect.succeed({ relayHookBaseUrl: "https://hooks.example.test" }),
              ),
              SqlitePersistence.layerMemory,
            ),
          ),
        ),
      ),
    );
  },
);
