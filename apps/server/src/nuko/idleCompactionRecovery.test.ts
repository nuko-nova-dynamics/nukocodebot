import * as SlowClock from "../../testkit/slowClock.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdleCompactionService from "../orchestration-v2/IdleCompactionService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { nukoPreCompactionFlushText } from "./botCompaction.ts";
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
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Idle compaction tests do not open provider sessions"),
} as ProviderAdapter.ProviderAdapter["Service"];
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
      pendingBackgroundTasks: options.backgroundWork
        ? [{ taskId: "bg", kind: "background_task" }]
        : [],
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
      Effect.provide(
        Layer.mergeAll(
          settingsLayer,
          // These threads run no scheduled tasks.
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            findSettled: () => Effect.succeed(null),
          }),
        ),
      ),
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

/**
 * Forks a wait for the next message the server writes on the thread that `matches`. The service
 * dispatches from its own fiber, so a test waits for the message instead of a scheduler turn.
 */
const forkNextMessage = Effect.fn("test.forkNextMessage")(function* (
  threadId: ThreadId,
  matches: (message: { readonly id: MessageId; readonly text: string }) => boolean,
) {
  const sink = yield* EventSink.EventSinkV2;
  const afterSequence = yield* sink.latestSequence();
  return yield* sink.stream({ threadId, afterSequence, eventType: "message.updated" }).pipe(
    Stream.filter(({ event }) => event.type === "message.updated" && matches(event.payload)),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );
});

/** Forks a wait for the next `/compact` message the server writes on the thread. */
const forkNextCompaction = (threadId: ThreadId) =>
  forkNextMessage(threadId, (message) => message.text === "/compact");

/** Forks a wait for the next pre-compaction flush the server writes on the thread. */
const forkNextFlush = (threadId: ThreadId) =>
  forkNextMessage(threadId, (message) => message.id.startsWith("pre-compact-flush:"));

it.effect(
  "arms eligible idle threads on startup and settings change, skips expired/busy ones, and compacts once",
  () =>
    Effect.gen(function* () {
      const normal = yield* setup({ id: "normal", mode: "onReturn" });
      const expired = yield* setup({ id: "expired", expiresInMs: -1, mode: "onReturn" });
      const busy = yield* setup({
        id: "busy",
        expiresInMs: minute,
        backgroundWork: true,
        mode: "onReturn",
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* normal.start;
          yield* SlowClock.adjust(1);
          assert.lengthOf(yield* normal.compactions, 0);
          yield* normal.changeSettings({ idleCompaction: "beforeCacheExpires" });
          yield* SlowClock.adjust(8 * minute - 2);
          assert.lengthOf(yield* normal.compactions, 0);
          yield* SlowClock.adjust(1);
          assert.lengthOf(yield* normal.compactions, 1);
          assert.lengthOf(yield* expired.compactions, 0);
          assert.lengthOf(yield* busy.compactions, 0);
        }),
      );
      // Restarting in the final two minutes does not send a second compaction.
      yield* Effect.scoped(normal.start.pipe(Effect.andThen(SlowClock.adjust(30_000))));
      assert.lengthOf(yield* normal.compactions, 1);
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
    yield* Effect.scoped(
      Effect.gen(function* () {
        const flushed = yield* forkNextFlush(ThreadId.make("at-floor-flush"));
        const compacted = yield* forkNextCompaction(ThreadId.make("at-floor-tight"));
        yield* atFloorFlush.start;
        yield* SlowClock.adjust(1);
        yield* Fiber.join(flushed);
        yield* Fiber.join(compacted);
      }),
    );
    assert.lengthOf(yield* below.compactions, 0);
    assert.lengthOf(yield* below.flushes, 0);
    assert.lengthOf(yield* atFloorFlush.flushes, 1);
    assert.lengthOf(yield* atFloorFlush.compactions, 0);
    assert.lengthOf(yield* atFloorTight.flushes, 0);
    assert.lengthOf(yield* atFloorTight.compactions, 1);
  }).pipe(Effect.provide(layerTest)),
);

