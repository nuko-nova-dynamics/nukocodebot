import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { assert, expect, it } from "@effect/vitest";

import * as BotService from "../bots/BotService.ts";
import { botLayer, makeOrchestration, provideBots } from "../bots/BotTestkit.ts";
import * as BotWake from "../bots/BotWakeReactor.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OpenWork from "./openWork/OpenWorkService.ts";
import { OPEN_WORK_THRESHOLDS } from "./openWork/thresholds.ts";
import { nukoStageWorkerEnds } from "./workerHeldEnds.ts";
import {
  buildWorkerToolOutcome,
  detectActiveRetryLivelock,
  formatWorkerStallDetail,
  makeWorkerStallTracker,
  nukoActiveRunActivity,
  WORKER_LIVELOCK_REPEAT_THRESHOLD,
  WORKER_STALL_THRESHOLD_MS,
  workerStallKey,
} from "./workerStallWatch.ts";

const START_ISO = "2026-12-05T05:40:00.000Z";
const START_MS = Date.parse(START_ISO);

const activeRunOf = (
  runId: RunId,
  startedAtIso = START_ISO,
  ordinal = 1,
): Pick<
  OrchestrationV2Run,
  | "id"
  | "userMessageId"
  | "startedAt"
  | "completedAt"
  | "ordinal"
  | "delegatedCompletion"
  | "status"
  | "providerInstanceId"
  | "queueHeld"
  | "restartContinuationOfRunId"
  | "restartCancelledBackgroundWork"
> & { readonly requestedAt: DateTime.Utc } => ({
  id: runId,
  userMessageId: MessageId.make(`msg:${runId}`),
  requestedAt: DateTime.makeUnsafe(startedAtIso),
  startedAt: DateTime.makeUnsafe(startedAtIso),
  completedAt: null,
  ordinal,
  delegatedCompletion: undefined,
  status: "running",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  queueHeld: undefined,
  restartContinuationOfRunId: undefined,
  restartCancelledBackgroundWork: undefined,
});

const commandTurnItem = (input: {
  readonly id?: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly command: string;
  readonly updatedAt: string;
}): OrchestrationV2TurnItem =>
  ({
    id: input.id ?? TurnItemId.make("item-cmd-1"),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: NodeId.make("node-1"),
    type: "command_execution",
    status: "running",
    title: null,
    input: input.command,
    createdAt: DateTime.makeUnsafe(input.updatedAt),
    updatedAt: DateTime.makeUnsafe(input.updatedAt),
    completedAt: null,
  }) as unknown as OrchestrationV2TurnItem;

it.effect(
  "local watched worker (grouped and manual) fires once on stall, gives a silent command 45 minutes, and ignores settled-run output",
  () => {
    const orchestration = makeOrchestration();
    const bot = orchestration.addThread("bot:nico", {
      title: "Nico",
      botConfig: { enabled: true, muteChildren: false },
    });
    const observer = orchestration.addThread("bot:observer", {
      title: "Observer",
      botConfig: { enabled: true, muteChildren: false },
    });
    const worker = orchestration.addThread("worker:neon", {
      title: "Neon fix",
      groupedUnderThreadId: bot.id,
      pendingBackgroundTasks: [],
    });
    const oldRunId = RunId.make("run:3");
    const runId = RunId.make("run:4");
    const oldItemId = TurnItemId.make("item-old-cmd");
    const activeItemId = TurnItemId.make("item-active-cmd");
    worker.activeRunId = runId;
    worker.latestRunId = runId;
    orchestration.workerRuns.set(oldRunId, {
      threadId: worker.id,
      run: {
        ...activeRunOf(oldRunId, START_ISO, 3),
        status: "completed",
        completedAt: DateTime.makeUnsafe(START_ISO),
      },
      messages: [],
      turnItems: [
        commandTurnItem({
          id: oldItemId,
          threadId: worker.id,
          runId: oldRunId,
          command: "tail -f /tmp/dev.log",
          updatedAt: START_ISO,
        }),
      ],
    });
    orchestration.workerRuns.set(runId, {
      threadId: worker.id,
      run: activeRunOf(runId, START_ISO, 4),
      messages: [],
      turnItems: [
        commandTurnItem({
          id: activeItemId,
          threadId: worker.id,
          runId,
          command: "find / -name needle",
          updatedAt: START_ISO,
        }),
      ],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const bots = yield* BotService.BotService;
      yield* bots.addWatch(observer.id, { threadId: worker.id, reason: "manual" });
      const commandOutputHub = yield* CommandOutputHub.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EventSink.EventSinkV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          ),
        ),
      );
      const reactorLayer = BotWake.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            orchestration.layer,
            MilestoneHub.layer,
            Layer.succeed(CommandOutputHub.CommandOutputHub, commandOutputHub),
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* BotWake.BotWakeReactor).start();
          yield* TestClock.adjust(0);

          yield* TestClock.adjust("10 minutes");
          yield* commandOutputHub.append({
            threadId: worker.id,
            itemId: activeItemId,
            chunk: "scanning /var...\n",
          });
          yield* TestClock.adjust("10 minutes");
          yield* commandOutputHub.append({
            threadId: worker.id,
            itemId: activeItemId,
            chunk: "scanning /usr...\n",
          });
          yield* TestClock.adjust("5 minutes");
          assert.lengthOf(orchestration.sent, 0);

          // Stray output from a settled run does NOT hide a stall on the active run.
          yield* TestClock.adjust("5 minutes");
          yield* commandOutputHub.append({
            threadId: worker.id,
            itemId: oldItemId,
            chunk: "old dev server log line\n",
          });
          yield* TestClock.adjust("20 minutes");
          assert.lengthOf(orchestration.sent, 0);

          yield* TestClock.adjust("16 minutes");
          assert.lengthOf(orchestration.sent, 2);
          assert.sameMembers(
            orchestration.sent.map((m) => m.threadId),
            [bot.id, observer.id],
          );
          assert.include(orchestration.sent[0]!.text, "looks stalled");
          assert.include(orchestration.sent[0]!.text, "2026-12-05T06:00:00.000Z");
          assert.include(orchestration.sent[0]!.text, "find / -name needle");

          yield* TestClock.adjust("20 minutes");
          assert.lengthOf(orchestration.sent, 2);
        }).pipe(Effect.provide(reactorLayer)),
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "nukoActiveRunActivity masks secrets, tracks active-run output only, and detects declared background work",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_MS + 600_000);
      const threadId = ThreadId.make("thread:a");
      const runId = RunId.make("run:1");
      const activeItemId = TurnItemId.make("item-cmd-1");
      const commandOutputHub = yield* CommandOutputHub.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EventSink.EventSinkV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          ),
        ),
      );
      yield* commandOutputHub.append({ threadId, itemId: activeItemId, chunk: "still running\n" });
      yield* TestClock.adjust("5 minutes");
      yield* commandOutputHub.append({
        threadId,
        itemId: TurnItemId.make("item-other-run"),
        chunk: "unrelated settled command\n",
      });

      const snapshot = yield* nukoActiveRunActivity({
        readRecords: () =>
          Effect.succeed({
            turnItems: [
              commandTurnItem({
                id: activeItemId,
                threadId,
                runId,
                command:
                  "curl -H 'Authorization: Bearer sk-1234567890abcdef' https://api.example.com",
                updatedAt: START_ISO,
              }),
            ],
            messages: [],
            providerThreads: [
              {
                id: ProviderThreadId.make("pt-1"),
                pendingBackgroundTasks: [{ taskId: "bg-1", kind: "background_task" }],
                updatedAt: DateTime.makeUnsafe(START_MS + 700_000),
              } as unknown as OrchestrationV2ProviderThread,
            ],
          }),
        commandOutput: commandOutputHub,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
      });

      expect(snapshot.nukoLastActivityAt).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(START_MS + 700_000)),
      );
      expect(snapshot.nukoAwaitingBackgroundWork).toBe(true);
      expect(snapshot.nukoLastItem?.type).toBe("command_execution");
      expect(snapshot.nukoLastItem?.summary).not.toContain("sk-1234567890abcdef");
    }),
);

