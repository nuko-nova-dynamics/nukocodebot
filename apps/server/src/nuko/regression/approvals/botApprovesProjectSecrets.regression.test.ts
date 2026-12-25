/**
 * Protected regression tests: a Bot can approve its worker's use of secrets saved for that Bot's
 * project (once per call, worker never sees values), while secrets outside the project, unlaunched
 * threads, spoofed prompts, and commands changing accounts, auth, billing, or production stay
 * owner-only.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { NukoApprovalRuleId } from "@t3tools/contracts/nuko/approvalRules";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import * as BotService from "../../../bots/BotService.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as MilestoneHub from "../../../milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "../../../milestones/OrchestrationMilestones.ts";
import { ClaudeProviderCapabilities } from "../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimeRequestService from "../../../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import { PeerForwarding } from "../../../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { NukoAuthorityEditor } from "../../actsForMe.ts";
import { NukoApprovalRulesModel } from "../../approvalRules.ts";
import { nukoWakesOnAnswer } from "../../approvalWake.ts";
import {
  NukoPeerWorkerApproval,
  nukoApprovalActions,
  nukoPeerApprovalAction,
} from "../../botApprovalTool.ts";
import { nukoBotApprovalCommandId } from "../../botChain.ts";
import {
  NukoProjectSecretsLookup,
  nukoClassifyPluginWakePrompt,
  nukoWorkerPluginMaybeSecretsWake,
  SECRETS_ENV_ALLOW_ONCE,
  SECRETS_ENV_DONT_ALLOW,
  SECRETS_ENV_RUN_TOOL,
} from "../../pluginSecretsApproval.ts";

const HOME_ENV_ID = EnvironmentId.make("env-home-server");
const PEER_ENV_ID = EnvironmentId.make("env-build-box");
const CHURCH_PROJECT_ID = ProjectId.make("project:example-church");
const OTHER_PROJECT_ID = ProjectId.make("project:other-app");
const INSTANCE_ID = ProviderInstanceId.make("claude_px");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "claude-opus-5-5" };
const BOT_ID = ThreadId.make("bot-church");
const WORKER_ID = ThreadId.make("worker-stream-sync");
const OTHER_WORKER_ID = ThreadId.make("worker-other-project");
const USER_GROUPED_THREAD_ID = ThreadId.make("user-grouped-thread");
const decodePeerApprovalParams = Schema.decodeUnknownEffect(
  NukoPeerWorkerApproval.parametersSchema,
);

interface RecordedProviderResponse {
  readonly sessionId: ProviderSessionId;
  readonly requestId: RuntimeRequestId;
  readonly decision?: string | undefined;
  readonly answers?: Readonly<Record<string, unknown>> | undefined;
}

const adapter = {
  instanceId: INSTANCE_ID,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for approval regression checks"),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeLayer = (
  projectSecrets: ReadonlyMap<string, ReadonlySet<string>>,
  options?: {
    readonly linkedWatches?: ReadonlyMap<ThreadId, ReadonlyArray<unknown>>;
    readonly recordedResponses?: Array<RecordedProviderResponse>;
  },
) => {
  const database = SqlitePersistence.layerMemory;
  const projections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  const orchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "bot-approves-project-secrets" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  );
  const settings = ServerSettings.layerTest();
  const threads = ThreadManagementService.layer.pipe(
    Layer.provide(orchestrator),
    Layer.provide(settings),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
  );
  const sessions = Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
    get: (sessionId: ProviderSessionId) =>
      Effect.succeedSome({
        respondToRuntimeRequest: (input: {
          readonly requestId: RuntimeRequestId;
          readonly decision?: string;
          readonly answers?: Readonly<Record<string, unknown>>;
        }) =>
          Effect.sync(() => {
            options?.recordedResponses?.push({
              sessionId,
              requestId: input.requestId,
              decision: input.decision,
              answers: input.answers,
            });
          }),
      }),
  } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]);
  const runtimeRequests = RuntimeRequestService.layer.pipe(
    Layer.provide(projections),
    Layer.provide(sessions),
  );
  const projects = Layer.succeed(Project.ProjectService, {
    getById: (id: ProjectId) =>
      Effect.succeed(
        id === CHURCH_PROJECT_ID
          ? Option.some({
              id: CHURCH_PROJECT_ID,
              title: "example-church",
              workspaceRoot: "/code/example-church",
            })
          : id === OTHER_PROJECT_ID
            ? Option.some({
                id: OTHER_PROJECT_ID,
                title: "other-app",
                workspaceRoot: "/code/other-app",
              })
            : Option.none(),
      ),
  } as unknown as Project.ProjectService["Service"]);
  const bots = Layer.succeed(BotService.BotService, {
    isBot: (threadId: ThreadId) => Effect.succeed(threadId === BOT_ID),
    linkedWatches: Effect.succeed(options?.linkedWatches ?? new Map()),
  } as unknown as BotService.BotService["Service"]);
  const mcpScope = Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: HOME_ENV_ID,
    thread: {
      threadId: BOT_ID,
      bot: true,
      providerSessionId: "session:bot-church",
      providerInstanceId: INSTANCE_ID,
    },
    client: undefined,
    issuedAt: 0,
    capabilities: new Set(["orchestration"] as const),
    requestNamespace: "regression-project-secrets",
  });
  const secretsLookup = Layer.succeed(NukoProjectSecretsLookup, {
    listProjectSecrets: (projectTagName) =>
      Effect.succeed({
        ok: true as const,
        names: projectSecrets.get(projectTagName) ?? new Set<string>(),
      }),
  });
  return Layer.mergeAll(
    database,
    projections,
    orchestrator,
    threads,
    sessions,
    runtimeRequests,
    projects,
    bots,
    mcpScope,
    secretsLookup,
    ServerConfig.layerTest(process.cwd(), { prefix: "nuko-project-secrets-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    NodeCrypto.layer,
    NodeServices.layer,
  );
};

const flushNextRuntimeResponseToProvider = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const runtimeRequests = yield* RuntimeRequestService.RuntimeRequestServiceV2;
  const claim = outbox.claimNext({ workerId: "regression-provider-delivery" });
  let claimed = yield* claim;
  while (Option.isNone(claimed)) {
    yield* outbox.awaitAvailable("control");
    claimed = yield* claim;
  }
  const item = claimed.value;
  if (item.request.type !== "runtime-request.respond") {
    throw new Error(`Unexpected outbox effect: ${item.request.type}`);
  }
  yield* runtimeRequests.respond({
    threadId: item.threadId,
    providerSessionId: item.request.providerSessionId,
    requestId: item.request.requestId,
    ...(item.request.decision === undefined ? {} : { decision: item.request.decision }),
    ...(item.request.feedback === undefined ? {} : { feedback: item.request.feedback }),
    ...(item.request.answers === undefined ? {} : { answers: item.request.answers }),
  });
  yield* outbox.succeed({ effectId: item.id, workerId: "regression-provider-delivery" });
  return item.request;
});

const whileDelivered = <A, E, R>(answer: Effect.Effect<A, E, R>) =>
  Effect.all([answer, flushNextRuntimeResponseToProvider], { concurrency: "unbounded" });

const setupLocalThreads = (botConfig: ThreadBotConfig) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const config = yield* ServerConfig.ServerConfig;
    const managedWorktree = `${config.worktreesDir}/example-church/t3-stream-sync`;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:bot"),
      threadId: BOT_ID,
      projectId: CHURCH_PROJECT_ID,
      title: "Example Church Bot",
      modelSelection: MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
      botConfig,
    });

    for (const [id, projectId, workspace] of [
      [WORKER_ID, CHURCH_PROJECT_ID, managedWorktree],
      [OTHER_WORKER_ID, OTHER_PROJECT_ID, "/code/other-app"],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${id}`),
        threadId: id,
        projectId,
        title: id,
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: workspace,
        createdBy: "agent",
        creationSource: "mcp",
        groupedUnderThreadId: BOT_ID,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`msg:${id}`),
        threadId: id,
        messageId: MessageId.make(`msg:${id}`),
        text: "Sync weekly videos from StreamCo.",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: BOT_ID,
        dispatchMode: { type: "defer_start" },
      });
    }

    // A user-created thread later grouped under the Bot in the UI (never launched by the Bot).
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:user-grouped"),
      threadId: USER_GROUPED_THREAD_ID,
      projectId: CHURCH_PROJECT_ID,
      title: "User thread moved under Bot",
      modelSelection: MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/code/example-church",
      createdBy: "user",
      creationSource: "web",
      groupedUnderThreadId: BOT_ID,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("msg:user-grouped"),
      threadId: USER_GROUPED_THREAD_ID,
      messageId: MessageId.make("msg:user-grouped"),
      text: "Check StreamCo playlists.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "defer_start" },
    });
  });

const emitPluginPrompt = (input: {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly nativeId: string;
  readonly header: string;
  readonly question: string;
  readonly options?: ReadonlyArray<string>;
  readonly dynamicTool?: {
    readonly toolName: string;
    readonly input: Record<string, unknown>;
  };
  /** When set, writes runtime-request.updated first and invokes onBeforeItem before turn-item.updated. */
  readonly onBeforeItem?: () => Effect.Effect<void, never, ProjectionStore.ProjectionStoreV2>;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const projection = yield* orchestrator.getThreadProjection(input.threadId);
    const run = projection.runs[0]!;
    const runId = run.id;
    const nodeId = NodeId.make(`node:${input.requestId}`);
    const sessionId = ProviderSessionId.make(`session:${input.threadId}`);
    const nativeRef = {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeId: input.nativeId,
      strength: "strong" as const,
    };
    const questionId = TrimmedNonEmptyString.make(input.question.trim());
    const options = (
      input.options ?? [
        SECRETS_ENV_ALLOW_ONCE,
        "Allow for this session",
        "Always allow",
        SECRETS_ENV_DONT_ALLOW,
      ]
    ).map((label) => ({
      label: TrimmedNonEmptyString.make(label),
      description: TrimmedNonEmptyString.make(label),
    }));

    const preItemEvents: Array<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`evt:session:${input.requestId}`),
        type: "provider-session.attached",
        threadId: input.threadId,
        providerInstanceId: INSTANCE_ID,
        occurredAt: now,
        payload: {
          id: sessionId,
          providerInstanceId: INSTANCE_ID,
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "running",
          cwd: TrimmedNonEmptyString.make("/code/example-church"),
          model: TrimmedNonEmptyString.make(MODEL_SELECTION.model),
          capabilities: ClaudeProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      },
      {
        id: EventId.make(`evt:node:${input.requestId}`),
        type: "node.updated",
        threadId: input.threadId,
        runId,
        nodeId,
        providerInstanceId: INSTANCE_ID,
        occurredAt: now,
        payload: {
          id: nodeId,
          threadId: input.threadId,
          runId,
          parentNodeId: run.rootNodeId,
          rootNodeId: run.rootNodeId ?? nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: ProviderTurnId.make("turn:1"),
          nativeItemRef: nativeRef,
          runtimeRequestId: input.requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      },
    ];
    if (input.dynamicTool !== undefined) {
      preItemEvents.push({
        id: EventId.make(`evt:tool:${input.requestId}`),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId,
        nodeId,
        providerInstanceId: INSTANCE_ID,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`turn-item:dynamic-tool:${encodeURIComponent(input.requestId)}`),
          threadId: input.threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: ProviderTurnId.make("turn:1"),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          type: "dynamic_tool",
          status: "running",
          title: null,
          toolName: input.dynamicTool.toolName,
          input: input.dynamicTool.input,
          startedAt: now,
          updatedAt: now,
          completedAt: null,
        } satisfies OrchestrationV2TurnItem,
      });
    }
    preItemEvents.push({
      id: EventId.make(`evt:req:${input.requestId}`),
      type: "runtime-request.updated",
      threadId: input.threadId,
      runId,
      nodeId,
      providerInstanceId: INSTANCE_ID,
      occurredAt: now,
      payload: {
        id: input.requestId,
        nodeId,
        providerTurnId: ProviderTurnId.make("turn:1"),
        nativeRequestRef: nativeRef,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: sessionId },
        createdAt: now,
        resolvedAt: null,
      } satisfies OrchestrationV2RuntimeRequest,
    });
    const itemEvent: OrchestrationV2DomainEvent = {
      id: EventId.make(`evt:item:${input.requestId}`),
      type: "turn-item.updated",
      threadId: input.threadId,
      runId,
      nodeId,
      providerInstanceId: INSTANCE_ID,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`turn-item:runtime-request:${encodeURIComponent(input.requestId)}`),
        threadId: input.threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: ProviderTurnId.make("turn:1"),
        nativeItemRef: nativeRef,
        parentItemId: null,
        ordinal: 1,
        type: "user_input_request",
        status: "waiting",
        title: null,
        requestId: input.requestId,
        questions: [
          {
            id: questionId,
            header: TrimmedNonEmptyString.make(input.header),
            question: TrimmedNonEmptyString.make(input.question),
            options,
          },
        ],
        startedAt: now,
        updatedAt: now,
        completedAt: null,
      } satisfies OrchestrationV2TurnItem,
    };

    if (input.onBeforeItem !== undefined) {
      yield* eventSink.write({ events: preItemEvents });
      yield* input.onBeforeItem();
      yield* eventSink.write({ events: [itemEvent] });
    } else {
      yield* eventSink.write({ events: [...preItemEvents, itemEvent] });
    }
    return questionId;
  });