/**
 * The Claude turn behind the Bot's pre-compaction flush ends the way every turn does: the run
 * commits `completed` with its cache refreshed for an hour, and its turn-end checkpoint capture
 * stays queued on the thread's effect lane until Git finishes.
 */
const completeFlushRun = Effect.fn("test.completeFlushRun")(function* (
  threadId: ThreadId,
  // A request served fully from cache reports no expiry; the kept spell window covers it.
  reportsCacheExpiry = true,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs, messages } = yield* store.getThreadRecords(threadId, ["runs", "messages"]);
  const flushMessage = messages.find((message) => message.text === nukoPreCompactionFlushText());
  const queued = runs.find((run) => run.userMessageId === flushMessage?.id);
  assert.isDefined(queued);
  const now = yield* DateTime.now;
  const providerThreadId = ProviderThreadId.make(`claude:${threadId}`);
  const run = {
    ...queued!,
    providerThreadId,
    status: "completed" as const,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
  };
  const base = { threadId, runId: run.id, driver, providerInstanceId: instanceId, occurredAt: now };
  yield* sink.commitCommand({
    commandId: CommandId.make(`provider-turn-end:${run.id}`),
    threadId,
    commandType: "provider.event",
    acceptedAt: now,
    events: [
      {
        ...base,
        id: EventId.make(`${run.id}:provider-turn`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`turn:${run.id}`),
          providerThreadId,
          nodeId: run.rootNodeId ?? NodeId.make(`node:${run.id}`),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 2,
          status: "completed",
          startedAt: now,
          completedAt: now,
          tokenUsage: {
            usedTokens: 150_000,
            updatedAt: DateTime.formatIso(now),
            ...(reportsCacheExpiry
              ? { promptCacheExpiresAt: DateTime.formatIso(DateTime.add(now, { minutes: 60 })) }
              : {}),
          },
        },
      },
      { ...base, id: EventId.make(`${run.id}:completed`), type: "run.updated", payload: run },
    ],
    effects: [
      {
        id: `effect:checkpoint.capture:${run.id}`,
        commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
        threadId,
        request: {
          type: "checkpoint.capture",
          runId: run.id,
          scopeId: CheckpointScopeId.make(`scope:${threadId}`),
        },
      },
    ],
  });
  return run;
});

/** The capture commits the run again with its checkpoint, then settles its outbox row. */
const commitFlushCapture = Effect.fn("test.commitFlushCapture")(function* (
  run: Effect.Success<ReturnType<typeof completeFlushRun>>,
) {
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const now = yield* DateTime.now;
  yield* sink.commitCommand({
    commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
    threadId: run.threadId,
    commandType: "checkpoint.capture",
    acceptedAt: now,
    events: [
      {
        threadId: run.threadId,
        runId: run.id,
        driver,
        providerInstanceId: instanceId,
        occurredAt: now,
        id: EventId.make(`${run.id}:captured`),
        type: "run.updated",
        payload: { ...run, checkpointId: CheckpointId.make(`checkpoint:${run.id}`) },
      },
    ],
    effects: [],
  });
  const settled = yield* outbox.cancelUnsettled({
    threadId: run.threadId,
    effectTypes: ["checkpoint.capture"],
    reason: "test capture committed",
  });
  assert.deepStrictEqual(settled, [`effect:checkpoint.capture:${run.id}`]);
  yield* outbox.signalCancellations(settled);
});