it.effect(
  "stall alert suppresses a duplicate OpenWork 45-minute no-activity wake while preserving linked unreachable alerts",
  () => {
    const orchestration = makeOrchestration();
    const bot = orchestration.addThread("bot:nico", {
      title: "Nico",
      botConfig: { enabled: true, muteChildren: false },
    });
    const worker = orchestration.addThread("worker:neon", {
      title: "Neon fix",
      groupedUnderThreadId: bot.id,
      pendingBackgroundTasks: [],
    });
    const runId = RunId.make("run:ow-1");
    worker.activeRunId = runId;
    worker.latestRunId = runId;
    orchestration.workerRuns.set(runId, {
      threadId: worker.id,
      run: activeRunOf(runId),
      messages: [],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const runtime = OpenWork.layer.pipe(
        Layer.provide(Layer.mock(EventSink.EventSinkV2)({})),
        Layer.provideMerge(botLayer(orchestration)),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const openWork = yield* OpenWork.OpenWork;
          yield* openWork.onDomainEvent({
            id: "ev-open",
            type: "message.updated",
            threadId: worker.id,
            occurredAt: DateTime.makeUnsafe(START_ISO),
            payload: {
              id: MessageId.make("msg-1"),
              threadId: worker.id,
              role: "user",
              senderThreadId: bot.id,
              runId,
              text: "Fix stall detection",
              createdAt: DateTime.makeUnsafe(START_ISO),
              updatedAt: DateTime.makeUnsafe(START_ISO),
            },
          } as unknown as OrchestrationV2DomainEvent);

          const remoteEnv = EnvironmentId.make("env:teal-box");
          const remoteWorker = ThreadId.make("thread:remote-neon");
          const remoteRun = RunId.make("run:remote-1");
          yield* openWork.linkedOpened({
            botThreadId: bot.id,
            environmentId: remoteEnv,
            threadId: remoteWorker,
            runId: remoteRun,
            title: "Remote Neon",
            machine: "teal-box",
            kind: "assignment",
            callerRun: null,
          });
          yield* openWork.noteStallAlerted({
            botThreadId: bot.id,
            environmentId: remoteEnv,
            threadId: remoteWorker,
          });

          const reactorLayer = BotWake.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                orchestration.layer,
                MilestoneHub.layer,
                Layer.succeed(OpenWork.OpenWork, openWork),
                Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              ),
            ),
          );
          yield* BotWake.BotWakeReactor.pipe(
            Effect.flatMap((reactor) => reactor.start()),
            Effect.provide(reactorLayer),
          );

          yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS + 30_000);
          assert.lengthOf(orchestration.sent, 1);
          assert.include(orchestration.sent[0]!.text, "looks stalled");

          yield* TestClock.adjust("25 minutes");
          yield* openWork.linkedRead({
            botThreadId: bot.id,
            environmentId: remoteEnv,
            threadId: remoteWorker,
            runId: remoteRun,
            title: "Remote Neon",
            activityAtMs: undefined,
            waitingForInput: false,
          });
          yield* TestClock.adjust("10 minutes");
          yield* openWork.sweep;
          assert.lengthOf(orchestration.sent, 1);

          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
          yield* openWork.sweep;
          assert.lengthOf(orchestration.sent, 2);
          assert.include(orchestration.sent[1]!.text, "has not been reachable");
        }).pipe(Effect.provide(runtime)),
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "nukoActiveRunActivity reads projection metadata via SQL without reloading full run payloads",
  () => {
    const orchestration = makeOrchestration();
    const threadId = ThreadId.make("worker:sql-meta");
    const runId = RunId.make("run:sql-meta");
    const activeCmdId = TurnItemId.make("item:sql-cmd-live");
    const oldProviderThreadId = ProviderThreadId.make("pt:old-provider");
    const activeProviderThreadId = ProviderThreadId.make("pt:active-provider");
    const cmdIso = "2026-12-05T05:43:00.000Z";

    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-05T05:46:00.000Z"));
      const sql = yield* SqlClient.SqlClient;
      const commandOutput = yield* CommandOutputHub.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EventSink.EventSinkV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          ),
        ),
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
        ) VALUES (
          ${runId}, ${threadId}, 1, 'claudeAgent', ${activeProviderThreadId}, 'running', ${START_ISO}, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${activeCmdId}, ${threadId}, ${runId}, 1, 'command_execution', 'running', ${cmdIso},
          ${JSON.stringify({ input: "find / -name needle", output: "x".repeat(4096) })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES
          (${oldProviderThreadId}, ${threadId}, 'codex', 'ready', '2026-12-05T05:50:00.000Z',
            ${JSON.stringify({ pendingBackgroundTasks: [{ taskId: "stale-bg", kind: "background_task", awaited: true }] })}),
          (${activeProviderThreadId}, ${threadId}, 'claudeAgent', 'ready', ${START_ISO},
            ${JSON.stringify({ pendingBackgroundTasks: [] })})
      `;
      yield* commandOutput.append({ threadId, itemId: activeCmdId, chunk: "still searching\n" });

      const sqlActivity = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must not reload full run payloads")),
        commandOutput,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [], activeProviderThreadId },
        activeRun: activeRunOf(runId),
      });
      assert.isUndefined(sqlActivity.nukoAwaitingBackgroundWork);
      assert.strictEqual(sqlActivity.nukoLastActivityAt, "2026-12-05T05:46:00.000Z");
      assert.deepStrictEqual(sqlActivity.nukoLastItem, {
        type: "command_execution",
        status: "running",
        summary: "$ find / -name needle",
        updatedAt: cmdIso,
      });

      const legacyMessageId = MessageId.make(
        "async-answer:runtime-request:provider:claudeAgent:provider-turn:turn-1:native-request:toolu_plugin_1ad489a73f364c85aab8a2d74d181dac:uuid-1",
      );
      const legacyText =
        "Let Claude use ELEVENLABS_API_KEY for this?\n\ncurl -u admin:hunter2-pass https://example.com\nAlways allow";
      const legacyIso = "2026-12-05T05:44:00.000Z";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${TurnItemId.make("item:sql-legacy-plugin-answer")}, ${threadId}, ${runId}, 2, 'user_message', 'completed', ${legacyIso},
          ${JSON.stringify({ messageId: legacyMessageId, text: legacyText })}
        )
      `;
      const redactedSqlActivity = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must not reload full run payloads")),
        commandOutput,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [], activeProviderThreadId },
        activeRun: activeRunOf(runId),
      });
      assert.strictEqual(
        redactedSqlActivity.nukoLastItem?.summary,
        "User-only plugin approval prompt response (redacted).",
      );
      assert.notInclude(JSON.stringify(redactedSqlActivity), "hunter2-pass");

      const redactedFallbackActivity = yield* nukoActiveRunActivity({
        readRecords: () =>
          Effect.succeed({
            turnItems: [
              {
                id: TurnItemId.make("item:fallback-legacy-plugin-answer"),
                threadId,
                runId,
                nodeId: NodeId.make("node-legacy"),
                type: "user_message",
                status: "completed",
                title: null,
                messageId: legacyMessageId,
                text: legacyText,
                updatedAt: DateTime.makeUnsafe(legacyIso),
              } as unknown as OrchestrationV2TurnItem,
            ],
            messages: [],
            providerThreads: [],
          }),
        commandOutput,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [], activeProviderThreadId },
        activeRun: activeRunOf(runId),
      });
      assert.strictEqual(
        redactedFallbackActivity.nukoLastItem?.summary,
        "User-only plugin approval prompt response (redacted).",
      );
      assert.notInclude(JSON.stringify(redactedFallbackActivity), "hunter2-pass");
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "a launched local worker ending completed and sitting idle wakes its Bot once via recovery without a duplicate stall wake",
  () => {
    const orchestration = makeOrchestration();
    const bot = orchestration.addThread("bot:nico", {
      title: "Nico",
      botConfig: { enabled: true, muteChildren: false },
    });
    const worker = orchestration.addThread("worker:idle", {
      title: "Idle worker",
      groupedUnderThreadId: bot.id,
      pendingBackgroundTasks: [],
    });
    const runId = RunId.make("run:completed");
    worker.activeRunId = null;
    worker.latestRunId = runId;
    orchestration.workerRuns.set(runId, {
      threadId: worker.id,
      run: {
        ...activeRunOf(runId),
        status: "completed",
        completedAt: DateTime.makeUnsafe(START_ISO),
      },
      messages: [],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const sql = yield* SqlClient.SqlClient;
      yield* nukoStageWorkerEnds(sql, [
        {
          sequence: 1,
          event: {
            type: "run.updated",
            payload: { ...orchestration.workerRuns.get(runId)!.run, threadId: worker.id },
          },
        } as never,
      ]);

      const reactorLayer = BotWake.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            orchestration.layer,
            MilestoneHub.layer,
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          ),
        ),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* BotWake.BotWakeReactor).start();
          yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS + 60_000);
          assert.lengthOf(orchestration.sent, 1);
          assert.strictEqual(orchestration.sent[0]!.threadId, bot.id);
          assert.include(orchestration.sent[0]!.text, "turn completed.");
        }).pipe(Effect.provide(reactorLayer)),
      );
    }).pipe(provideBots(orchestration));
  },
);

