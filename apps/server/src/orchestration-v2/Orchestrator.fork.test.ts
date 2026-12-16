import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for fork planning"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "orchestrator-fork" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const seedSourceThread = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly messageId: MessageId;
  readonly itemId: TurnItemId;
  readonly lineage?: OrchestrationV2AppThread["lineage"];
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.threadId}`),
      threadId: input.threadId,
      projectId: ProjectId.make("project:fork-authority"),
      title: "Bot worker",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const { thread } = yield* orchestrator.getThreadRecords(input.threadId, []);
    const events = [];
    if (input.lineage !== undefined) {
      events.push({
        id: EventId.make(`lineage:${input.threadId}`),
        type: "thread.metadata-updated" as const,
        threadId: input.threadId,
        occurredAt: now,
        payload: { ...thread, lineage: input.lineage, updatedAt: now },
      });
    }
    const sourceItem: OrchestrationV2TurnItem = {
      id: input.itemId,
      threadId: input.threadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: input.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId: input.messageId,
      inputIntent: "turn_start",
      text: "Use the colors.",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: ThreadId.make("thread:bot"),
      nukoBotTurn: {
        bot: "Nico",
        actsForMe: true,
        personRunId: RunId.make("run:owner"),
        personOnly: true,
        ownerMessage: "Use the Example Church colors.",
      },
    };
    yield* eventSink.write({
      events: [
        ...events,
        {
          id: EventId.make(`session:${input.threadId}`),
          type: "provider-session.attached",
          threadId: input.threadId,
          occurredAt: now,
          payload: {
            id: input.providerSessionId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
        {
          id: EventId.make(`provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          occurredAt: now,
          payload: {
            id: input.providerThreadId,
            driver: adapter.driver,
            providerInstanceId: instanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: adapter.driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`run:${input.threadId}`),
          type: "run.created",
          threadId: input.threadId,
          occurredAt: now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: input.providerThreadId,
            userMessageId: input.messageId,
            rootNodeId: NodeId.make(`node:${input.threadId}`),
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`item:${input.itemId}`),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: sourceItem,
        },
      ],
    });
    yield* projections.getThreadProjection(input.threadId);
  });

const forkAndStart = (input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly runId: RunId;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`fork:${input.targetThreadId}`),
      sourceThreadId: input.sourceThreadId,
      targetThreadId: input.targetThreadId,
      sourcePoint: { type: "run", runId: input.runId },
      createdBy: "user",
      creationSource: "web",
    });
    const started = yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${input.targetThreadId}`),
      threadId: input.targetThreadId,
      messageId: MessageId.make(`message:${input.targetThreadId}`),
      text: "Continue in the fork.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const transfer = started.storedEvents.find(
      (stored) => stored.event.type === "context-transfer.updated",
    );
    const handoff = started.storedEvents.find(
      (stored) => stored.event.type === "context-handoff.updated",
    );
    if (transfer?.event.type !== "context-transfer.updated") {
      throw new Error("expected a context transfer update");
    }
    if (handoff?.event.type !== "context-handoff.updated") {
      throw new Error("expected a context handoff");
    }
    const history =
      handoff.event.payload.history?.messages.map((message) => message.text).join("\n") ?? "";
    return { history, strategy: transfer.event.payload.resolution?.strategy };
  });

it.layer(layerTest)("Orchestrator fork Bot authority", (it) => {
  it.effect("a same-provider native fork falls back to a sanitized portable handoff", () =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make("thread:fork-native-source");
      const targetThreadId = ThreadId.make("thread:fork-native-target");
      const runId = RunId.make("run:fork-native-source");
      yield* seedSourceThread({
        threadId: sourceThreadId,
        runId,
        providerThreadId: ProviderThreadId.make("provider-thread:fork-native-source"),
        providerSessionId: ProviderSessionId.make("provider-session:fork-native-source"),
        messageId: MessageId.make("message:fork-native-source"),
        itemId: TurnItemId.make("item:fork-native-source"),
      });
      const { history, strategy } = yield* forkAndStart({
        sourceThreadId,
        targetThreadId,
        runId,
      });
      assert.equal(strategy, "portable_context");
      assert.include(history, "Use the colors.");
      assert.notInclude(history, "acting for");
      assert.notInclude(history, "in a turn");
      assert.notInclude(history, "Example Church colors");
    }),
  );

  it.effect("a subagent fork falls back to a sanitized portable handoff", () =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make("thread:fork-subagent-source");
      const targetThreadId = ThreadId.make("thread:fork-subagent-target");
      const runId = RunId.make("run:fork-subagent-source");
      yield* seedSourceThread({
        threadId: sourceThreadId,
        runId,
        providerThreadId: ProviderThreadId.make("provider-thread:fork-subagent-source"),
        providerSessionId: ProviderSessionId.make("provider-session:fork-subagent-source"),
        messageId: MessageId.make("message:fork-subagent-source"),
        itemId: TurnItemId.make("item:fork-subagent-source"),
        lineage: {
          parentThreadId: ThreadId.make("thread:bot"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("thread:bot"),
        },
      });
      const { history, strategy } = yield* forkAndStart({
        sourceThreadId,
        targetThreadId,
        runId,
      });
      assert.equal(strategy, "portable_context");
      assert.include(history, "Use the colors.");
      assert.notInclude(history, "acting for");
      assert.notInclude(history, "in a turn");
      assert.notInclude(history, "Example Church colors");
    }),
  );
});
