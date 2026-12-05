import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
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
import { nukoActiveRunActivity, WORKER_STALL_THRESHOLD_MS } from "./workerStallWatch.ts";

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
  "local watched worker stall fires once with last activity and item, skips active-run streaming, and ignores settled-run output",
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

          // While the active run's command streams output every 10 minutes, no stall alert fires.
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
          assert.lengthOf(orchestration.sent, 0, "active-run streaming output counts as activity");

          // Stray output from a settled run's command does NOT hide a stall on the active run.
          yield* TestClock.adjust("5 minutes");
          yield* commandOutputHub.append({
            threadId: worker.id,
            itemId: oldItemId,
            chunk: "old dev server log line\n",
          });
          yield* TestClock.adjust("6 minutes");
          assert.lengthOf(orchestration.sent, 1);
          assert.include(orchestration.sent[0]!.text, "looks stalled");
          assert.include(orchestration.sent[0]!.text, "2026-12-05T06:00:00.000Z");
          assert.include(orchestration.sent[0]!.text, "find / -name needle");

          // Staying quiet for another 20 minutes does not repeat the alert.
          yield* TestClock.adjust("20 minutes");
          assert.lengthOf(orchestration.sent, 1, "one alert per stall, no repeats");
        }).pipe(Effect.provide(reactorLayer)),
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect("manual local Bot watch (t3_bot_watch_add) also gets a stall alert", () => {
  const orchestration = makeOrchestration();
  const observer = orchestration.addThread("bot:observer", {
    title: "Observer",
    botConfig: { enabled: true, muteChildren: false },
  });
  const watched = orchestration.addThread("thread:external", {
    title: "External task",
    pendingBackgroundTasks: [],
  });
  const runId = RunId.make("run:ext-1");
  watched.activeRunId = runId;
  watched.latestRunId = runId;
  orchestration.workerRuns.set(runId, {
    threadId: watched.id,
    run: activeRunOf(runId),
    messages: [],
  });

  return Effect.gen(function* () {
    yield* TestClock.setTime(START_MS);
    const bots = yield* BotService.BotService;
    yield* bots.addWatch(observer.id, { threadId: watched.id, reason: "manual" });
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
        yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS + 30_000);
        assert.lengthOf(orchestration.sent, 1);
        assert.strictEqual(orchestration.sent[0]!.threadId, observer.id);
        assert.include(orchestration.sent[0]!.text, "looks stalled");
      }).pipe(Effect.provide(reactorLayer)),
    );
  }).pipe(provideBots(orchestration));
});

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
      yield* commandOutputHub.append({
        threadId,
        itemId: activeItemId,
        chunk: "still running\n",
      });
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

      // Provider thread roster update (700s) is newer than active command output (600s).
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
      const runtime = OpenWork.layer.pipe(Layer.provideMerge(botLayer(orchestration)));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const openWork = yield* OpenWork.OpenWork;
          // 1) Local open-work item: 15m stall alert suppresses duplicate 45m OpenWork wake.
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

          // 2) Linked open-work item: 15m stall alert suppresses duplicate 45m no-activity wake
          // while the host answers, but still fires when the host stops answering for 45m.
          const remoteEnv = EnvironmentId.make("env:neon-box");
          const remoteWorker = ThreadId.make("thread:remote-neon");
          const remoteRun = RunId.make("run:remote-1");
          yield* openWork.linkedOpened({
            botThreadId: bot.id,
            environmentId: remoteEnv,
            threadId: remoteWorker,
            runId: remoteRun,
            title: "Remote Neon",
            machine: "neon-box",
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

          // 15 minutes -> local stall alert fires once.
          yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS + 30_000);
          assert.lengthOf(orchestration.sent, 1);
          assert.include(orchestration.sent[0]!.text, "looks stalled");

          // Remote host still answers at 40m -> 45m sweep sends no duplicate no-activity alert.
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
          assert.lengthOf(
            orchestration.sent,
            1,
            "neither local nor reachable linked row sends a duplicate no-activity wake",
          );

          // Now the remote host stops answering for 45 minutes -> unreachable notice STILL fires.
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
          yield* openWork.sweep;
          assert.lengthOf(orchestration.sent, 2);
          assert.include(orchestration.sent[1]!.text, "has not been reachable");

          // If the linked host later reconnects and produces fresh activity, hasStallAlerted
          // returns false so a new 15m stall alert is NOT suppressed by the old unreachable marker.
          const reconnectedAt = yield* Clock.currentTimeMillis;
          yield* openWork.linkedRead({
            botThreadId: bot.id,
            environmentId: remoteEnv,
            threadId: remoteWorker,
            runId: remoteRun,
            title: "Remote Neon",
            activityAtMs: reconnectedAt,
            waitingForInput: false,
          });
          yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS);
          assert.isFalse(
            yield* openWork.hasStallAlerted({
              botThreadId: bot.id,
              environmentId: remoteEnv,
              threadId: remoteWorker,
              lastActivityAtMs: reconnectedAt,
            }),
          );

          // 3) If a worker resumes after a 15m stall alert, completes its turn, and leaves an
          // awaited PR watch quiet for 45m, the PR-watch stall wake still fires.
          const resumeAt = START_MS + 100 * 60_000;
          yield* TestClock.setTime(resumeAt);
          worker.activeRunId = null;
          worker.pendingBackgroundTasks = [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor", awaited: true },
          ];
          yield* openWork.onDomainEvent({
            id: "ev-resume",
            type: "turn-item.updated",
            threadId: worker.id,
            occurredAt: DateTime.makeUnsafe(resumeAt),
            payload: commandTurnItem({
              threadId: worker.id,
              runId,
              command: "gh pr create",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(resumeAt)),
            }),
          } as unknown as OrchestrationV2DomainEvent);
          yield* openWork.sweep;
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
          yield* openWork.sweep;
          assert.lengthOf(orchestration.sent, 3);
          assert.include(orchestration.sent[2]!.text, "has shown no activity");
        }).pipe(Effect.provide(runtime)),
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "if OpenWork sweeps first at 45m, the active-run watcher does not send a second wake until new activity stalls again",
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
    const runId = RunId.make("run:ow-first");
    const cmdId = TurnItemId.make("item:ow-first-cmd");
    worker.activeRunId = runId;
    worker.latestRunId = runId;
    orchestration.workerRuns.set(runId, {
      threadId: worker.id,
      run: activeRunOf(runId),
      messages: [],
      turnItems: [
        commandTurnItem({
          id: cmdId,
          threadId: worker.id,
          runId,
          command: "npm test",
          updatedAt: START_ISO,
        }),
      ],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const commandOutput = yield* CommandOutputHub.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EventSink.EventSinkV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          ),
        ),
      );
      const runtime = OpenWork.layer.pipe(Layer.provideMerge(botLayer(orchestration)));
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
          // OpenWork sweeps first at 45m (e.g., right after downtime before the 30s reactor loop runs).
          yield* TestClock.adjust(OPEN_WORK_THRESHOLDS.stalledMs);
          yield* openWork.sweep;
          assert.lengthOf(orchestration.sent, 1);

          const reactorLayer = BotWake.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                orchestration.layer,
                MilestoneHub.layer,
                Layer.succeed(OpenWork.OpenWork, openWork),
                Layer.succeed(CommandOutputHub.CommandOutputHub, commandOutput),
                Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
              ),
            ),
          );
          yield* BotWake.BotWakeReactor.pipe(
            Effect.flatMap((reactor) => reactor.start()),
            Effect.provide(reactorLayer),
          );
          yield* TestClock.adjust("2 minutes");
          assert.lengthOf(
            orchestration.sent,
            1,
            "active-run watcher sees OpenWork already alerted",
          );

          // Live command output resumes without an OpenWork domain event, then stalls for 15m:
          // the watcher must alert for the new quiet stretch instead of staying suppressed.
          yield* commandOutput.append({
            threadId: worker.id,
            itemId: cmdId,
            chunk: "resumed output\n",
          });
          yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS + 60_000);
          assert.lengthOf(
            orchestration.sent,
            2,
            "new quiet stretch after resumed command output alerts once",
          );
          assert.include(orchestration.sent[1]!.text, "looks stalled");
        }).pipe(Effect.provide(runtime)),
      );
    }).pipe(provideBots(orchestration));
  },
);