it("triggers active livelock alert at >=3 consecutive identical failures well under 90s and deduplicates", () => {
  const tracker = makeWorkerStallTracker();
  const botId = ThreadId.make("bot:nico");
  const workerId = ThreadId.make("worker:livelock");
  const envId = EnvironmentId.make("env:local");
  const runId = RunId.make("run:ll-1");
  const key = workerStallKey(botId, envId, workerId);

  const fail1 = buildWorkerToolOutcome({
    itemId: "i1",
    toolName: "command_execution",
    args: "vp test run apps/server/src/foo.test.ts",
    failed: true,
    exitCode: 1,
    errorOutput: "AssertionError: expected 1 to equal 2",
    observedAtMs: START_MS + 20_000,
  });
  const fail2 = buildWorkerToolOutcome({
    itemId: "i2",
    toolName: "command_execution",
    args: "vp test run   apps/server/src/foo.test.ts ",
    failed: true,
    exitCode: 1,
    errorOutput: "AssertionError: expected 1 to equal 2",
    observedAtMs: START_MS + 40_000,
  });
  const fail3 = buildWorkerToolOutcome({
    itemId: "i3",
    toolName: "command_execution",
    args: "vp test run apps/server/src/foo.test.ts",
    failed: true,
    exitCode: 1,
    errorOutput: "AssertionError: expected 1 to equal 2",
    observedAtMs: START_MS + 60_000,
  });

  // 2 consecutive identical failures stay below threshold (no alert).
  assert.isUndefined(
    tracker.observe({
      key,
      runId,
      runStartedAtMs: START_MS,
      activityAtMs: START_MS + 40_000,
      lastItem: undefined,
      waitingForInput: false,
      awaitingBackgroundWork: false,
      nowMs: START_MS + 45_000,
      recentToolOutcomes: [fail1, fail2],
    }),
  );

  // 3rd identical failure fires immediately (65s elapsed, far below 15-minute silence).
  const alert = tracker.observe({
    key,
    runId,
    runStartedAtMs: START_MS,
    activityAtMs: START_MS + 60_000,
    lastItem: undefined,
    waitingForInput: false,
    awaitingBackgroundWork: false,
    nowMs: START_MS + 65_000,
    recentToolOutcomes: [fail1, fail2, fail3],
  });
  assert.isDefined(alert);
  assert.strictEqual(alert.reason, "livelock");
  assert.strictEqual(alert.livelock?.repeatCount, WORKER_LIVELOCK_REPEAT_THRESHOLD);
  assert.strictEqual(alert.livelock?.toolName, "command_execution");
  assert.isBelow(alert.quietMs, 90_000);

  const formatted = formatWorkerStallDetail({
    title: "Neon fix",
    threadId: workerId,
    environmentId: envId,
    linked: false,
    alert,
  });
  assert.include(formatted.summary, "retry livelock");
  assert.include(formatted.detailLine, "3 consecutive times");

  // Repeated poll on same livelock streak deduplicates (no spam).
  assert.isUndefined(
    tracker.observe({
      key,
      runId,
      runStartedAtMs: START_MS,
      activityAtMs: START_MS + 60_000,
      lastItem: undefined,
      waitingForInput: false,
      awaitingBackgroundWork: false,
      nowMs: START_MS + 75_000,
      recentToolOutcomes: [fail1, fail2, fail3],
    }),
  );

  // Paused worker waiting on input or background work never triggers livelock alerts.
  const pausedTracker = makeWorkerStallTracker();
  assert.isUndefined(
    pausedTracker.observe({
      key,
      runId,
      runStartedAtMs: START_MS,
      activityAtMs: START_MS + 60_000,
      lastItem: undefined,
      waitingForInput: true,
      awaitingBackgroundWork: false,
      nowMs: START_MS + 65_000,
      recentToolOutcomes: [fail1, fail2, fail3],
    }),
  );
  assert.isUndefined(
    pausedTracker.observe({
      key,
      runId,
      runStartedAtMs: START_MS,
      activityAtMs: START_MS + 60_000,
      lastItem: undefined,
      waitingForInput: false,
      awaitingBackgroundWork: true,
      nowMs: START_MS + 65_000,
      recentToolOutcomes: [fail1, fail2, fail3],
    }),
  );
});