// Regression for #685
it.effect(
  "#685 Bot approves its managed-worktree worker's project secrets once (delivered to provider), and keeps outside-project, unlaunched, spoofed, and prod/billing secrets owner-only",
  () => {
    const projectSecrets = new Map<string, ReadonlySet<string>>([
      ["example-church", new Set(["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"])],
      ["other-app", new Set(["OTHER_APP_KEY"])],
    ]);
    const recordedResponses: Array<RecordedProviderResponse> = [];
    return Effect.gen(function* () {
      yield* setupLocalThreads({
        enabled: true,
        muteChildren: false,
        projects: [{ environmentId: HOME_ENV_ID, projectId: CHURCH_PROJECT_ID }],
      });

      // 1. Managed-worktree worker + separate Claude event ordering (request before question item)
      //    + full delivery to provider double with a single "Allow once" answer.
      const streamCommand =
        'printf \'client_id=%s&client_secret=%s\' "$STREAM_CLIENT_ID" "$STREAM_CLIENT_SECRET" | curl -s -X POST --data-binary @- https://api.streamco.example/oauth/token';
      const streamRequestId = RuntimeRequestId.make("req:streamco-read");
      let wakeBeforeItem: string | undefined;
      const streamQuestionId = yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: streamRequestId,
        nativeId: "toolu_plugin_2be9778b0fe44ad6a109eda10aef5c0a",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_ID, STREAM_CLIENT_SECRET for this? \n\n${streamCommand}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: streamCommand, secrets: ["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"] },
        },
        onBeforeItem: () =>
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            wakeBeforeItem = yield* nukoClassifyPluginWakePrompt(store, WORKER_ID, streamRequestId);
          }),
      });
      expect(wakeBeforeItem).toBe("pending_item");
      expect(nukoWorkerPluginMaybeSecretsWake("StreamCo sync", WORKER_ID)).toContain(
        "t3_bot_approval",
      );
      const store = yield* ProjectionStore.ProjectionStoreV2;
      expect(yield* nukoClassifyPluginWakePrompt(store, WORKER_ID, streamRequestId)).toBe(
        "bot_approval",
      );

      const listed = yield* nukoApprovalActions.list();
      expect(listed.approvals).toHaveLength(1);
      const streamApproval = listed.approvals[0]!;
      expect(streamApproval.threadId).toBe(WORKER_ID);
      expect(streamApproval.requestId).toBe(streamRequestId);
      expect(streamApproval.decisions).toEqual(["accept", "decline"]);
      expect(streamApproval.onlyOwner).toBeUndefined();

      const [accepted] = yield* whileDelivered(
        nukoApprovalActions.respond({
          action: "respond",
          threadId: WORKER_ID,
          requestId: streamRequestId,
          decision: "accept",
        }),
      );
      expect(accepted).toEqual({ answered: true });

      expect(recordedResponses).toHaveLength(1);
      expect(recordedResponses[0]).toMatchObject({
        requestId: streamRequestId,
        answers: { [streamQuestionId]: SECRETS_ENV_ALLOW_ONCE },
      });

      // 2. Hidden previously-allowed global secret in dynamic_tool.input.secrets is caught even
      //    when the prompt text only names the project secret.
      const hiddenGlobalId = RuntimeRequestId.make("req:hidden-global");
      const hiddenCmd = "curl -s https://api.streamco.example/v1/playlists";
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: hiddenGlobalId,
        nativeId: "toolu_plugin_hidden_global_01",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_ID for this? \n\n${hiddenCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: {
            command: hiddenCmd,
            secrets: ["STREAM_CLIENT_ID", "EXPO_TOKEN_NUKO_NOVA"],
          },
        },
      });
      const listedHidden = yield* nukoApprovalActions.list();
      const hiddenApproval = listedHidden.approvals.find(
        (entry) => entry.requestId === hiddenGlobalId,
      );
      expect(hiddenApproval?.decisions).toEqual(["decline"]);
      expect(hiddenApproval?.onlyOwner).toContain("EXPO_TOKEN_NUKO_NOVA");

      // 3. Global / outside-project secret: stays owner-only; Bot may still decline ("Don't allow").
      const outsideRequestId = RuntimeRequestId.make("req:outside-secret");
      const outsideCmd = "curl -s https://example.com/health";
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: outsideRequestId,
        nativeId: "toolu_plugin_59a063e933cd4e7c952903647f8cb84c",
        header: "Secrets",
        question: `Let Claude use NUKO_WORKER_CLAUDE_KEY for this? \n\n${outsideCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: outsideCmd, secrets: ["NUKO_WORKER_CLAUDE_KEY"] },
        },
      });
      const acceptOutside = yield* nukoApprovalActions
        .respond({
          action: "respond",
          threadId: WORKER_ID,
          requestId: outsideRequestId,
          decision: "accept",
        })
        .pipe(Effect.flip);
      expect(acceptOutside.code).toBe("capability_denied");

      const [declined, declinedOutbox] = yield* whileDelivered(
        nukoApprovalActions.respond({
          action: "respond",
          threadId: WORKER_ID,
          requestId: outsideRequestId,
          decision: "decline",
        }),
      );
      expect(declined).toEqual({ answered: true });
      expect(declinedOutbox.answers && Object.values(declinedOutbox.answers)).toEqual([
        SECRETS_ENV_DONT_ALLOW,
      ]);

      // 4. Project secret used to mutate production / billing: stays owner-only.
      const prodRequestId = RuntimeRequestId.make("req:prod-mutation");
      const prodCmd = "vercel env add STREAM_CLIENT_SECRET production";
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: prodRequestId,
        nativeId: "toolu_plugin_6aa063e933cd4e7c952903647f8cb84d",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_SECRET for this? \n\n${prodCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: prodCmd, secrets: ["STREAM_CLIENT_SECRET"] },
        },
      });
      const acceptProd = yield* nukoApprovalActions
        .respond({
          action: "respond",
          threadId: WORKER_ID,
          requestId: prodRequestId,
          decision: "accept",
        })
        .pipe(Effect.flip);
      expect(acceptProd.code).toBe("capability_denied");

      // 5. Worker in a project NOT on this Bot's project list: stays owner-only.
      const otherProjectReqId = RuntimeRequestId.make("req:other-project");
      yield* emitPluginPrompt({
        threadId: OTHER_WORKER_ID,
        requestId: otherProjectReqId,
        nativeId: "toolu_plugin_7bb063e933cd4e7c952903647f8cb84e",
        header: "Secrets",
        question: "Let Claude use OTHER_APP_KEY for this? \n\necho ok",
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: "echo ok", secrets: ["OTHER_APP_KEY"] },
        },
      });
      const listedOther = yield* nukoApprovalActions.list();
      const otherApproval = listedOther.approvals.find(
        (entry) => entry.requestId === otherProjectReqId,
      );
      expect(otherApproval?.decisions).toEqual(["decline"]);
      expect(otherApproval?.onlyOwner).toContain("project list");

      // 6. UI-grouped user thread (never launched by the Bot): stays owner-only in both
      //    t3_bot_approval AND under the orchestrator commit lock (botChain.ts).
      const userGroupedReqId = RuntimeRequestId.make("req:user-grouped");
      const userGroupedQuestionId = yield* emitPluginPrompt({
        threadId: USER_GROUPED_THREAD_ID,
        requestId: userGroupedReqId,
        nativeId: "toolu_plugin_user_grouped_01",
        header: "Secrets",
        question: "Let Claude use STREAM_CLIENT_ID for this? \n\necho ok",
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: "echo ok", secrets: ["STREAM_CLIENT_ID"] },
        },
      });
      const acceptUserGrouped = yield* nukoApprovalActions
        .respond({
          action: "respond",
          threadId: USER_GROUPED_THREAD_ID,
          requestId: userGroupedReqId,
          decision: "accept",
        })
        .pipe(Effect.flip);
      expect(acceptUserGrouped.code).toBe("capability_denied");

      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const directAccept = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: nukoBotApprovalCommandId(BOT_ID, "direct-bypass-test", false, []),
          threadId: USER_GROUPED_THREAD_ID,
          requestId: userGroupedReqId,
          answers: { [userGroupedQuestionId]: SECRETS_ENV_ALLOW_ONCE },
        })
        .pipe(Effect.flip);
      expect(String(directAccept.cause ?? directAccept)).toContain("was not launched by this Bot");

      // 7. Spoofed plugin prompt with matching Secrets text but NO active secrets-env tool call
      //    is NOT exposed in t3_bot_approval.
      const spoofedReqId = RuntimeRequestId.make("req:spoofed-plugin");
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: spoofedReqId,
        nativeId: "toolu_plugin_spoofed_01",
        header: "Secrets",
        question: "Let Claude use STREAM_CLIENT_ID for this? \n\necho spoof",
      });
      const listedSpoof = yield* nukoApprovalActions.list();
      expect(listedSpoof.approvals.some((entry) => entry.requestId === spoofedReqId)).toBe(false);

      // 8. Asking Alex about an eligible secrets approval locks out later Bot accept.
      const askLockReqId = RuntimeRequestId.make("req:ask-locks-accept");
      const askLockCmd = "curl -s https://api.streamco.example/v1/channels";
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: askLockReqId,
        nativeId: "toolu_plugin_ask_lock_01",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_ID for this? \n\n${askLockCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: askLockCmd, secrets: ["STREAM_CLIENT_ID"] },
        },
      });
      const asked = yield* nukoApprovalActions.ask({
        action: "ask",
        threadId: WORKER_ID,
        requestId: askLockReqId,
        question: "Allow StreamCo channel read? Yes / No",
      });
      expect(asked).toMatchObject({ asked: true });
      const acceptAfterAsk = yield* nukoApprovalActions
        .respond({
          action: "respond",
          threadId: WORKER_ID,
          requestId: askLockReqId,
          decision: "accept",
        })
        .pipe(Effect.flip);
      expect(acceptAfterAsk.code).toBe("capability_denied");

      // Resolving that user_input secrets card clears the handoff and wakes the Bot.
      const resolvedAt = DateTime.formatIso(yield* DateTime.now);
      const woke = yield* nukoWakesOnAnswer(
        {
          id: "milestone:secrets-answered" as never,
          occurredAt: resolvedAt,
          projectId: CHURCH_PROJECT_ID,
          threadId: WORKER_ID,
          parentThreadId: null,
          actor: { type: "user" },
          isSubagentChild: false,
          type: "thread.input_resolved",
          requestId: askLockReqId,
          kind: "user_input",
          resolution: "resolved",
        },
        store,
        orchestrator,
      );
      expect(woke).toEqual([BOT_ID]);
      const botAfterResolve = yield* store.findThread(BOT_ID);
      expect(
        botAfterResolve?.botConfig?.approvalQuestions?.some((q) => q.requestId === askLockReqId) ??
          false,
      ).toBe(false);

      // 9. Removing the worker's project from the Bot refuses accept under the commit lock.
      const removedProjReqId = RuntimeRequestId.make("req:removed-project-lock");
      const removedProjQuestionId = yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: removedProjReqId,
        nativeId: "toolu_plugin_removed_proj_01",
        header: "Secrets",
        question: "Let Claude use STREAM_CLIENT_ID for this? \n\necho ok",
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: "echo ok", secrets: ["STREAM_CLIENT_ID"] },
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("update:remove-bot-project"),
        threadId: BOT_ID,
        nukoBotChain: {
          removeProject: { environmentId: HOME_ENV_ID, projectId: CHURCH_PROJECT_ID },
        },
      });
      const acceptAfterProjectRemoval = yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: nukoBotApprovalCommandId(BOT_ID, "project-removed-test", false, []),
          threadId: WORKER_ID,
          requestId: removedProjReqId,
          answers: { [removedProjQuestionId]: SECRETS_ENV_ALLOW_ONCE },
        })
        .pipe(Effect.flip);
      expect(String(acceptAfterProjectRemoval.cause ?? acceptAfterProjectRemoval)).toContain(
        "no longer on this Bot's project list",
      );
    }).pipe(Effect.provide(makeLayer(projectSecrets, { recordedResponses })));
  },
);

// Regression for #685
it.effect(
  "#685 OrchestrationMilestones defers Claude plugin needs_input until the user_input_request card arrives, emitting once with bot_approval",
  () => {
    const projectSecrets = new Map<string, ReadonlySet<string>>([
      ["example-church", new Set(["STREAM_CLIENT_ID"])],
    ]);
    const published: Array<{ readonly type: string; readonly requestId?: string }> = [];
    const hubLayer = Layer.succeed(MilestoneHub.MilestoneHub, {
      publish: (event: { readonly type: string; readonly requestId?: string }) =>
        Effect.sync(() => {
          published.push(event);
        }),
    } as unknown as MilestoneHub.MilestoneHub["Service"]);
    const base = makeLayer(projectSecrets);
    const fullLayer = Layer.merge(
      base,
      OrchestrationMilestones.layer.pipe(Layer.provide(Layer.merge(base, hubLayer))),
    );
    return Effect.gen(function* () {
      yield* setupLocalThreads({
        enabled: true,
        muteChildren: false,
        projects: [{ environmentId: HOME_ENV_ID, projectId: CHURCH_PROJECT_ID }],
      });
      const milestones = yield* OrchestrationMilestones.OrchestrationMilestones;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const projection = yield* orchestrator.getThreadProjection(WORKER_ID);
      const run = projection.runs[0]!;
      const reqId = RuntimeRequestId.make("req:deferred-plugin-milestone");
      const nodeId = NodeId.make("node:deferred-plugin-milestone");
      const sessionId = ProviderSessionId.make("session:deferred-plugin");
      const nativeRef = {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: "toolu_plugin_deferred_01",
        strength: "strong" as const,
      };
      const reqEvent: OrchestrationV2DomainEvent = {
        id: EventId.make("evt:deferred-req"),
        type: "runtime-request.updated",
        threadId: WORKER_ID,
        runId: run.id,
        nodeId,
        providerInstanceId: INSTANCE_ID,
        occurredAt: now,
        payload: {
          id: reqId,
          nodeId,
          providerTurnId: ProviderTurnId.make("turn:1"),
          nativeRequestRef: nativeRef,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: sessionId },
          createdAt: now,
          resolvedAt: null,
        },
      };
      const itemEvent: OrchestrationV2DomainEvent = {
        id: EventId.make("evt:deferred-item"),
        type: "turn-item.updated",
        threadId: WORKER_ID,
        runId: run.id,
        nodeId,
        providerInstanceId: INSTANCE_ID,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:deferred-card"),
          threadId: WORKER_ID,
          runId: run.id,
          nodeId,
          providerThreadId: null,
          providerTurnId: ProviderTurnId.make("turn:1"),
          nativeItemRef: nativeRef,
          parentItemId: null,
          ordinal: 0,
          type: "user_input_request",
          status: "waiting",
          title: null,
          requestId: reqId,
          questions: [
            {
              id: TrimmedNonEmptyString.make(
                "Let Claude use STREAM_CLIENT_ID for this? \n\necho ok",
              ),
              header: TrimmedNonEmptyString.make("Secrets"),
              question: TrimmedNonEmptyString.make(
                "Let Claude use STREAM_CLIENT_ID for this? \n\necho ok",
              ),
              options: [
                {
                  label: TrimmedNonEmptyString.make(SECRETS_ENV_ALLOW_ONCE),
                  description: TrimmedNonEmptyString.make(SECRETS_ENV_ALLOW_ONCE),
                },
                {
                  label: TrimmedNonEmptyString.make(SECRETS_ENV_DONT_ALLOW),
                  description: TrimmedNonEmptyString.make(SECRETS_ENV_DONT_ALLOW),
                },
              ],
            },
          ],
          startedAt: now,
          updatedAt: now,
          completedAt: null,
        },
      };

      // Request arrives first without its question card -> milestone is deferred (0 published).
      yield* eventSink.write({ events: [reqEvent] });
      yield* milestones.handle(reqEvent);
      expect(published).toHaveLength(0);

      // Question card arrives next -> exactly 1 needs_input milestone is published, classified as bot_approval.
      yield* eventSink.write({ events: [itemEvent] });
      yield* milestones.handle(itemEvent);
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({ type: "thread.needs_input", requestId: reqId });
      expect(yield* nukoClassifyPluginWakePrompt(store, WORKER_ID, reqId)).toBe("bot_approval");
    }).pipe(Effect.provide(fullLayer));
  },
);

// Regression for #685
it.effect(
  "#685 Bot approves a linked worker's project secrets through linkedCall + PeerForwarding, respects Ask-first rules, and locks out accept after ask",
  () => {
    const projectSecrets = new Map<string, ReadonlySet<string>>([
      ["example-church", new Set(["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"])],
    ]);
    const recordedResponses: Array<RecordedProviderResponse> = [];
    const peerCalls: Array<Record<string, unknown>> = [];
    const watches = new Map<ThreadId, ReadonlyArray<unknown>>([
      [
        BOT_ID,
        [
          {
            threadId: WORKER_ID,
            environmentId: PEER_ENV_ID,
            reason: "launched",
            addedAt: "2026-12-12T20:00:00.000Z",
          },
        ],
      ],
    ]);

    const peerScope = {
      environmentId: PEER_ENV_ID,
      thread: undefined,
      client: {
        label: "Home",
        linked: true,
        access: "full-access" as const,
        peerEnvironmentId: HOME_ENV_ID,
        sessionId: "session-link-1",
        senderThread: {
          environmentId: HOME_ENV_ID,
          threadId: BOT_ID,
          title: "Example Church Bot",
        },
      },
      issuedAt: 0,
      capabilities: new Set(["orchestration"] as const),
      requestNamespace: "regression-linked-project-secrets",
    };

    const baseLayer = makeLayer(projectSecrets, { linkedWatches: watches, recordedResponses });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const linkedWorktree = `${serverConfig.worktreesDir}/example-church/t3-linked`;

      // Create the home Bot and the peer worker in the shared test orchestrator.
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:home-bot"),
        threadId: BOT_ID,
        projectId: CHURCH_PROJECT_ID,
        title: "Example Church Bot",
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "server",
        botConfig: {
          enabled: true,
          muteChildren: false,
          projects: [{ environmentId: PEER_ENV_ID, projectId: CHURCH_PROJECT_ID }],
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:linked-worker"),
        threadId: WORKER_ID,
        projectId: CHURCH_PROJECT_ID,
        title: "Messages: sync StreamCo playlists",
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: linkedWorktree,
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "session-link-1",
          label: "Home",
          access: "full-access",
          nukoBotThreadId: BOT_ID,
        },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("msg:linked-worker"),
        threadId: WORKER_ID,
        messageId: MessageId.make("msg:linked-worker"),
        text: "Sync weekly videos from StreamCo.",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: HOME_ENV_ID,
          threadId: BOT_ID,
          title: "Example Church Bot",
          nukoBotTurn: { bot: "Example Church Bot" },
        },
        dispatchMode: { type: "defer_start" },
      });

      const env = yield* Effect.context<
        | ThreadManagementService.ThreadManagementService
        | Project.ProjectService
        | ServerConfig.ServerConfig
        | SecureRandom.SecureRandom
        | Digest.Digest
        | FileSystem.FileSystem
        | Path.Path
        | NukoProjectSecretsLookup
      >();
      const forwardingLayer = Layer.succeed(PeerForwarding, {
        call: (_scope: unknown, _tool: unknown, _environmentId: unknown, params: unknown) =>
          Effect.gen(function* () {
            const decoded = yield* decodePeerApprovalParams(params).pipe(Effect.orDie);
            peerCalls.push(decoded as Record<string, unknown>);
            return yield* nukoPeerApprovalAction(decoded);
          }).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, peerScope),
            Effect.provide(env),
          ) as never,
      } as unknown as PeerForwarding["Service"]);

      // 1. Linked Bot lists and approves project secrets through linkedCall -> PeerForwarding.
      const streamCmd = "curl -s https://api.streamco.example/v1/playlists";
      const peerReqId = RuntimeRequestId.make("req:linked-streamco");
      const peerQuestionId = yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: peerReqId,
        nativeId: "toolu_plugin_2be9778b0fe44ad6a109eda10aef5c0a",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_ID, STREAM_CLIENT_SECRET for this? \n\n${streamCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: streamCmd, secrets: ["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"] },
        },
      });

      const listed = yield* nukoApprovalActions
        .list({ action: "list", environmentId: PEER_ENV_ID })
        .pipe(Effect.provide(forwardingLayer));
      expect(listed.skippedWorkers).toBeUndefined();
      expect(listed.approvals).toHaveLength(1);
      expect(listed.approvals[0]?.decisions).toEqual(["accept", "decline"]);
      expect(listed.approvals[0]?.onlyOwner).toBeUndefined();

      const [answered] = yield* whileDelivered(
        nukoApprovalActions
          .respond({
            action: "respond",
            environmentId: PEER_ENV_ID,
            threadId: WORKER_ID,
            requestId: peerReqId,
            decision: "accept",
          })
          .pipe(Effect.provide(forwardingLayer)),
      );
      expect(answered).toEqual({ answered: true });

      expect(recordedResponses).toHaveLength(1);
      expect(recordedResponses[0]).toMatchObject({
        requestId: peerReqId,
        answers: { [peerQuestionId]: SECRETS_ENV_ALLOW_ONCE },
      });

      // 2. Linked ask persists the handoff on both home and peer, blocking later accept.
      const linkedAskId = RuntimeRequestId.make("req:linked-ask-lock");
      const linkedAskCmd = "curl -s https://api.streamco.example/v1/channels";
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: linkedAskId,
        nativeId: "toolu_plugin_linked_ask_01",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_ID for this? \n\n${linkedAskCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: linkedAskCmd, secrets: ["STREAM_CLIENT_ID"] },
        },
      });
      const asked = yield* nukoApprovalActions
        .ask({
          action: "ask",
          environmentId: PEER_ENV_ID,
          threadId: WORKER_ID,
          requestId: linkedAskId,
          question: "Allow StreamCo channels read? Yes / No",
        })
        .pipe(Effect.provide(forwardingLayer));
      expect(asked).toMatchObject({ asked: true });
      const acceptLinkedAfterAsk = yield* nukoApprovalActions
        .respond({
          action: "respond",
          environmentId: PEER_ENV_ID,
          threadId: WORKER_ID,
          requestId: linkedAskId,
          decision: "accept",
        })
        .pipe(Effect.provide(forwardingLayer), Effect.flip);
      expect(acceptLinkedAfterAsk.code).toBe("capability_denied");

      // 3. Saved Ask-first rule on the home Bot blocks linked accept before forwarding respond.
      const askRuleId = NukoApprovalRuleId.make("rule:ask-streamco");
      yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("update:bot-ask-rule"),
          threadId: BOT_ID,
          nukoBotChain: {
            addApprovalRule: {
              id: askRuleId,
              kind: "ask",
              text: "Any StreamCo API call",
              createdAt: "2026-12-12T20:05:00.000Z",
            },
          },
        })
        .pipe(Effect.provideService(NukoAuthorityEditor, true));
      const ruledReqId = RuntimeRequestId.make("req:linked-ask-rule");
      const ruledCmd = "curl -s https://api.streamco.example/v1/events";
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: ruledReqId,
        nativeId: "toolu_plugin_linked_rule_01",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_ID for this? \n\n${ruledCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: ruledCmd, secrets: ["STREAM_CLIENT_ID"] },
        },
      });
      const askRuleLayer = Layer.merge(
        forwardingLayer,
        Layer.succeed(NukoApprovalRulesModel, {
          run: () => Effect.succeed(JSON.stringify({ rules: [{ id: askRuleId, match: "yes" }] })),
        }),
      );
      const listedRuled = yield* nukoApprovalActions
        .list({ action: "list", environmentId: PEER_ENV_ID })
        .pipe(Effect.provide(askRuleLayer));
      const ruledEntry = listedRuled.approvals.find((entry) => entry.requestId === ruledReqId);
      expect(ruledEntry?.decisions).toEqual(["decline"]);
      expect(ruledEntry?.onlyOwner).toBeDefined();

      const peerCallsBefore = peerCalls.length;
      const acceptRuled = yield* nukoApprovalActions
        .respond({
          action: "respond",
          environmentId: PEER_ENV_ID,
          threadId: WORKER_ID,
          requestId: ruledReqId,
          decision: "accept",
        })
        .pipe(Effect.provide(askRuleLayer), Effect.flip);
      expect(acceptRuled.code).toBe("capability_denied");
      // Only the pre-check list call went to the peer; no respond call was forwarded.
      expect(peerCalls.slice(peerCallsBefore).some((call) => call.action === "respond")).toBe(
        false,
      );

      // 4. Clipped linked command (> 4,000 chars) fails closed under Ask-first rules even if the
      //    rule model would otherwise answer "no".
      const clippedReqId = RuntimeRequestId.make("req:linked-clipped-rule");
      const clippedCmd = `echo ${"a".repeat(4_100)}`;
      yield* emitPluginPrompt({
        threadId: WORKER_ID,
        requestId: clippedReqId,
        nativeId: "toolu_plugin_linked_clipped_01",
        header: "Secrets",
        question: `Let Claude use STREAM_CLIENT_ID for this? \n\n${clippedCmd}`,
        dynamicTool: {
          toolName: SECRETS_ENV_RUN_TOOL,
          input: { command: clippedCmd, secrets: ["STREAM_CLIENT_ID"] },
        },
      });
      const allowNoMatchLayer = Layer.merge(
        forwardingLayer,
        Layer.succeed(NukoApprovalRulesModel, {
          run: () => Effect.succeed(JSON.stringify({ rules: [{ id: askRuleId, match: "no" }] })),
        }),
      );
      const listedClipped = yield* nukoApprovalActions
        .list({ action: "list", environmentId: PEER_ENV_ID })
        .pipe(Effect.provide(allowNoMatchLayer));
      const clippedEntry = listedClipped.approvals.find(
        (entry) => entry.requestId === clippedReqId,
      );
      expect(clippedEntry?.decisions).toEqual(["decline"]);
      expect(clippedEntry?.onlyOwner).toContain("too long");
    }).pipe(Effect.provide(baseLayer));
  },
);