it.effect(
  "nukoActiveRunActivity reads projection metadata via SQL without reloading full run payloads and scopes provider threads to activeProviderThreadId",
  () => {
    const orchestration = makeOrchestration();
    const threadId = ThreadId.make("worker:sql-meta");
    const runId = RunId.make("run:sql-meta");
    const activeCmdId = TurnItemId.make("item:sql-cmd-live");
    const oldProviderThreadId = ProviderThreadId.make("pt:old-provider");
    const activeProviderThreadId = ProviderThreadId.make("pt:active-provider");
    const cmdIso = "2026-12-05T05:43:00.000Z";
    const msgIso = "2026-12-05T05:42:00.000Z";

    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-05T05:46:00.000Z"));
      const sql = yield* SqlClient;
      const commandOutput = yield* CommandOutputHub.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EventSink.EventSinkV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          ),
        ),
      );

      // Fallback path also scopes providerThreads to shell.activeProviderThreadId.
      const fallbackActivity = yield* nukoActiveRunActivity({
        readRecords: () =>
          Effect.succeed({
            turnItems: [],
            messages: [],
            providerThreads: [
              {
                id: oldProviderThreadId,
                updatedAt: DateTime.makeUnsafe("2026-12-05T05:45:00.000Z"),
                pendingBackgroundTasks: [
                  { taskId: "old-task", kind: "background_task", awaited: true },
                ],
              } as unknown as OrchestrationV2ProviderThread,
              {
                id: activeProviderThreadId,
                updatedAt: DateTime.makeUnsafe(START_ISO),
                pendingBackgroundTasks: [],
              } as unknown as OrchestrationV2ProviderThread,
            ],
          }),
        commandOutput,
        threadId,
        shell: {
          blockedOnThreadWait: false,
          pendingBackgroundTasks: [],
          activeProviderThreadId,
        },
        activeRun: activeRunOf(runId),
      });
      assert.isUndefined(fallbackActivity.nukoAwaitingBackgroundWork);
      assert.strictEqual(fallbackActivity.nukoLastActivityAt, START_ISO);

      // SQL metadata path reads indexed columns only and never calls readRecords.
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
          ${activeCmdId},
          ${threadId},
          ${runId},
          1,
          'command_execution',
          'running',
          ${cmdIso},
          ${JSON.stringify({ input: "find / -name needle", output: "x".repeat(4096) })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'msg:sql-1', ${threadId}, ${runId}, 'assistant', 0, ${msgIso}, ${msgIso}, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES
          (
            ${oldProviderThreadId},
            ${threadId},
            'codex',
            'ready',
            '2026-12-05T05:50:00.000Z',
            ${JSON.stringify({
              pendingBackgroundTasks: [
                { taskId: "stale-bg", kind: "background_task", awaited: true },
              ],
            })}
          ),
          (
            ${activeProviderThreadId},
            ${threadId},
            'claudeAgent',
            'ready',
            ${START_ISO},
            ${JSON.stringify({ pendingBackgroundTasks: [] })}
          )
      `;

      yield* commandOutput.append({
        threadId,
        itemId: activeCmdId,
        chunk: "still searching\n",
      });

      const sqlActivity = yield* nukoActiveRunActivity({
        sql,
        readRecords: () => Effect.die(new Error("must not reload full run payloads")),
        commandOutput,
        threadId,
        shell: {
          blockedOnThreadWait: false,
          pendingBackgroundTasks: [],
          activeProviderThreadId,
        },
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
    }).pipe(provideBots(orchestration));
  },
);

it.effect.each(["completed", "failed", "interrupted"] as const)(
  "a launched local worker ending as %s and sitting idle wakes its Bot once via recovery without a duplicate stall wake",
  (outcome) => {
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
    const runId = RunId.make(`run:${outcome}`);
    worker.activeRunId = null;
    worker.latestRunId = runId;
    orchestration.workerRuns.set(runId, {
      threadId: worker.id,
      run: {
        ...activeRunOf(runId),
        status: outcome,
        completedAt: DateTime.makeUnsafe(START_ISO),
      },
      messages: [],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      const sql = yield* SqlClient;
      yield* nukoStageWorkerEnds(sql, [
        {
          sequence: 1,
          event: {
            type: "run.updated",
            payload: {
              ...orchestration.workerRuns.get(runId)!.run,
              threadId: worker.id,
            },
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
          // No live milestone emitted: reactor recovery wakes the Bot once and stays quiet past stall threshold.
          yield* (yield* BotWake.BotWakeReactor).start();
          yield* TestClock.adjust(WORKER_STALL_THRESHOLD_MS + 60_000);
          assert.lengthOf(orchestration.sent, 1);
          assert.strictEqual(orchestration.sent[0]!.threadId, bot.id);
          assert.include(orchestration.sent[0]!.text, `turn ${outcome}.`);
        }).pipe(Effect.provide(reactorLayer)),
      );
    }).pipe(provideBots(orchestration));
  },
);