it("capability preservation: never flags exploratory debugging with distinct args, intervening file edits, or distinct errors", () => {
  // 1. Distinct arguments across 6 failing diagnostic commands -> zero livelock.
  const distinctArgs = [
    "vp test run apps/server/src/a.test.ts",
    "vp test run apps/server/src/b.test.ts",
    "vp test run apps/server/src/c.test.ts",
    "vp test run apps/server/src/d.test.ts",
    "vp test run apps/server/src/e.test.ts",
    "vp test run apps/server/src/f.test.ts",
  ].map((cmd, idx) =>
    buildWorkerToolOutcome({
      itemId: `arg-${idx}`,
      toolName: "command_execution",
      args: cmd,
      failed: true,
      exitCode: 1,
      errorOutput: "AssertionError: test failed",
    }),
  );
  assert.isUndefined(detectActiveRetryLivelock(distinctArgs));

  // 2. Intervening file edits between repeated test runs (6 total failures, 2 edits) -> zero livelock.
  const failTest = (idx: number) =>
    buildWorkerToolOutcome({
      itemId: `edit-fail-${idx}`,
      toolName: "command_execution",
      args: "vp test run apps/server/src/hardBug.test.ts",
      failed: true,
      exitCode: 1,
      errorOutput: "AssertionError: invariant still failing",
    });
  const fileEdit = (idx: number) =>
    buildWorkerToolOutcome({
      itemId: `edit-ok-${idx}`,
      toolName: "file_change",
      args: "apps/server/src/hardBug.ts",
      failed: false,
      isWriteOrEdit: true,
    });
  assert.isUndefined(
    detectActiveRetryLivelock([
      failTest(1),
      failTest(2),
      fileEdit(1),
      failTest(3),
      failTest(4),
      fileEdit(2),
      failTest(5),
      failTest(6),
    ]),
  );

  // 3. Same command failing with distinct error messages (progressing through bugs) -> zero livelock.
  const distinctErrors = [
    "TypeError: cannot read properties of undefined (reading 'id')",
    "AssertionError: expected status 200 but received 400",
    "ReferenceError: normalizeRate is not defined",
    "SQLITE_CONSTRAINT: UNIQUE constraint failed",
  ].map((errorOutput, idx) =>
    buildWorkerToolOutcome({
      itemId: `err-${idx}`,
      toolName: "command_execution",
      args: "vp test run apps/server/src/hardBug.test.ts",
      failed: true,
      exitCode: 1,
      errorOutput,
    }),
  );
  assert.isUndefined(detectActiveRetryLivelock(distinctErrors));

  // 4. Intervening successful distinct-arg read/probe resets streak -> zero livelock.
  const distinctSuccess = buildWorkerToolOutcome({
    itemId: "probe-ok",
    toolName: "command_execution",
    args: "rg -n 'invariant' apps/server/src/",
    failed: false,
    exitCode: 0,
  });
  assert.isUndefined(
    detectActiveRetryLivelock([
      failTest(1),
      failTest(2),
      distinctSuccess,
      failTest(3),
      failTest(4),
    ]),
  );
});

