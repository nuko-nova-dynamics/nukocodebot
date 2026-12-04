import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as IdleCompactionService from "../orchestration-v2/IdleCompactionService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { startNukoIdleCompaction } from "./idleCompactionRecovery.ts";

const minute = 60_000;
const nowMs = Date.parse("2026-11-30T01:09:00.000Z");
const at = (offset: number) => DateTime.makeUnsafe(nowMs + offset);
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Idle compaction tests do not open provider sessions"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "nuko-idle-compaction-recovery" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

const setup = Effect.fn("test.setupIdleCompaction")(function* (
  options: {
    readonly expiresInMs?: number;
    readonly backgroundWork?: boolean;
    readonly bot?: boolean;
    readonly usedTokens?: number;
    readonly mode?: "onReturn" | "beforeCacheExpires";
    readonly id?: string;
  } = {},
) {
  yield* TestClock.setTime(nowMs);
  const threadId = ThreadId.make(options.id ?? "idle");
  const runId = RunId.make(`run:${threadId}`);
  const nodeId = NodeId.make(`node:${threadId}`);
  const messageId = MessageId.make(`message:${threadId}`);
  const providerThreadId = ProviderThreadId.make(`claude:${threadId}`);
  const completedAt = at(-12 * minute);
  const startedAt = at(-13 * minute);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:idle"),
    title: threadId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    ...(options.bot ? { botConfig: { enabled: true, muteChildren: false } } : {}),
  });
  const event = { threadId, runId, driver, occurredAt: completedAt };
  yield* store.apply({
    ...event,
    id: EventId.make(`${threadId}:provider-thread`),
    type: "provider-thread.updated",
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: instanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: options.backgroundWork ? [{ taskId: "bg", kind: "command" }] : [],
      createdAt: startedAt,
      updatedAt: completedAt,
    },
  });
  yield* store.apply({
    ...event,
    id: EventId.make(`${threadId}:run`),
    type: "run.updated",
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: messageId,
      rootNodeId: nodeId,
      activeAttemptId: null,
      status: "completed",
      requestedAt: startedAt,
      startedAt,
      completedAt,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* store.apply({
    ...event,
    id: EventId.make(`${threadId}:message`),
    type: "message.updated",
    payload: {
      id: messageId,
      threadId,
      runId,
      nodeId,
      role: "user",
      text: "Explain this code",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: startedAt,
      updatedAt: startedAt,
    },
  });
  yield* store.apply({
    ...event,
    id: EventId.make(`${threadId}:provider-turn`),
    type: "provider-turn.updated",
    payload: {
      id: ProviderTurnId.make(`turn:${threadId}`),
      providerThreadId,
      nodeId,
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed",
      startedAt,
      completedAt,
      tokenUsage: {
        usedTokens: options.usedTokens ?? 250_000,
        updatedAt: DateTime.formatIso(completedAt),
        promptCacheExpiresAt: DateTime.formatIso(at(options.expiresInMs ?? 10 * minute)),
      },
    },
  });

  const settings = yield* Ref.make<ServerSettings>({
    ...DEFAULT_SERVER_SETTINGS,
    idleCompaction: options.mode ?? "beforeCacheExpires",
  });
  const changes = yield* PubSub.unbounded<ServerSettings>();
  const settingsLayer = Layer.mock(ServerSettingsService)({
    getSettings: Ref.get(settings),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
  return {
    start: IdleCompactionService.make.pipe(
      Effect.flatMap(startNukoIdleCompaction),
      Effect.provide(settingsLayer),
    ),
    changeSettings: (patch: Partial<ServerSettings>) =>
      Ref.updateAndGet(settings, (previous) => ({ ...previous, ...patch })).pipe(
        Effect.flatMap((next) => PubSub.publish(changes, next)),
      ),
    compactions: store
      .getThreadRecords(threadId, ["messages"])
      .pipe(
        Effect.map(({ messages }) => messages.filter((message) => message.text === "/compact")),
      ),
    flushes: store
      .getThreadRecords(threadId, ["messages"])
      .pipe(
        Effect.map(({ messages }) =>
          messages.filter((message) => message.id.startsWith("pre-compact-flush:")),
        ),
      ),
  };
});

it.effect(
  "arms an already idle thread at startup and sends compaction two minutes before expiry",
  () =>
    Effect.gen(function* () {
      const thread = yield* setup();
      yield* thread.start;
      yield* TestClock.adjust(8 * minute - 1);
      assert.lengthOf(yield* thread.compactions, 0);
      yield* TestClock.adjust(1);
      assert.lengthOf(yield* thread.compactions, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { guard: "already expired", expiresInMs: -1 },
  { guard: "background work pending", expiresInMs: minute, backgroundWork: true },
])("leaves an idle thread alone when $guard", (options) =>
  Effect.gen(function* () {
    const thread = yield* setup(options);
    yield* thread.start;
    yield* TestClock.adjust(30_000);
    assert.lengthOf(yield* thread.compactions, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("compacts immediately on restart in the final two minutes and only sends once", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* TestClock.adjust(9 * minute);
    yield* Effect.scoped(thread.start.pipe(Effect.andThen(TestClock.adjust(1))));
    assert.lengthOf(yield* thread.compactions, 1);
    yield* Effect.scoped(thread.start.pipe(Effect.andThen(TestClock.adjust(30_000))));
    assert.lengthOf(yield* thread.compactions, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { idleCompaction: "beforeCacheExpires" },
  {
    providerInstances: {
      [instanceId]: { driver, config: { idleCompaction: "beforeCacheExpires" } },
    },
  },
] satisfies ReadonlyArray<Partial<ServerSettings>>)(
  "arms idle threads when settings change to %j",
  (patch) =>
    Effect.gen(function* () {
      const thread = yield* setup({ mode: "onReturn", expiresInMs: minute });
      yield* thread.start;
      yield* TestClock.adjust(1);
      assert.lengthOf(yield* thread.compactions, 0);
      yield* thread.changeSettings(patch);
      yield* TestClock.adjust(1);
      assert.lengthOf(yield* thread.compactions, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("applies the 100,000 token Bot threshold during recovery", () =>
  Effect.gen(function* () {
    const below = yield* setup({
      id: "below-floor",
      bot: true,
      usedTokens: 99_999,
      expiresInMs: minute,
    });
    const atFloorFlush = yield* setup({
      id: "at-floor-flush",
      bot: true,
      usedTokens: 100_000,
      expiresInMs: minute,
    });
    const atFloorTight = yield* setup({
      id: "at-floor-tight",
      bot: true,
      usedTokens: 100_000,
      expiresInMs: 30_000,
    });
    yield* atFloorFlush.start;
    yield* TestClock.adjust(1);
    assert.lengthOf(yield* below.compactions, 0);
    assert.lengthOf(yield* below.flushes, 0);
    // With >= 45s cache margin, a Bot dispatches its silent pre-compaction flush first.
    assert.lengthOf(yield* atFloorFlush.flushes, 1);
    assert.lengthOf(yield* atFloorFlush.compactions, 0);
    // With < 45s cache margin, a Bot goes straight to /compact while still warm.
    assert.lengthOf(yield* atFloorTight.flushes, 0);
    assert.lengthOf(yield* atFloorTight.compactions, 1);
  }).pipe(Effect.provide(layerTest)),
);