it.effect(
  "compacts a Bot's chat while its cache is warm once the flush turn's checkpoint capture commits",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("flush-live");
      const bot = yield* setup({
        id: threadId,
        bot: true,
        usedTokens: 150_000,
        expiresInMs: minute,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const flushed = yield* forkNextFlush(threadId);
          yield* bot.start;
          yield* SlowClock.adjust(1);
          yield* Fiber.join(flushed);
          assert.lengthOf(yield* bot.flushes, 1);
          const flushRun = yield* completeFlushRun(threadId);
          yield* SlowClock.adjust(1);
          // The orchestrator holds the run as unfinished until its capture commits.
          assert.lengthOf(yield* bot.compactions, 0);
          const compacted = yield* forkNextCompaction(threadId);
          yield* commitFlushCapture(flushRun);
          yield* SlowClock.adjust(1);
          yield* Fiber.join(compacted);
          assert.lengthOf(yield* bot.compactions, 1);
        }),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { wrote: "wrote", ownerWrote: true, compactions: 0 },
  { wrote: "did not write", ownerWrote: false, compactions: 1 },
])(
  "a cut flush the owner $wrote in is followed by $compactions /compact",
  ({ ownerWrote, compactions }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("flush-cut");
      const bot = yield* setup({
        id: threadId,
        bot: true,
        usedTokens: 150_000,
        expiresInMs: minute,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const flushed = yield* forkNextFlush(threadId);
          yield* bot.start;
          yield* SlowClock.adjust(1);
          yield* Fiber.join(flushed);
        }),
      );
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const [flush] = yield* bot.flushes;
      const run = (yield* store.getThreadRecords(threadId, ["runs"])).runs.find(
        ({ userMessageId }) => userMessageId === flush!.id,
      )!;
      const now = yield* DateTime.now;
      const base = { threadId, runId: run.id, driver, occurredAt: now };
      if (ownerWrote)
        yield* store.apply({
          ...base,
          id: EventId.make("flush-cut:joined"),
          type: "message.updated",
          payload: {
            ...flush!,
            id: MessageId.make("flush-cut:joined"),
            text: "Which plan is cheaper?",
            createdBy: "user",
            creationSource: "web",
          },
        });
      yield* store.apply({
        ...base,
        id: EventId.make("flush-cut:cut"),
        type: "run.updated",
        payload: {
          ...run,
          providerThreadId: ProviderThreadId.make(`claude:${threadId}`),
          status: "cancelled",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const compacted = yield* forkNextCompaction(threadId);
          yield* bot.start;
          yield* SlowClock.adjust(1);
          yield* Effect.raceFirst(
            Fiber.join(compacted),
            TestClock.withLive(Effect.sleep("2 seconds")),
          );
        }),
      );
      assert.lengthOf(yield* bot.compactions, compactions);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("compacts a Bot's chat after a restart between its flush and its /compact", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("flush-restart");
    const bot = yield* setup({
      id: threadId,
      bot: true,
      usedTokens: 150_000,
      expiresInMs: minute,
    });
    const flushRun = yield* Effect.scoped(
      Effect.gen(function* () {
        const flushed = yield* forkNextFlush(threadId);
        yield* bot.start;
        yield* SlowClock.adjust(1);
        yield* Fiber.join(flushed);
        assert.lengthOf(yield* bot.flushes, 1);
        const run = yield* completeFlushRun(threadId);
        yield* SlowClock.adjust(1);
        return run;
      }),
    );
    // The server stops before the capture commits; the capture finishes before it starts again.
    yield* commitFlushCapture(flushRun);
    assert.lengthOf(yield* bot.compactions, 0);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const compacted = yield* forkNextCompaction(threadId);
        yield* bot.start;
        yield* SlowClock.adjust(1);
        yield* Fiber.join(compacted);
      }),
    );
    assert.lengthOf(yield* bot.compactions, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("drops a Bot's pending /compact when Alex writes during the flush capture", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("flush-cancelled");
    const bot = yield* setup({ id: threadId, bot: true, usedTokens: 150_000, expiresInMs: minute });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const flushed = yield* forkNextFlush(threadId);
        yield* bot.start;
        yield* SlowClock.adjust(1);
        yield* Fiber.join(flushed);
        const flushRun = yield* completeFlushRun(threadId);
        yield* SlowClock.adjust(1);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("owner-writes"),
          messageId: MessageId.make("alex-message"),
          threadId,
          text: "One more thing",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* commitFlushCapture(flushRun);
        yield* SlowClock.adjust(1);
        assert.lengthOf(yield* bot.compactions, 0);
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

/** What the server before this fix sent: `/compact` the moment the flush turn ended. */
const dispatchCompactForRun = Effect.fn("test.dispatchCompactForRun")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
    messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
    threadId,
    text: "/compact",
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    idleCompaction: "beforeCacheExpires",
    dispatchMode: { type: "start_immediately" },
  });
});