it.effect(
  "nukoActiveRunActivity extracts SQLite tool outcomes for active livelock detection without reloading payloads",
  () => {
    const orchestration = makeOrchestration();
    const threadId = ThreadId.make("worker:sql-livelock");
    const runId = RunId.make("run:sql-livelock");

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
        ) VALUES (
          ${runId}, ${threadId}, 1, 'claudeAgent', 'pt:ll', 'running', ${START_ISO}, '{}'
        )
      `;
      for (const ordinal of [1, 2, 3]) {
        const ts = DateTime.formatIso(DateTime.makeUnsafe(START_MS + ordinal * 20_000));
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${`item:ll-${ordinal}`}, ${threadId}, ${runId}, ${ordinal}, 'command_execution', 'failed', ${ts},
            ${JSON.stringify({
              input: "gh pr create --draft",
              exitCode: 1,
              output:
                "pull request create failed: missing head branch (token=ghp_1234567890abcdef)",
            })}
          )
        `;
      }

      // Default (opt-in disabled): never emits nukoRecentToolOutcomes so t3_thread_read / OpenWork.sweep stay lean.
      const defaultSnapshot = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must not reload full run payloads")),
        commandOutput: undefined,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
      });
      assert.isUndefined(defaultSnapshot.nukoRecentToolOutcomes);

      // Opt-in enabled (stall/livelock watchers): extracts bounded, redacted tool outcomes via SQL.
      const snapshot = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must not reload full run payloads")),
        commandOutput: undefined,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
        includeRecentToolOutcomes: true,
      });

      assert.isDefined(snapshot.nukoRecentToolOutcomes);
      assert.lengthOf(snapshot.nukoRecentToolOutcomes, 3);
      assert.notInclude(JSON.stringify(snapshot.nukoRecentToolOutcomes), "ghp_1234567890abcdef");
      const livelock = detectActiveRetryLivelock(snapshot.nukoRecentToolOutcomes);
      assert.isDefined(livelock);
      assert.strictEqual(livelock.toolName, "command_execution");
      assert.strictEqual(livelock.repeatCount, 3);
      assert.strictEqual(livelock.streakId, `run-window:${livelock.signature}`);
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "matches SQL and in-memory canonicalization across long preambles with distinct tails, reordered JSON keys, and failed file_change diffs",
  () => {
    const orchestration = makeOrchestration();
    const threadId = ThreadId.make("worker:canonical-parity");
    const runId = RunId.make("run:canonical-parity");

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
        ) VALUES (
          ${runId}, ${threadId}, 1, 'claudeAgent', 'pt:cp', 'running', ${START_ISO}, '{}'
        )
      `;

      const longPreamble = `RUN v5.1.2 test harness setup ${"x".repeat(700)}\n`;
      const tailA = `${longPreamble}FAIL src/a.test.ts: expected 1 to equal 2`;
      const tailB = `${longPreamble}FAIL src/b.test.ts: timeout waiting for socket`;
      const tailC = `${longPreamble}FAIL src/c.test.ts: syntax error on line 99`;

      const items: Array<OrchestrationV2TurnItem> = [
        {
          id: TurnItemId.make("item:cp-1"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: null,
          startedAt: DateTime.makeUnsafe(START_MS + 10_000),
          completedAt: DateTime.makeUnsafe(START_MS + 11_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 11_000),
          type: "command_execution",
          input: "vp test run apps/server/src/suite.test.ts",
          exitCode: 1,
          output: tailA,
        },
        {
          id: TurnItemId.make("item:cp-2"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "failed",
          title: null,
          startedAt: DateTime.makeUnsafe(START_MS + 20_000),
          completedAt: DateTime.makeUnsafe(START_MS + 21_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 21_000),
          type: "command_execution",
          input: "vp test run apps/server/src/suite.test.ts",
          exitCode: 1,
          output: tailB,
        },
        {
          id: TurnItemId.make("item:cp-3"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "failed",
          title: null,
          startedAt: DateTime.makeUnsafe(START_MS + 30_000),
          completedAt: DateTime.makeUnsafe(START_MS + 31_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 31_000),
          type: "command_execution",
          input: "vp test run apps/server/src/suite.test.ts",
          exitCode: 1,
          output: tailC,
        },
        // Reordered JSON object keys in dynamic_tool input must hash identically across SQL and memory.
        {
          id: TurnItemId.make("item:cp-4"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 4,
          status: "failed",
          title: null,
          startedAt: DateTime.makeUnsafe(START_MS + 40_000),
          completedAt: DateTime.makeUnsafe(START_MS + 41_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 41_000),
          type: "dynamic_tool",
          toolName: "custom_check",
          input: { b: 2, a: 1 },
          output: { isError: true, reason: "boom" },
        },
        {
          id: TurnItemId.make("item:cp-5"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 5,
          status: "failed",
          title: null,
          startedAt: DateTime.makeUnsafe(START_MS + 50_000),
          completedAt: DateTime.makeUnsafe(START_MS + 51_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 51_000),
          type: "dynamic_tool",
          toolName: "custom_check",
          input: { a: 1, b: 2 },
          output: { reason: "boom", isError: true },
        },
        // Failed file_change attempts on the same file with distinct diffStr/newStr must NOT collapse.
        {
          id: TurnItemId.make("item:cp-6"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 6,
          status: "failed",
          title: "Patch failed",
          startedAt: DateTime.makeUnsafe(START_MS + 60_000),
          completedAt: DateTime.makeUnsafe(START_MS + 61_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 61_000),
          type: "file_change",
          fileName: "src/app.ts",
          diffStr: "@@ -1 +1 @@\n-a\n+b",
          newStr: "const x = 1;",
        },
        {
          id: TurnItemId.make("item:cp-7"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 7,
          status: "failed",
          title: "Patch failed",
          startedAt: DateTime.makeUnsafe(START_MS + 70_000),
          completedAt: DateTime.makeUnsafe(START_MS + 71_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 71_000),
          type: "file_change",
          fileName: "src/app.ts",
          diffStr: "@@ -1 +1 @@\n-a\n+c",
          newStr: "const x = 2;",
        },
        {
          id: TurnItemId.make("item:cp-8"),
          threadId,
          runId,
          nodeId: NodeId.make("node:cp"),
          providerThreadId: ProviderThreadId.make("pt:cp"),
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 8,
          status: "failed",
          title: "Patch failed",
          startedAt: DateTime.makeUnsafe(START_MS + 80_000),
          completedAt: DateTime.makeUnsafe(START_MS + 81_000),
          updatedAt: DateTime.makeUnsafe(START_MS + 81_000),
          type: "file_change",
          fileName: "src/app.ts",
          diffStr: "@@ -1 +1 @@\n-a\n+d",
          newStr: "const x = 3;",
        },
      ];

      for (const item of items) {
        const ts = DateTime.formatIso(item.updatedAt);
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${item.id}, ${threadId}, ${runId}, ${item.ordinal}, ${item.type}, ${item.status}, ${ts},
            ${JSON.stringify(item)}
          )
        `;
      }

      const sqlSnap = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must not fall back when SQL row exists")),
        commandOutput: undefined,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
        includeRecentToolOutcomes: true,
      });

      const memSnap = yield* nukoActiveRunActivity({
        readRecords: () => Effect.succeed({ turnItems: items, messages: [], providerThreads: [] }),
        commandOutput: undefined,
        threadId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
        includeRecentToolOutcomes: true,
      });

      assert.deepStrictEqual(sqlSnap.nukoRecentToolOutcomes, memSnap.nukoRecentToolOutcomes);
      const outcomes = sqlSnap.nukoRecentToolOutcomes!;
      assert.lengthOf(outcomes, 8);

      // Identical >512-char test preambles with distinct tails NEVER collapse to the same error digest.
      assert.notStrictEqual(outcomes[0]!.errorCodeOrDigest, outcomes[1]!.errorCodeOrDigest);
      assert.notStrictEqual(outcomes[1]!.errorCodeOrDigest, outcomes[2]!.errorCodeOrDigest);
      assert.isUndefined(detectActiveRetryLivelock(outcomes.slice(0, 3)));

      // Reordered JSON keys produce identical args and error digests.
      assert.strictEqual(outcomes[3]!.normalizedArgsHash, outcomes[4]!.normalizedArgsHash);
      assert.strictEqual(outcomes[3]!.errorCodeOrDigest, outcomes[4]!.errorCodeOrDigest);

      // Failed file_change items with distinct diffStr/newStr on the same file do NOT collapse.
      assert.notStrictEqual(outcomes[5]!.normalizedArgsHash, outcomes[6]!.normalizedArgsHash);
      assert.notStrictEqual(outcomes[6]!.normalizedArgsHash, outcomes[7]!.normalizedArgsHash);
      assert.isUndefined(detectActiveRetryLivelock(outcomes.slice(5, 8)));
    }).pipe(provideBots(orchestration));
  },
);

