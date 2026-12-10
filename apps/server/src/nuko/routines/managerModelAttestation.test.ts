import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type NukoBotTurn,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  type ScheduledTaskId,
  type ThreadBotConfig,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as CheckBackService from "../checkBacks/CheckBackService.ts";
import * as IntentService from "../intents/IntentService.ts";
import * as HistorySearchService from "../memory/HistorySearchService.ts";
import * as ProposalService from "../proposals/ProposalService.ts";
import { nukoBotTurn, nukoCaptureWithThreads } from "../botTurnNote.ts";
import { nukoRunLive } from "../botCallsInFlight.ts";
import * as WaitService from "../waits/WaitService.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import { RoutineToolkit, routineToolHandlers } from "./mcp.ts";
import * as RoutineService from "./RoutineService.ts";
import { makeRoutineWorld, model } from "./RoutineTestkit.ts";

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

it.effect(
  "allows setting a routine model from an attested manager-Bot Julio turn and refuses unattested or non-manager Bot turns",
  () => {
    const world = makeRoutineWorld();
    const nicoId = ThreadId.make("thread:nico");
    const managerId = ThreadId.make("thread:manager");
    const jwcId = ThreadId.make("thread:jwc");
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
    world.addThread(jwcId, {
      title: "JWC",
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
      Layer.provide(Layer.mock(WaitService.WaitService)({})),
      Layer.provide(Layer.mock(CheckBackService.CheckBackService)({})),
      Layer.provide(Layer.mock(HistorySearchService.BotHistorySearchService)({})),
      Layer.provide(Layer.mock(IntentService.IntentService)({})),
      Layer.provide(Layer.mock(ProposalService.ProposalService)({})),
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
        { botThreadId: jwcId, title: "Church inbox", prompt: "Check inbox." },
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

      const callSaveAs = (botId: ThreadId, scenario: AttestedRunScenario, args: object) =>
        Effect.gen(function* () {
          activeScenarios.set(botId, scenario);
          yield* nukoRunLive(botId, scenario.runId);
          return yield* nukoCaptureWithThreads(threads)(
            "t3_bot_routine_save",
            server.callTool({ name: "t3_bot_routine_save", arguments: args }),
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

      // 1. Nico (chief, indirect manager of JWC) messages JWC in a turn Julio started -> allowed.
      const nicoJulioTurn = yield* botTurnFor(
        nicoId,
        singleMessageScenario("nico-julio", {
          text: "Move JWC's routine to DeepSeek V4.1 Flash.",
          createdBy: "user",
          creationSource: "web",
        }),
      );
      assert.isDefined(nicoJulioTurn.nukoBotTurn?.personRunId);

      const nicoRelayScenario = singleMessageScenario("jwc-from-nico-julio", {
        text: "Switch your Church inbox routine to DeepSeek V4.1 Flash.",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: nicoId,
        ...(nicoJulioTurn.nukoBotTurn === undefined
          ? {}
          : { nukoBotTurn: nicoJulioTurn.nukoBotTurn }),
      });

      const saved = yield* callSaveAs(jwcId, nicoRelayScenario, {
        routineId: routine.task.id,
        modelSelection: deepseek,
      });
      assert.isNotTrue(saved.isError, JSON.stringify(saved.content));
      assert.deepStrictEqual(
        (saved.structuredContent as { readonly ownModel?: ModelSelection }).ownModel,
        deepseek,
      );

      // Resetting back to Bot's own model (null) also works in an attested manager turn.
      const reset = yield* callSaveAs(jwcId, nicoRelayScenario, {
        routineId: routine.task.id,
        modelSelection: null,
      });
      assert.isNotTrue(reset.isError, JSON.stringify(reset.content));
      assert.isUndefined(
        (reset.structuredContent as { readonly ownModel?: ModelSelection }).ownModel,
      );

      // Direct manager Bot in a turn Julio started also succeeds.
      const managerJulioTurn = yield* botTurnFor(
        managerId,
        singleMessageScenario("manager-julio", {
          text: "Switch JWC's routine to DeepSeek.",
          createdBy: "user",
          creationSource: "web",
        }),
      );
      const savedFromDirectManager = yield* callSaveAs(
        jwcId,
        singleMessageScenario("jwc-from-manager-julio", {
          text: "Set Church inbox routine to DeepSeek.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: managerId,
          ...(managerJulioTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: managerJulioTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, modelSelection: deepseek },
      );
      assert.isNotTrue(
        savedFromDirectManager.isError,
        JSON.stringify(savedFromDirectManager.content),
      );
      // A fallback-only change takes the same attested delegation.
      const fallbackFromDirectManager = yield* callSaveAs(
        jwcId,
        singleMessageScenario("jwc-fallback-from-manager-julio", {
          text: "Give Church inbox routine a fallback model.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: managerId,
          ...(managerJulioTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: managerJulioTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, fallbackModelSelection: model },
      );
      assert.isNotTrue(
        fallbackFromDirectManager.isError,
        JSON.stringify(fallbackFromDirectManager.content),
      );

      // 2. Manager Bot in a non-Julio turn (e.g. heartbeat/wake) -> refused.
      const nicoWakeTurn = yield* botTurnFor(
        nicoId,
        singleMessageScenario("nico-wake", {
          text: "Heartbeat check.",
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      assert.isUndefined(nicoWakeTurn.nukoBotTurn?.personRunId);
      const fromUnattestedManager = yield* callSaveAs(
        jwcId,
        singleMessageScenario("jwc-from-nico-wake", {
          text: "Switch your routine to gpt-5.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: nicoId,
          ...(nicoWakeTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: nicoWakeTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, modelSelection: model },
      );
      assert.isTrue(fromUnattestedManager.isError);
      assert.include(JSON.stringify(fromUnattestedManager.content), "user's own message");

      // 3. Unattested manager turn (`unattested: true`) -> refused.
      const fromUnattestedFlag = yield* callSaveAs(
        jwcId,
        singleMessageScenario("jwc-from-nico-unattested", {
          text: "Switch your routine to gpt-5.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: nicoId,
          nukoBotTurn: { bot: "Nico", unattested: true },
        }),
        { routineId: routine.task.id, modelSelection: model },
      );
      assert.isTrue(fromUnattestedFlag.isError);
      assert.include(JSON.stringify(fromUnattestedFlag.content), "user's own message");

      // 4. Peer Bot (not a manager of JWC) in a turn Julio started -> refused.
      const peerJulioTurn = yield* botTurnFor(
        peerId,
        singleMessageScenario("peer-julio", {
          text: "Tell JWC to change its routine model.",
          createdBy: "user",
          creationSource: "web",
        }),
      );
      assert.isDefined(peerJulioTurn.nukoBotTurn?.personRunId);
      const fromPeer = yield* callSaveAs(
        jwcId,
        singleMessageScenario("jwc-from-peer-julio", {
          text: "Switch your routine to gpt-5.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: peerId,
          ...(peerJulioTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: peerJulioTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, modelSelection: model },
      );
      assert.isTrue(fromPeer.isError);
      assert.include(JSON.stringify(fromPeer.content), "user's own message");

      // 5. Mixed turns are refused: peer steer, Julio steer into manager turn, manager steer into
      // Julio turn, and two different managers in one turn. Same manager steering again stays allowed.
      const mixedScenarios: ReadonlyArray<AttestedRunScenario> = [
        {
          runId: RunId.make("jwc-mixed-peer-steer"),
          messages: [
            {
              id: MessageId.make("msg:mixed-peer-1"),
              text: "Check status.",
              createdAt: msgAt,
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: nicoId,
              ...(nicoJulioTurn.nukoBotTurn === undefined
                ? {}
                : { nukoBotTurn: nicoJulioTurn.nukoBotTurn }),
            },
            {
              id: MessageId.make("msg:mixed-peer-2"),
              text: "Also switch your routine to gpt-5.",
              createdAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: peerId,
              ...(peerJulioTurn.nukoBotTurn === undefined
                ? {}
                : { nukoBotTurn: peerJulioTurn.nukoBotTurn }),
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("ti:mixed-peer-1"),
              ordinal: 1,
              messageId: MessageId.make("msg:mixed-peer-1"),
              inputIntent: "turn_start",
              startedAt: msgAt,
            },
            {
              id: TurnItemId.make("ti:mixed-peer-2"),
              ordinal: 2,
              messageId: MessageId.make("msg:mixed-peer-2"),
              inputIntent: "steer",
              startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
            },
          ],
        },
        {
          runId: RunId.make("jwc-mixed-julio-starter-manager-steer"),
          messages: [
            {
              id: MessageId.make("msg:mixed-jm-1"),
              text: "Check status.",
              createdAt: msgAt,
              createdBy: "user",
              creationSource: "web",
            },
            {
              id: MessageId.make("msg:mixed-jm-2"),
              text: "Switch your routine to gpt-5.",
              createdAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: nicoId,
              ...(nicoJulioTurn.nukoBotTurn === undefined
                ? {}
                : { nukoBotTurn: nicoJulioTurn.nukoBotTurn }),
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("ti:mixed-jm-1"),
              ordinal: 1,
              messageId: MessageId.make("msg:mixed-jm-1"),
              inputIntent: "turn_start",
              startedAt: msgAt,
            },
            {
              id: TurnItemId.make("ti:mixed-jm-2"),
              ordinal: 2,
              messageId: MessageId.make("msg:mixed-jm-2"),
              inputIntent: "steer",
              startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
            },
          ],
        },
        {
          runId: RunId.make("jwc-mixed-manager-starter-julio-steer"),
          messages: [
            {
              id: MessageId.make("msg:mixed-mj-1"),
              text: "Switch your routine to gpt-5.",
              createdAt: msgAt,
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: nicoId,
              ...(nicoJulioTurn.nukoBotTurn === undefined
                ? {}
                : { nukoBotTurn: nicoJulioTurn.nukoBotTurn }),
            },
            {
              id: MessageId.make("msg:mixed-mj-2"),
              text: "Also check inbox.",
              createdAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
              createdBy: "user",
              creationSource: "web",
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("ti:mixed-mj-1"),
              ordinal: 1,
              messageId: MessageId.make("msg:mixed-mj-1"),
              inputIntent: "turn_start",
              startedAt: msgAt,
            },
            {
              id: TurnItemId.make("ti:mixed-mj-2"),
              ordinal: 2,
              messageId: MessageId.make("msg:mixed-mj-2"),
              inputIntent: "steer",
              startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
            },
          ],
        },
        {
          runId: RunId.make("jwc-mixed-two-managers"),
          messages: [
            {
              id: MessageId.make("msg:mixed-2m-1"),
              text: "Check status.",
              createdAt: msgAt,
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: nicoId,
              ...(nicoJulioTurn.nukoBotTurn === undefined
                ? {}
                : { nukoBotTurn: nicoJulioTurn.nukoBotTurn }),
            },
            {
              id: MessageId.make("msg:mixed-2m-2"),
              text: "Switch your routine to gpt-5.",
              createdAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: managerId,
              ...(managerJulioTurn.nukoBotTurn === undefined
                ? {}
                : { nukoBotTurn: managerJulioTurn.nukoBotTurn }),
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("ti:mixed-2m-1"),
              ordinal: 1,
              messageId: MessageId.make("msg:mixed-2m-1"),
              inputIntent: "turn_start",
              startedAt: msgAt,
            },
            {
              id: TurnItemId.make("ti:mixed-2m-2"),
              ordinal: 2,
              messageId: MessageId.make("msg:mixed-2m-2"),
              inputIntent: "steer",
              startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(msgAt) + 1_000),
            },
          ],
        },
      ];
      for (const mixed of mixedScenarios) {
        const refusedMixed = yield* callSaveAs(jwcId, mixed, {
          routineId: routine.task.id,
          modelSelection: model,
        });
        assert.isTrue(refusedMixed.isError, `expected refusal for ${mixed.runId}`);
        assert.include(JSON.stringify(refusedMixed.content), "user's own message");
      }

      // 5b. Manager Bot whose Julio-started turn was steered by another Bot omits personOnly and
      // cannot authorize a routine model change (and pre-upgrade personRunId-only records stay refused).
      const nicoSteeredTurn = yield* botTurnFor(nicoId, {
        runId: RunId.make("nico-julio-steered-by-peer"),
        messages: [
          {
            id: MessageId.make("msg:nico-steered-1"),
            text: "Check JWC status.",
            createdAt: msgAt,
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: MessageId.make("msg:nico-steered-2"),
            text: "Tell JWC to change its routine model to gpt-5.",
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
      const fromSteeredManager = yield* callSaveAs(
        jwcId,
        singleMessageScenario("jwc-from-steered-nico", {
          text: "Switch your routine to gpt-5.",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: nicoId,
          ...(nicoSteeredTurn.nukoBotTurn === undefined
            ? {}
            : { nukoBotTurn: nicoSteeredTurn.nukoBotTurn }),
        }),
        { routineId: routine.task.id, modelSelection: model },
      );
      assert.isTrue(fromSteeredManager.isError);
      assert.include(JSON.stringify(fromSteeredManager.content), "user's own message");

      // 6. Other gates stay closed in a manager-attested turn:
      // faster-than-hourly still waits for the user, and nightly dream still requires Julio directly.
      const fastWithModel = yield* callSaveAs(jwcId, nicoRelayScenario, {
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

      const dreamTurnOn = yield* callSaveAs(jwcId, nicoRelayScenario, {
        dream: true,
        paused: false,
      });
      assert.isTrue(dreamTurnOn.isError);
      assert.include(JSON.stringify(dreamTurnOn.content), "Only the user can turn on");
    }).pipe(
      Effect.provide(attestedThreads),
      Effect.provide(tools.pipe(Layer.provideMerge(world.layer))),
      Effect.provideService(ServerActivation, Effect.never),
      Effect.provide(SqlitePersistence.layerMemory),
    );
  },
);
