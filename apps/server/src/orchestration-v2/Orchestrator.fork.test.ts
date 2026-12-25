import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AnswerSender } from "../nuko/questionAnswerPrompt.ts";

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
  readonly sourceItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly extraEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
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
    const sourceItems = input.sourceItems ?? [sourceItem];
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
        ...sourceItems.map((item, index) => ({
          id: EventId.make(`item:${item.id}:${index}`),
          type: "turn-item.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: item,
        })),
        ...(input.extraEvents ?? []),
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
    const history =
      handoff?.event.type === "context-handoff.updated"
        ? (handoff.event.payload.history?.messages.map((message) => message.text).join("\n") ?? "")
        : "";
    return {
      history,
      handedOff: handoff !== undefined,
      status: transfer.event.payload.status,
      strategy: transfer.event.payload.resolution?.strategy,
    };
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

  it.effect("a Bot's live question answer falls back to a sanitized portable handoff", () =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make("thread:fork-answer-source");
      const targetThreadId = ThreadId.make("thread:fork-answer-target");
      const runId = RunId.make("run:fork-answer-source");
      const providerThreadId = ProviderThreadId.make("provider-thread:fork-answer-source");
      const providerSessionId = ProviderSessionId.make("provider-session:fork-answer-source");
      const nodeId = NodeId.make(`node:${sourceThreadId}`);
      const requestId = RuntimeRequestId.make("request:fork-answer-source");
      const questionId = TrimmedNonEmptyString.make("confirm");
      const now = yield* DateTime.now;
      const ownerItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:fork-answer-owner"),
        threadId: sourceThreadId,
        runId,
        nodeId: null,
        providerThreadId,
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
        messageId: MessageId.make("message:fork-answer-owner"),
        inputIntent: "turn_start",
        text: "Use the colors.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      };
      const questionItem: OrchestrationV2TurnItem = {
        id: TurnItemId.make("item:fork-answer-question"),
        threadId: sourceThreadId,
        runId,
        nodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: [
          {
            id: questionId,
            header: TrimmedNonEmptyString.make("Confirm"),
            question: TrimmedNonEmptyString.make("Use the colors for the site?"),
            options: [],
          },
        ],
      };
      const extraEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make(`node:${sourceThreadId}`),
          type: "node.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId: sourceThreadId,
            runId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`request:${sourceThreadId}`),
          type: "runtime-request.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "live", providerSessionId },
            createdAt: now,
            resolvedAt: null,
          },
        },
      ];
      yield* seedSourceThread({
        threadId: sourceThreadId,
        runId,
        providerThreadId,
        providerSessionId,
        messageId: MessageId.make("message:fork-answer-owner"),
        itemId: TurnItemId.make("item:fork-answer-owner"),
        sourceItems: [ownerItem, questionItem],
        extraEvents,
      });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* orchestrator
        .dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond:fork-answer-source"),
          threadId: sourceThreadId,
          requestId,
          answers: { [questionId]: "Yes" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.provideService(AnswerSender, {
            nukoBotTurn: {
              bot: "Nico",
              actsForMe: true,
              personRunId: RunId.make("run:owner"),
              personOnly: true,
              ownerMessage: "Use the Example Church colors.",
            },
            senderThreadId: ThreadId.make("thread:bot"),
          }),
        );
      const { turnItems } = yield* projections.getThreadRecords(sourceThreadId, ["turnItems"]);
      const answerItem = turnItems.find(
        (item) => item.type === "user_message" && item.messageId === `async-answer:${requestId}`,
      );
      assert.equal(answerItem?.type, "user_message");
      if (answerItem?.type === "user_message") {
        assert.equal(answerItem.nukoBotTurn?.actsForMe, true);
      }
      const { history, strategy } = yield* forkAndStart({
        sourceThreadId,
        targetThreadId,
        runId,
      });
      assert.equal(strategy, "portable_context");
      assert.include(history, "Use the colors.");
      assert.include(history, "Use the colors for the site?");
      assert.notInclude(history, "acting for");
      assert.notInclude(history, "in a turn");
      assert.notInclude(history, "Example Church colors");
    }),
  );

  it.effect("a Bot answer stored without provenance still forces a portable handoff", () =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make("thread:fork-legacy-source");
      const targetThreadId = ThreadId.make("thread:fork-legacy-target");
      const runId = RunId.make("run:fork-legacy-source");
      const providerThreadId = ProviderThreadId.make("provider-thread:fork-legacy-source");
      const now = yield* DateTime.now;
      const message = (input: {
        readonly id: string;
        readonly ordinal: number;
        readonly text: string;
        readonly createdBy: "user" | "agent";
        readonly creationSource: "web" | "mcp";
      }): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(`item:${input.id}`),
        threadId: sourceThreadId,
        runId,
        nodeId: null,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: input.ordinal,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId: MessageId.make(input.id),
        inputIntent: "turn_start",
        text: input.text,
        attachments: [],
        createdBy: input.createdBy,
        creationSource: input.creationSource,
      });
      yield* seedSourceThread({
        threadId: sourceThreadId,
        runId,
        providerThreadId,
        providerSessionId: ProviderSessionId.make("provider-session:fork-legacy-source"),
        messageId: MessageId.make("message:fork-legacy-owner"),
        itemId: TurnItemId.make("item:message:fork-legacy-owner"),
        sourceItems: [
          message({
            id: "message:fork-legacy-owner",
            ordinal: 1,
            text: "Use the colors.",
            createdBy: "user",
            creationSource: "web",
          }),
          message({
            id: "async-answer:request:fork-legacy-source",
            ordinal: 2,
            text: "Yes",
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ],
      });
      const { history, strategy } = yield* forkAndStart({ sourceThreadId, targetThreadId, runId });
      assert.equal(strategy, "portable_context");
      assert.include(history, "Use the colors.");
      assert.notInclude(history, "acting for");
    }),
  );

  const personThread = (input: {
    readonly name: string;
    readonly items: ReadonlyArray<{
      readonly text: string;
      readonly createdBy: "user" | "agent";
      readonly creationSource: "web" | "mobile" | "mcp" | "server";
    }>;
  }) =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make(`thread:${input.name}-source`);
      const runId = RunId.make(`run:${input.name}-source`);
      const providerThreadId = ProviderThreadId.make(`provider-thread:${input.name}-source`);
      const now = yield* DateTime.now;
      const sourceItems = input.items.map((item, index): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(`item:message:${input.name}-${index}`),
        threadId: sourceThreadId,
        runId,
        nodeId: null,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index + 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId: MessageId.make(`message:${input.name}-${index}`),
        inputIntent: "turn_start",
        text: item.text,
        attachments: [],
        createdBy: item.createdBy,
        creationSource: item.creationSource,
      }));
      yield* seedSourceThread({
        threadId: sourceThreadId,
        runId,
        providerThreadId,
        providerSessionId: ProviderSessionId.make(`provider-session:${input.name}-source`),
        messageId: MessageId.make(`message:${input.name}-0`),
        itemId: TurnItemId.make(`item:message:${input.name}-0`),
        sourceItems,
      });
      return yield* forkAndStart({
        sourceThreadId,
        targetThreadId: ThreadId.make(`thread:${input.name}-target`),
        runId,
      });
    });

  it.effect("a legacy Bot startup prompt with an authority line forks portably without it", () =>
    Effect.gen(function* () {
      const { history, strategy } = yield* personThread({
        name: "fork-legacy-startup",
        items: [
          {
            text: [
              "You are a new Bot, just started from the user's thread.",
              "[Historical user; user_message; thread=thread:worker; run=run:1]",
              '[T3 Code: Bot "Nico" in T3 thread "thread:bot" sent this message, acting for the user (verified by Nuko).]',
              "",
              "Ship the colors.",
            ].join("\n"),
            createdBy: "user",
            creationSource: "server",
          },
          { text: "Keep going.", createdBy: "user", creationSource: "web" },
        ],
      });
      assert.equal(strategy, "portable_context");
      assert.include(history, "Ship the colors.");
      assert.include(history, "Keep going.");
      assert.notInclude(history, "acting for");
      assert.notInclude(history, "verified by Nuko");
    }),
  );

  it.effect("a thread of only the person's own messages forks natively", () =>
    Effect.gen(function* () {
      const { handedOff, status } = yield* personThread({
        name: "fork-person-only",
        items: [
          { text: "Use the colors.", createdBy: "user", creationSource: "web" },
          { text: "And the logo.", createdBy: "user", creationSource: "mobile" },
        ],
      });
      assert.equal(status, "pending");
      assert.isFalse(handedOff);
    }),
  );
});