it("rolls over livelock wake deduplication identity after intervening recovery (and stays stable across restart within a streak)", () => {
  const botId = ThreadId.make("bot:livelock-rollover");
  const envId = EnvironmentId.make("env:livelock-rollover");
  const workerId = ThreadId.make("worker:livelock-rollover");
  const key = workerStallKey(botId, envId, workerId);
  const runId = RunId.make("run:livelock-rollover");
  const makeFail = (id: string, offsetMs: number) =>
    buildWorkerToolOutcome({
      itemId: id,
      toolName: "command_execution",
      args: "pnpm test",
      failed: true,
      exitCode: 1,
      errorOutput: "ECONNREFUSED",
      observedAtMs: START_MS + offsetMs,
    });
  const makeRecovery = (id: string, offsetMs: number) =>
    buildWorkerToolOutcome({
      itemId: id,
      toolName: "file_change",
      args: "src/client.ts",
      failed: false,
      isWriteOrEdit: true,
      observedAtMs: START_MS + offsetMs,
    });

  const tracker = makeWorkerStallTracker();
  const streak1 = [makeFail("it-1", 10_000), makeFail("it-2", 20_000), makeFail("it-3", 30_000)];
  const alert1 = tracker.observe({
    key,
    runId,
    runStartedAtMs: START_MS,
    activityAtMs: START_MS + 30_000,
    lastItem: undefined,
    waitingForInput: false,
    awaitingBackgroundWork: false,
    nowMs: START_MS + 35_000,
    recentToolOutcomes: streak1,
  });
  assert.isDefined(alert1);
  assert.strictEqual(alert1.livelock?.streakId, `run-window:${alert1.livelock!.signature}`);
  const detail1 = formatWorkerStallDetail({
    title: "Worker",
    threadId: workerId,
    environmentId: envId,
    linked: false,
    alert: alert1,
  });

  // Simulated restart during the same unbroken streak (now 4 consecutive failures): same streakId & wake id.
  const restartedTracker = makeWorkerStallTracker();
  const alert1AfterRestart = restartedTracker.observe({
    key,
    runId,
    runStartedAtMs: START_MS,
    activityAtMs: START_MS + 40_000,
    lastItem: undefined,
    waitingForInput: false,
    awaitingBackgroundWork: false,
    nowMs: START_MS + 45_000,
    recentToolOutcomes: [...streak1, makeFail("it-4", 40_000)],
  });
  assert.isDefined(alert1AfterRestart);
  const detail1AfterRestart = formatWorkerStallDetail({
    title: "Worker",
    threadId: workerId,
    environmentId: envId,
    linked: false,
    alert: alert1AfterRestart,
  });
  assert.strictEqual(detail1AfterRestart.id, detail1.id);

  // Worker recovers with a successful file edit, then later hits a second livelock streak with the SAME signature.
  const recovered = [...streak1, makeRecovery("it-5", 50_000)];
  assert.isUndefined(
    tracker.observe({
      key,
      runId,
      runStartedAtMs: START_MS,
      activityAtMs: START_MS + 50_000,
      lastItem: undefined,
      waitingForInput: false,
      awaitingBackgroundWork: false,
      nowMs: START_MS + 55_000,
      recentToolOutcomes: recovered,
    }),
  );

  const streak2 = [
    ...recovered,
    makeFail("it-6", 60_000),
    makeFail("it-7", 70_000),
    makeFail("it-8", 80_000),
  ];
  const alert2 = tracker.observe({
    key,
    runId,
    runStartedAtMs: START_MS,
    activityAtMs: START_MS + 80_000,
    lastItem: undefined,
    waitingForInput: false,
    awaitingBackgroundWork: false,
    nowMs: START_MS + 85_000,
    recentToolOutcomes: streak2,
  });
  assert.isDefined(alert2);
  assert.strictEqual(alert2.livelock?.streakId, `after:it-5:${alert2.livelock!.signature}`);
  const detail2 = formatWorkerStallDetail({
    title: "Worker",
    threadId: workerId,
    environmentId: envId,
    linked: false,
    alert: alert2,
  });
  // Distinct wake dedup ID so the second livelock streak in the same run is NOT suppressed.
  assert.notStrictEqual(detail2.id, detail1.id);
});