it.effect("compacts after an upgrade from a server that dropped the Bot's /compact", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("flush-upgrade");
    const bot = yield* setup({ id: threadId, bot: true, usedTokens: 150_000, expiresInMs: minute });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const flushed = yield* forkNextFlush(threadId);
        yield* bot.start;
        yield* SlowClock.adjust(1);
        yield* Fiber.join(flushed);
      }),
    );
    assert.lengthOf(yield* bot.flushes, 1);
    const flushRun = yield* completeFlushRun(threadId);
    // The old server's dispatch lands during the capture, is dropped, and keeps its receipt.
    yield* dispatchCompactForRun(threadId, flushRun.id);
    yield* commitFlushCapture(flushRun);
    assert.lengthOf(yield* bot.compactions, 0);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const compacted = yield* forkNextCompaction(threadId);
        yield* bot.start;
        yield* Fiber.join(compacted);
      }),
    );
    const compactions = yield* bot.compactions;
    assert.deepStrictEqual(
      compactions.map((message) => message.id),
      [`idle-compact:${threadId}:${flushRun.id}:retry-1`],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([{ reportsCacheExpiry: true }, { reportsCacheExpiry: false }])(
  "sends the Bot's /compact again when a restart cancelled it before Claude started (flush reports cache expiry: $reportsCacheExpiry)",
  ({ reportsCacheExpiry }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`compact-cancelled-unstarted-${reportsCacheExpiry}`);
      const bot = yield* setup({
        id: threadId,
        bot: true,
        usedTokens: 150_000,
        expiresInMs: minute,
      });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const flushRun = yield* Effect.scoped(
        Effect.gen(function* () {
          const flushed = yield* forkNextFlush(threadId);
          yield* bot.start;
          yield* SlowClock.adjust(1);
          yield* Fiber.join(flushed);
          const run = yield* completeFlushRun(threadId, reportsCacheExpiry);
          const compacted = yield* forkNextCompaction(threadId);
          yield* commitFlushCapture(run);
          yield* SlowClock.adjust(1);
          yield* Fiber.join(compacted);
          return run;
        }),
      );
      const [first] = yield* bot.compactions;
      assert.strictEqual(first?.id, `idle-compact:${threadId}:${flushRun.id}`);
      // Startup recovery cancels a server-sent turn that never started, as after a restart.
      const { runs } = yield* store.getThreadRecords(threadId, ["runs"]);
      const unstarted = runs.find((run) => run.userMessageId === first!.id)!;
      assert.isNull(unstarted.startedAt);
      const now = yield* DateTime.now;
      yield* sink.commitCommand({
        commandId: CommandId.make(`recovery:${unstarted.id}`),
        threadId,
        commandType: "provider.recovery",
        acceptedAt: now,
        events: [
          {
            id: EventId.make(`${unstarted.id}:cancelled`),
            type: "run.updated",
            threadId,
            runId: unstarted.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...unstarted, status: "cancelled", queuePosition: null, completedAt: now },
          },
        ],
        effects: [],
      });
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "test restart",
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const compacted = yield* forkNextCompaction(threadId);
          yield* bot.start;
          yield* Fiber.join(compacted);
        }),
      );
      assert.deepStrictEqual(
        (yield* bot.compactions).map((message) => message.id),
        [first!.id, `idle-compact:${threadId}:${flushRun.id}:retry-1`],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([{ outcome: "failed" as const }, { outcome: "interrupted" as const }])(
  "flushes again on the next wake when a Bot's /compact $outcome after it started",
  ({ outcome }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`compact-${outcome}`);
      const bot = yield* setup({
        id: threadId,
        bot: true,
        usedTokens: 150_000,
        expiresInMs: minute,
      });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const providerThreadId = ProviderThreadId.make(`claude:${threadId}`);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const flushed = yield* forkNextFlush(threadId);
          yield* bot.start;
          yield* SlowClock.adjust(1);
          yield* Fiber.join(flushed);
          const flushRun = yield* completeFlushRun(threadId);
          const compacted = yield* forkNextCompaction(threadId);
          yield* commitFlushCapture(flushRun);
          yield* SlowClock.adjust(1);
          yield* Fiber.join(compacted);
          const [compact] = yield* bot.compactions;
          assert.isDefined(compact);
          const { runs } = yield* store.getThreadRecords(threadId, ["runs"]);
          const compactRun = runs.find((run) => run.userMessageId === compact!.id)!;
          // Claude takes the /compact turn, and it ends without compacting.
          const now = yield* DateTime.now;
          const base = { threadId, driver, providerInstanceId: instanceId, occurredAt: now };
          yield* sink.commitCommand({
            commandId: CommandId.make(`compact-ends:${compactRun.id}`),
            threadId,
            commandType: "provider.event",
            acceptedAt: now,
            events: [
              {
                ...base,
                runId: compactRun.id,
                id: EventId.make(`${compactRun.id}:${outcome}`),
                type: "run.updated",
                payload: {
                  ...compactRun,
                  providerThreadId,
                  status: outcome,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
            effects: [],
          });
          // A scheduled wake turn then ends with the cache refreshed for another hour.
          const wakeRunId = RunId.make(`wake:${threadId}`);
          const wakeMessageId = MessageId.make(`wake-message:${threadId}`);
          const wakeNodeId = NodeId.make(`wake-node:${threadId}`);
          yield* sink.commitCommand({
            commandId: CommandId.make(`wake-ends:${threadId}`),
            threadId,
            commandType: "provider.event",
            acceptedAt: now,
            events: [
              {
                ...base,
                runId: wakeRunId,
                id: EventId.make(`${wakeRunId}:message`),
                type: "message.updated",
                payload: {
                  id: wakeMessageId,
                  threadId,
                  runId: wakeRunId,
                  nodeId: wakeNodeId,
                  role: "user",
                  text: "Watch update.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  notification: {
                    source: { kind: "system" },
                    outcome: "completed",
                    summary: "Done",
                  },
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                ...base,
                runId: wakeRunId,
                id: EventId.make(`${wakeRunId}:provider-turn`),
                type: "provider-turn.updated",
                payload: {
                  id: ProviderTurnId.make(`turn:${wakeRunId}`),
                  providerThreadId,
                  nodeId: wakeNodeId,
                  runAttemptId: null,
                  nativeTurnRef: null,
                  ordinal: 3,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  tokenUsage: {
                    usedTokens: 150_000,
                    updatedAt: DateTime.formatIso(now),
                    promptCacheExpiresAt: DateTime.formatIso(DateTime.add(now, { minutes: 60 })),
                  },
                },
              },
              {
                ...base,
                runId: wakeRunId,
                id: EventId.make(`${wakeRunId}:completed`),
                type: "run.updated",
                payload: {
                  ...compactRun,
                  id: wakeRunId,
                  ordinal: compactRun.ordinal + 1,
                  userMessageId: wakeMessageId,
                  rootNodeId: wakeNodeId,
                  providerThreadId,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  checkpointId: CheckpointId.make(`checkpoint:${wakeRunId}`),
                },
              },
            ],
            effects: [],
          });
          // The failed /compact closed the spell: no second /compact on the stale deadline.
          yield* SlowClock.adjust(57 * minute);
          assert.lengthOf(yield* bot.compactions, 1);
          assert.lengthOf(yield* bot.flushes, 1);
          // The new spell flushes first, two minutes before the wake's cache expires.
          const flushedAgain = yield* forkNextFlush(threadId);
          yield* SlowClock.adjust(minute);
          yield* Fiber.join(flushedAgain);
          assert.lengthOf(yield* bot.flushes, 2);
          assert.lengthOf(yield* bot.compactions, 1);
        }),
      );
    }).pipe(Effect.provide(layerTest)),
);