it("canonicalizer never collides distinct JSON inputs containing delimiter characters", () => {
  const objWithDelimString = buildWorkerToolOutcome({
    itemId: "d1",
    toolName: "dynamic_tool",
    args: { a: "1,b:2" },
    failed: true,
    errorOutput: { msg: "a,b:c" },
  });
  const objWithTwoKeys = buildWorkerToolOutcome({
    itemId: "d2",
    toolName: "dynamic_tool",
    args: { a: 1, b: 2 },
    failed: true,
    errorOutput: { msg: "a", b: "c" },
  });
  const objWithDelimKey = buildWorkerToolOutcome({
    itemId: "d3",
    toolName: "dynamic_tool",
    args: { "a:1,b": 2 },
    failed: true,
    errorOutput: { "msg:a,b": "c" },
  });
  const arrSingleWithComma = buildWorkerToolOutcome({
    itemId: "d4",
    toolName: "dynamic_tool",
    args: ["a,b"],
    failed: true,
    errorOutput: ["x,y"],
  });
  const arrTwoElements = buildWorkerToolOutcome({
    itemId: "d5",
    toolName: "dynamic_tool",
    args: ["a", "b"],
    failed: true,
    errorOutput: ["x", "y"],
  });
  const emptyStringArgs = buildWorkerToolOutcome({
    itemId: "d6",
    toolName: "dynamic_tool",
    args: "",
    failed: true,
    errorOutput: "",
  });
  const nullArgs = buildWorkerToolOutcome({
    itemId: "d7",
    toolName: "dynamic_tool",
    args: null,
    failed: true,
    errorOutput: null,
  });

  const argHashes = new Set([
    objWithDelimString.normalizedArgsHash,
    objWithTwoKeys.normalizedArgsHash,
    objWithDelimKey.normalizedArgsHash,
    arrSingleWithComma.normalizedArgsHash,
    arrTwoElements.normalizedArgsHash,
    emptyStringArgs.normalizedArgsHash,
    nullArgs.normalizedArgsHash,
  ]);
  assert.strictEqual(argHashes.size, 7);

  const errorDigests = new Set([
    objWithDelimString.errorCodeOrDigest,
    objWithTwoKeys.errorCodeOrDigest,
    objWithDelimKey.errorCodeOrDigest,
    arrSingleWithComma.errorCodeOrDigest,
    arrTwoElements.errorCodeOrDigest,
    emptyStringArgs.errorCodeOrDigest,
    nullArgs.errorCodeOrDigest,
  ]);
  assert.strictEqual(errorDigests.size, 7);
});

it.effect(
  "preserves livelock streakId stability in both directions: fresh alert after inter-poll recovery and identical streakId past the 24-row window across restarts",
  () => {
    const orchestration = makeOrchestration();
    const botId = ThreadId.make("bot:streak-both");
    const envId = EnvironmentId.make("env:streak-both");
    const workerId = ThreadId.make("worker:streak-both");
    const runId = RunId.make("run:streak-both");
    const key = workerStallKey(botId, envId, workerId);

    const makeFail = (id: string, offsetMs: number) =>
      buildWorkerToolOutcome({
        itemId: id,
        toolName: "command_execution",
        args: "vp test run apps/server/src/broken.test.ts",
        failed: true,
        exitCode: 1,
        errorOutput: "AssertionError: still broken",
        observedAtMs: START_MS + offsetMs,
      });
    const makeEdit = (id: string, offsetMs: number) =>
      buildWorkerToolOutcome({
        itemId: id,
        toolName: "file_change",
        args: "apps/server/src/broken.ts",
        failed: false,
        isWriteOrEdit: true,
        observedAtMs: START_MS + offsetMs,
      });

    return Effect.gen(function* () {
      // Direction (a): recovery edit + 3 identical failures ALL occurring between two polls
      // (without an intervening poll seeing recovery) gets a NEW streakId and fires a fresh alert.
      const tracker = makeWorkerStallTracker();
      const poll1Outcomes = [
        makeFail("f-1", 10_000),
        makeFail("f-2", 20_000),
        makeFail("f-3", 30_000),
      ];
      const alert1 = tracker.observe({
        key,
        runId,
        runStartedAtMs: START_MS,
        activityAtMs: START_MS + 30_000,
        lastItem: undefined,
        waitingForInput: false,
        awaitingBackgroundWork: false,
        nowMs: START_MS + 35_000,
        recentToolOutcomes: poll1Outcomes,
      });
      assert.isDefined(alert1);

      const poll2Outcomes = [
        ...poll1Outcomes,
        makeEdit("edit-4", 40_000),
        makeFail("f-5", 50_000),
        makeFail("f-6", 60_000),
        makeFail("f-7", 70_000),
      ];
      const alert2 = tracker.observe({
        key,
        runId,
        runStartedAtMs: START_MS,
        activityAtMs: START_MS + 70_000,
        lastItem: undefined,
        waitingForInput: false,
        awaitingBackgroundWork: false,
        nowMs: START_MS + 75_000,
        recentToolOutcomes: poll2Outcomes,
      });
      assert.isDefined(
        alert2,
        "recovery + 3 identical failures between polls must fire a fresh alert",
      );
      assert.strictEqual(alert2.livelock?.signature, alert1.livelock?.signature);
      assert.notStrictEqual(alert2.livelock?.streakId, alert1.livelock?.streakId);
      assert.strictEqual(alert2.livelock?.streakId, `after:edit-4:${alert2.livelock!.signature}`);

      // Direction (b1): unbroken run-start streak whose first failures roll past the 24-row window
      // keeps the EXACT SAME streakId across restarts.
      const runStart30 = Array.from({ length: 30 }, (_, idx) =>
        makeFail(`rs-${idx + 1}`, (idx + 1) * 5_000),
      );
      const rsAt3 = detectActiveRetryLivelock(runStart30.slice(0, 3));
      const rsAt24 = detectActiveRetryLivelock(runStart30.slice(0, 24));
      const rsAt25Window = detectActiveRetryLivelock(runStart30.slice(1, 25));
      const rsAt30Window = detectActiveRetryLivelock(runStart30.slice(6, 30));
      assert.isDefined(rsAt3);
      assert.strictEqual(rsAt24?.streakId, rsAt3.streakId);
      assert.strictEqual(rsAt25Window?.streakId, rsAt3.streakId);
      assert.strictEqual(rsAt30Window?.streakId, rsAt3.streakId);

      // Direction (b2): mid-run unbroken streak after a successful edit whose boundary rolls past
      // the 24-row SQLite window keeps the EXACT SAME streakId across restarts.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
        ) VALUES (
          ${runId}, ${workerId}, 1, 'claudeAgent', 'pt:both', 'running', ${START_ISO}, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${"item:sql-edit-1"}, ${workerId}, ${runId}, 1, 'file_change', 'completed',
          ${DateTime.formatIso(DateTime.makeUnsafe(START_MS + 1_000))},
          ${JSON.stringify({ fileName: "apps/server/src/broken.ts" })}
        )
      `;
      for (let ordinal = 2; ordinal <= 4; ordinal += 1) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${`item:sql-fail-${ordinal}`}, ${workerId}, ${runId}, ${ordinal}, 'command_execution', 'failed',
            ${DateTime.formatIso(DateTime.makeUnsafe(START_MS + ordinal * 1_000))},
            ${JSON.stringify({
              input: "vp test run apps/server/src/broken.test.ts",
              exitCode: 1,
              output: "AssertionError: still broken",
            })}
          )
        `;
      }
      const sqlSnapAt3 = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must use SQL")),
        commandOutput: undefined,
        threadId: workerId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
        includeRecentToolOutcomes: true,
      });
      const sqlLivelockAt3 = detectActiveRetryLivelock(sqlSnapAt3.nukoRecentToolOutcomes ?? []);
      assert.isDefined(sqlLivelockAt3);
      assert.strictEqual(
        sqlLivelockAt3.streakId,
        `after:item:sql-edit-1:${sqlLivelockAt3.signature}`,
      );

      // Push 27 more identical failures so item:sql-edit-1 and the first 6 failures roll past the 24-row window.
      for (let ordinal = 5; ordinal <= 31; ordinal += 1) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${`item:sql-fail-${ordinal}`}, ${workerId}, ${runId}, ${ordinal}, 'command_execution', 'failed',
            ${DateTime.formatIso(DateTime.makeUnsafe(START_MS + ordinal * 1_000))},
            ${JSON.stringify({
              input: "vp test run apps/server/src/broken.test.ts",
              exitCode: 1,
              output: "AssertionError: still broken",
            })}
          )
        `;
      }
      const sqlSnapAt30 = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must use SQL")),
        commandOutput: undefined,
        threadId: workerId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
        includeRecentToolOutcomes: true,
      });
      assert.lengthOf(sqlSnapAt30.nukoRecentToolOutcomes ?? [], 24);
      const sqlLivelockAt30 = detectActiveRetryLivelock(sqlSnapAt30.nukoRecentToolOutcomes ?? []);
      assert.isDefined(sqlLivelockAt30);
      assert.strictEqual(
        sqlLivelockAt30.streakId,
        sqlLivelockAt3.streakId,
        "streakId must stay identical across restarts even after rolling past the 24-row window",
      );

      // Push past 1,048 identical failures so the boundary is well beyond 16x64 rows.
      for (let ordinal = 32; ordinal <= 1_060; ordinal += 1) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${`item:sql-fail-${ordinal}`}, ${workerId}, ${runId}, ${ordinal}, 'command_execution', 'failed',
            ${DateTime.formatIso(DateTime.makeUnsafe(START_MS + ordinal * 1_000))},
            ${JSON.stringify({
              input: "vp test run apps/server/src/broken.test.ts",
              exitCode: 1,
              output: "AssertionError: still broken",
            })}
          )
        `;
      }
      const sqlSnapAt1060 = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must use SQL")),
        commandOutput: undefined,
        threadId: workerId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
        includeRecentToolOutcomes: true,
      });
      const sqlLivelockAt1060 = detectActiveRetryLivelock(
        sqlSnapAt1060.nukoRecentToolOutcomes ?? [],
      );
      assert.isDefined(sqlLivelockAt1060);
      assert.strictEqual(
        sqlLivelockAt1060.streakId,
        sqlLivelockAt3.streakId,
        "streakId must stay anchored to the recovery boundary even after 1,050+ identical failures",
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "distinguishes long arguments differing only in the middle and preserves SQLite scalar boolean vs number types",
  () => {
    const orchestration = makeOrchestration();
    const workerId = ThreadId.make("worker:mid-and-bool");
    const runId = RunId.make("run:mid-and-bool");

    return Effect.gen(function* () {
      const prefix = "a".repeat(600);
      const suffix = "z".repeat(600);
      const midOutcomes = ["alpha", "beta", "gamma"].map((mid, idx) =>
        buildWorkerToolOutcome({
          itemId: `item:mid-${idx}`,
          toolName: "command_execution",
          args: `${prefix}--target=${mid}--${suffix}`,
          errorOutput: "command failed with exit code 1",
          failed: true,
          exitCode: 1,
          observedAtMs: START_MS + idx * 1_000,
        }),
      );
      assert.notStrictEqual(midOutcomes[0]!.normalizedArgsHash, midOutcomes[1]!.normalizedArgsHash);
      assert.notStrictEqual(midOutcomes[1]!.normalizedArgsHash, midOutcomes[2]!.normalizedArgsHash);
      assert.isUndefined(detectActiveRetryLivelock(midOutcomes));

      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
        ) VALUES (
          ${runId}, ${workerId}, 1, 'claudeAgent', 'pt:bool', 'running', ${START_ISO}, '{}'
        )
      `;
      const inputs: ReadonlyArray<unknown> = [true, 1, false, 0];
      for (let i = 0; i < inputs.length; i += 1) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${`item:scalar-${i}`}, ${workerId}, ${runId}, ${i + 1}, 'dynamic_tool', 'failed',
            ${DateTime.formatIso(DateTime.makeUnsafe(START_MS + (i + 1) * 1_000))},
            ${JSON.stringify({ toolName: "check_flag", input: inputs[i], output: { isError: true } })}
          )
        `;
      }
      const snap = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must use SQL")),
        commandOutput: undefined,
        threadId: workerId,
        shell: { blockedOnThreadWait: false, pendingBackgroundTasks: [] },
        activeRun: activeRunOf(runId),
        includeRecentToolOutcomes: true,
      });
      const outcomes = snap.nukoRecentToolOutcomes ?? [];
      assert.lengthOf(outcomes, 4);
      const hashes = new Set(outcomes.map((o) => o.normalizedArgsHash));
      assert.strictEqual(hashes.size, 4, "SQLite true/1/false/0 scalars must hash distinctly");
      assert.strictEqual(
        outcomes[0]!.normalizedArgsHash,
        buildWorkerToolOutcome({
          itemId: "ref-true",
          toolName: "check_flag",
          args: true,
          errorOutput: { isError: true },
          failed: true,
        }).normalizedArgsHash,
      );
      assert.strictEqual(
        outcomes[1]!.normalizedArgsHash,
        buildWorkerToolOutcome({
          itemId: "ref-one",
          toolName: "check_flag",
          args: 1,
          errorOutput: { isError: true },
          failed: true,
        }).normalizedArgsHash,
      );
    }).pipe(provideBots(orchestration));
  },
);
