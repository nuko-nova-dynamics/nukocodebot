import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ProjectionStoreReadError,
  type ProjectionStoreV2,
} from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { parseRateTable } from "../../usage/usagePricing.ts";
import { parseDreamProposals } from "../memory/dreamFactCheck.ts";
import { isTrivialTurnQuery } from "../memory/turnMemory.ts";
import { nukoSensitiveArea } from "../pullRequests/mergeGate.ts";
import {
  DREAM_BENCHMARK_CASES,
  EFFICIENCY_BENCHMARK_CASES,
  KNOWLEDGE_BENCHMARK_CASES,
  RSI_BENCHMARK_SUITES,
  SOFTWARE_BENCHMARK_CASES,
  getBenchmarkCasesBySplit,
} from "./holdoutCases.ts";
import { computeEffectiveConfidence, listWeaknesses, readTelemetrySummary } from "./store.ts";
import {
  FALLBACK_MODEL_RATES,
  classifyTelemetryCategory,
  estimateTurnUsdCost,
  handleOrchestrationDomainEventForRsi,
  recordTurnTelemetryAndDetectWeaknesses,
} from "./telemetry.ts";

const T0 = "2026-12-08T06:00:00.000Z";
const T0_DT = DateTime.makeUnsafe(T0);
const T1_DT = DateTime.makeUnsafe("2026-12-08T06:00:12.500Z");

const makeThread = (
  overrides: Partial<OrchestrationV2AppThread> & { readonly id: ThreadId },
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  projectId: ProjectId.make("proj-rsi"),
  title: "Bot Alpha",
  providerInstanceId: ProviderInstanceId.make("claude-default"),
  modelSelection: {
    instanceId: ProviderInstanceId.make("claude-default"),
    model: "claude-sonnet-4-5",
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: ProviderThreadId.make("pt-1"),
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: overrides.id,
  },
  forkedFrom: null,
  createdAt: T0_DT,
  updatedAt: T0_DT,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const makeProviderTurnEvent = (
  threadId: ThreadId,
  turnOverrides: Partial<OrchestrationV2ProviderTurn> & { readonly id: ProviderTurnId },
  eventOverrides?: Partial<
    Extract<OrchestrationV2DomainEvent, { readonly type: "provider-turn.updated" }>
  >,
): Extract<OrchestrationV2DomainEvent, { readonly type: "provider-turn.updated" }> => ({
  id: EventId.make(`evt:${turnOverrides.id}`),
  type: "provider-turn.updated",
  threadId,
  runId: RunId.make("run-1"),
  occurredAt: T1_DT,
  payload: {
    providerThreadId: ProviderThreadId.make("pthread-1"),
    nodeId: NodeId.make("node-1"),
    runAttemptId: RunAttemptId.make("attempt-1"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: T0_DT,
    completedAt: T1_DT,
    ...turnOverrides,
  },
  ...eventOverrides,
});

const makeMockProjections = (input: {
  readonly threads: ReadonlyMap<ThreadId, OrchestrationV2AppThread>;
  readonly turnItemsByThread?: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>;
  readonly failFindThread?: boolean;
  readonly failGetThreadRecords?: boolean;
}): ProjectionStoreV2["Service"] =>
  ({
    findThread: (threadId: ThreadId) =>
      input.failFindThread === true
        ? Effect.fail(new ProjectionStoreReadError({ threadId }))
        : Effect.succeed(input.threads.get(threadId) ?? null),
    getThreadRecords: (threadId: ThreadId) => {
      if (input.failGetThreadRecords === true) {
        return Effect.fail(new ProjectionStoreReadError({ threadId }));
      }
      const thread = input.threads.get(threadId);
      return Effect.succeed({
        thread,
        turnItems: input.turnItemsByThread?.get(threadId) ?? [],
      });
    },
  }) as unknown as ProjectionStoreV2["Service"];

describe("Nuko RSI telemetry & cost observer", () => {
  it("prices turns via LiteLLM rateTable when available and falls back to grounded model rates", () => {
    const rateTable = parseRateTable({
      "custom-sonnet": {
        input_cost_per_token: 4 / 1_000_000,
        output_cost_per_token: 20 / 1_000_000,
        cache_read_input_token_cost: 0.4 / 1_000_000,
        cache_creation_input_token_cost: 5 / 1_000_000,
      },
    });

    // 100k total input = 50k uncached + 40k cached + 10k cacheCreation; 10k output
    const fromTable = estimateTurnUsdCost({
      model: "custom-sonnet",
      inputTokens: 100_000,
      outputTokens: 10_000,
      cachedTokens: 40_000,
      cacheCreationTokens: 10_000,
      rateTable,
    });
    // 50k*4e-6 (0.2) + 40k*0.4e-6 (0.016) + 10k*5e-6 (0.05) + 10k*20e-6 (0.2) = 0.466
    assert.strictEqual(fromTable, 0.466);

    // Fallback rates across all supported families even without rateTable
    for (const family of [
      "claude-sonnet",
      "claude-opus",
      "claude-haiku",
      "gpt-5",
      "gpt-4",
      "gemini-2.5",
      "gemini-4",
    ]) {
      assert.isDefined(FALLBACK_MODEL_RATES[family]);
      const cost = estimateTurnUsdCost({
        model: `provider/${family}-latest`,
        inputTokens: 10_000,
        outputTokens: 2_000,
        cachedTokens: 2_000,
      });
      assert.isAbove(cost, 0);
      assert.isTrue(Number.isFinite(cost));
    }

    // Claude Sonnet exact fallback math: 8k uncached * 3e-6 + 2k cached * 0.3e-6 + 1k out * 15e-6
    const sonnetCost = estimateTurnUsdCost({
      model: "anthropic/claude-sonnet-4-5",
      inputTokens: 10_000,
      cachedTokens: 2_000,
      outputTokens: 1_000,
    });
    assert.strictEqual(sonnetCost, 0.0396);

    // Never returns NaN or negative, and rounds cleanly to 6 decimal places
    assert.strictEqual(
      estimateTurnUsdCost({
        model: "claude-opus-4",
        inputTokens: Number.NaN,
        outputTokens: -500,
        cachedTokens: Number.POSITIVE_INFINITY,
      }),
      0,
    );
    const tiny = estimateTurnUsdCost({
      model: "claude-haiku-4-5",
      inputTokens: 3,
      outputTokens: 1,
    });
    assert.strictEqual(tiny, 0.000006);
  });

  it("classifies dream, experiment, routine, worker/subagent, and direct bot chat categories", () => {
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: true,
        title: "Nightly dream",
        scheduledTaskId: "task-123",
      }),
      "dream",
    );
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: false,
        title: "Consolidation",
        scheduledTaskId: "dream:bot-1",
      }),
      "dream",
    );
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: false,
        title: "Worker run",
        isSubagent: true,
        isRsiExperiment: true,
      }),
      "experiment",
    );
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: false,
        title: "[RSI] Experiment: memory dedup",
      }),
      "experiment",
    );
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: true,
        title: "Morning brief",
        scheduledTaskId: "sched-morning-brief",
      }),
      "routine",
    );
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: false,
        title: "Fix server migration",
      }),
      "worker",
    );
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: true,
        title: "Subtask",
        isSubagent: true,
      }),
      "worker",
    );
    assert.strictEqual(
      classifyTelemetryCategory({
        isBotThread: true,
        title: "Chief",
      }),
      "chat",
    );
  });

  it.effect(
    "records telemetry, computes cost, and detects single-turn, rolling-window, stall, failure, and noisy-recall weaknesses",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const botId = ThreadId.make("bot-rsi-telemetry");
        const workerId = ThreadId.make("worker-rsi-telemetry");

        // 1. Clean turn below thresholds produces zero weaknesses
        const r1 = yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "t-1",
          botThreadId: botId,
          threadId: botId,
          category: "chat",
          model: "claude-sonnet-4-5",
          inputTokens: 10_000,
          outputTokens: 1_000,
          cachedTokens: 2_000,
          toolErrors: 1,
          recallInjectedChars: 1_500,
          recallStaleFiltered: 1,
          recallDuplicatesFiltered: 1, // total filtered 2 < 3 -> no noisy recall
          outcome: "completed",
          createdAt: "2026-12-08T05:00:00.000Z",
        });
        assert.isTrue(r1.recorded);
        assert.strictEqual(r1.usdCost, 0.0396);
        assert.strictEqual(r1.weaknessesUpdated, 0);

        // 2. Two more turns (total 3 turns, 1 error total): still < 4 turns, no rolling trigger
        yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "t-2",
          botThreadId: botId,
          threadId: botId,
          category: "chat",
          model: "gpt-5",
          inputTokens: 4_000,
          outputTokens: 500,
          toolErrors: 0,
          outcome: "completed",
          createdAt: "2026-12-08T05:05:00.000Z",
        });
        const r3 = yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "t-3",
          botThreadId: botId,
          threadId: botId,
          category: "chat",
          model: "gpt-5",
          inputTokens: 4_000,
          outputTokens: 500,
          toolErrors: 1, // 2 errors across 3 turns, still < 4 turns
          outcome: "completed",
          createdAt: "2026-12-08T05:10:00.000Z",
        });
        assert.strictEqual(r3.weaknessesUpdated, 0);

        // 3. 4th turn with 0 errors: rolling rate = 2 / 4 = 0.50 >= 0.35 with >= 4 turns!
        const r4 = yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "t-4",
          botThreadId: botId,
          threadId: botId,
          category: "chat",
          model: "gpt-5",
          inputTokens: 4_000,
          outputTokens: 500,
          toolErrors: 0,
          outcome: "completed",
          createdAt: "2026-12-08T05:15:00.000Z",
        });
        assert.strictEqual(r4.weaknessesUpdated, 1);

        // 4. Turn triggering all four weakness types simultaneously
        const r5 = yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "t-5",
          botThreadId: botId,
          threadId: workerId,
          category: "worker",
          model: "claude-opus-4",
          inputTokens: 5_000,
          outputTokens: 500,
          usdCost: 0.123456,
          toolErrors: 2,
          stallOccurred: true,
          recallInjectedChars: 1_450,
          recallStaleFiltered: 2,
          recallDuplicatesFiltered: 1,
          outcome: "failed",
          createdAt: "2026-12-08T05:20:00.000Z",
        });
        assert.strictEqual(r5.usdCost, 0.123456);
        assert.strictEqual(r5.weaknessesUpdated, 4);

        // 5. Interrupted turn bumps failure weakness frequency without creating duplicates
        const r6 = yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "t-6",
          botThreadId: botId,
          threadId: botId,
          category: "dream",
          model: "claude-sonnet-4-5",
          inputTokens: 2_000,
          outputTokens: 200,
          toolErrors: 0,
          outcome: "interrupted",
          createdAt: "2026-12-08T05:25:00.000Z",
        });
        // rolling errors = 4 / 6 = 0.67 >= 0.35 -> high-tool-errors + turn-failures = 2
        assert.strictEqual(r6.weaknessesUpdated, 2);

        const weaknesses = yield* listWeaknesses(sql, botId);
        const byFp = new Map(weaknesses.map((w) => [w.fingerprint, w]));
        assert.strictEqual(byFp.size, 4);

        const toolErrWk = byFp.get("telemetry:high-tool-errors");
        assert.isDefined(toolErrWk);
        assert.strictEqual(toolErrWk.domain, "behavior");
        assert.strictEqual(toolErrWk.source, "telemetry");
        assert.strictEqual(toolErrWk.severity, 3);
        assert.strictEqual(toolErrWk.frequency, 3);

        const stallWk = byFp.get("telemetry:worker-stalls");
        assert.isDefined(stallWk);
        assert.strictEqual(stallWk.domain, "software");
        assert.strictEqual(stallWk.severity, 4);
        assert.strictEqual(stallWk.frequency, 1);

        const failWk = byFp.get("telemetry:turn-failures");
        assert.isDefined(failWk);
        assert.strictEqual(failWk.domain, "software");
        assert.strictEqual(failWk.severity, 3);
        assert.strictEqual(failWk.frequency, 2);

        const recallWk = byFp.get("telemetry:noisy-memory-recall");
        assert.isDefined(recallWk);
        assert.strictEqual(recallWk.domain, "memory");
        assert.strictEqual(recallWk.severity, 2);
        assert.strictEqual(recallWk.frequency, 1);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "handles OrchestrationV2 provider-turn.updated events for bots, grouped workers, and subagent children while skipping regular threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const botId = ThreadId.make("bot-main");
        const groupedWorkerId = ThreadId.make("worker-grouped");
        const subagentId = ThreadId.make("subagent-child");
        const regularThreadId = ThreadId.make("regular-user-thread");

        const botThread = makeThread({
          id: botId,
          title: "Chief Bot",
          botConfig: { enabled: true, muteChildren: false, chief: true },
        });
        const groupedWorker = makeThread({
          id: groupedWorkerId,
          title: "Fix flaky parser",
          groupedUnderThreadId: botId,
          botConfig: null,
        });
        const subagentChild = makeThread({
          id: subagentId,
          title: "Explore telemetry schema",
          botConfig: null,
          lineage: {
            parentThreadId: botId,
            relationshipToParent: "subagent",
            rootThreadId: botId,
          },
        });
        const regularThread = makeThread({
          id: regularThreadId,
          title: "Ordinary user chat",
          botConfig: null,
        });

        const botTurnId = ProviderTurnId.make("pt-bot-1");
        const routineTurnId = ProviderTurnId.make("pt-bot-routine");
        const turnItemsByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>([
          [
            botId,
            [
              {
                id: TurnItemId.make("item-cmd-fail-1"),
                threadId: botId,
                runId: RunId.make("run-1"),
                nodeId: NodeId.make("node-1"),
                providerThreadId: ProviderThreadId.make("pthread-1"),
                providerTurnId: botTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: "vp test",
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "command_execution",
                input: "vp test",
                exitCode: 1,
              },
              {
                id: TurnItemId.make("item-tool-fail-2"),
                threadId: botId,
                runId: RunId.make("run-1"),
                nodeId: NodeId.make("node-1"),
                providerThreadId: ProviderThreadId.make("pthread-1"),
                providerTurnId: botTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "mcp tool",
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "dynamic_tool",
                toolName: "t3_thread_read",
                input: {},
              },
              {
                id: TurnItemId.make("item-compaction"),
                threadId: botId,
                runId: RunId.make("run-1"),
                nodeId: NodeId.make("node-1"),
                providerThreadId: ProviderThreadId.make("pthread-1"),
                providerTurnId: botTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 3,
                status: "completed",
                title: "Compacted",
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "compaction",
                driver: null,
              },
              {
                id: TurnItemId.make("item-routine-msg"),
                threadId: botId,
                runId: RunId.make("run-routine"),
                nodeId: NodeId.make("node-2"),
                providerThreadId: ProviderThreadId.make("pthread-1"),
                providerTurnId: routineTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 4,
                status: "completed",
                title: null,
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "user_message",
                createdBy: "agent",
                creationSource: "server",
                messageId: MessageId.make("msg-routine-1"),
                scheduledTaskId: ScheduledTaskId.make("sched-morning-check"),
                inputIntent: "turn_start",
                text: "Run morning check",
                attachments: [],
              },
            ],
          ],
        ]);

        const projections = makeMockProjections({
          threads: new Map([
            [botId, botThread],
            [groupedWorkerId, groupedWorker],
            [subagentId, subagentChild],
            [regularThreadId, regularThread],
          ]),
          turnItemsByThread,
        });

        const updatedBots: Array<ThreadId> = [];
        const handleEvent = handleOrchestrationDomainEventForRsi({
          sql,
          projections,
          onUpdated: (id) =>
            Effect.sync(() => {
              updatedBots.push(id);
            }),
        });

        // Ignored: running turn (non-terminal)
        yield* handleEvent(
          makeProviderTurnEvent(botId, {
            id: ProviderTurnId.make("pt-running"),
            status: "running",
            completedAt: null,
          }),
        );
        assert.lengthOf(updatedBots, 0);

        // Ignored: regular non-Bot thread
        yield* handleEvent(
          makeProviderTurnEvent(regularThreadId, {
            id: ProviderTurnId.make("pt-regular"),
            status: "completed",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 2_000,
              outputTokens: 300,
              hasSubagents: false,
            },
          }),
        );
        assert.lengthOf(updatedBots, 0);

        // Recorded: direct Bot turn with 2 failed tool items + compaction
        yield* handleEvent(
          makeProviderTurnEvent(botId, {
            id: botTurnId,
            status: "completed",
            model: "claude-sonnet-4-5",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 12_000,
              outputTokens: 1_500,
              cachedInputTokens: 4_000,
              cacheCreationTokens: 1_000,
              hasSubagents: false,
            },
          }),
        );

        // Recorded: grouped worker turn using fallback `tokenUsage`
        yield* handleEvent(
          makeProviderTurnEvent(groupedWorkerId, {
            id: ProviderTurnId.make("pt-worker-1"),
            status: "failed",
            tokenUsage: {
              usedTokens: 6_000,
              inputTokens: 5_000,
              outputTokens: 1_000,
              cachedInputTokens: 1_000,
              updatedAt: T0,
            },
          }),
        );

        // Recorded: subagent child turn resolved via `lineage.parentThreadId`
        yield* handleEvent(
          makeProviderTurnEvent(subagentId, {
            id: ProviderTurnId.make("pt-subagent-1"),
            status: "completed",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 3_000,
              outputTokens: 400,
              hasSubagents: false,
            },
          }),
        );

        // Recorded: routine turn classified via user_message.scheduledTaskId
        yield* handleEvent(
          makeProviderTurnEvent(
            botId,
            {
              id: routineTurnId,
              status: "completed",
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "complete",
                inputTokens: 2_000,
                outputTokens: 250,
                hasSubagents: false,
              },
            },
            { runId: RunId.make("run-routine") },
          ),
        );

        assert.deepStrictEqual(updatedBots, [botId, botId, botId, botId]);

        const rows = yield* sql<{
          readonly id: string;
          readonly category: string;
          readonly tool_errors: number;
          readonly compaction_occurred: number;
          readonly duration_ms: number;
        }>`
          SELECT id, category, tool_errors, compaction_occurred, duration_ms
          FROM nuko_rsi_telemetry
          WHERE bot_thread_id = ${botId}
          ORDER BY id ASC
        `;
        assert.lengthOf(rows, 4);
        const byId = new Map(rows.map((r) => [r.id, r]));
        assert.strictEqual(byId.get("turn:pt-bot-1")?.category, "chat");
        assert.strictEqual(byId.get("turn:pt-bot-1")?.tool_errors, 2);
        assert.strictEqual(byId.get("turn:pt-bot-1")?.compaction_occurred, 1);
        assert.strictEqual(byId.get("turn:pt-bot-1")?.duration_ms, 12_500);
        assert.strictEqual(byId.get("turn:pt-worker-1")?.category, "worker");
        assert.strictEqual(byId.get("turn:pt-subagent-1")?.category, "worker");
        assert.strictEqual(byId.get("turn:pt-bot-routine")?.category, "routine");

        const weaknesses = yield* listWeaknesses(sql, botId);
        const fps = new Set(weaknesses.map((w) => w.fingerprint));
        assert.isTrue(fps.has("telemetry:high-tool-errors"));
        assert.isTrue(fps.has("telemetry:turn-failures"));

        // Verify summary query works cleanly
        const summary = yield* readTelemetrySummary(sql, botId, 24 * 365 * 10);
        assert.strictEqual(summary.totalTurns, 4);
        assert.strictEqual(summary.compactionCount, 1);
        assert.isAbove(summary.totalUsdCost, 0);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("fails safe when projection reads or onUpdated callbacks error", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const botId = ThreadId.make("bot-failsafe");
      const botThread = makeThread({
        id: botId,
        botConfig: { enabled: true, muteChildren: false, chief: true },
      });

      // Case 1: findThread fails -> must resolve to void without throwing
      const handlerFindFail = handleOrchestrationDomainEventForRsi({
        sql,
        projections: makeMockProjections({
          threads: new Map(),
          failFindThread: true,
        }),
      });
      yield* handlerFindFail(makeProviderTurnEvent(botId, { id: ProviderTurnId.make("pt-err-1") }));

      // Case 2: getThreadRecords fails + onUpdated dies -> telemetry still recorded, no crash
      const handlerPartialFail = handleOrchestrationDomainEventForRsi({
        sql,
        projections: makeMockProjections({
          threads: new Map([[botId, botThread]]),
          failGetThreadRecords: true,
        }),
        onUpdated: () => Effect.die(new Error("boom")),
      });
      yield* handlerPartialFail(
        makeProviderTurnEvent(botId, {
          id: ProviderTurnId.make("pt-err-2"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 1_000,
            outputTokens: 200,
            hasSubagents: false,
          },
        }),
      );

      const rows = yield* sql<{ readonly id: string }>`
        SELECT id FROM nuko_rsi_telemetry WHERE bot_thread_id = ${botId}
      `;
      assert.deepStrictEqual(
        rows.map((r) => r.id),
        ["turn:pt-err-2"],
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("includes turnTokenUsage.otherUsage in RSI token and USD budget accounting", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const botId = ThreadId.make("bot-other-usage");
      const botThread = makeThread({
        id: botId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-sonnet-4-5",
        },
        botConfig: { enabled: true, muteChildren: false, chief: true },
      });

      const handler = handleOrchestrationDomainEventForRsi({
        sql,
        projections: makeMockProjections({ threads: new Map([[botId, botThread]]) }),
      });

      yield* handler(
        makeProviderTurnEvent(botId, {
          id: ProviderTurnId.make("pt-subagent-ledger"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 74_167,
            outputTokens: 236,
            hasSubagents: true,
            otherUsage: {
              inputTokens: 87_409,
              outputTokens: 335,
            },
          },
        }),
      );

      const rows = yield* sql<{
        readonly input_tokens: number;
        readonly output_tokens: number;
        readonly usd_cost: number;
      }>`
        SELECT input_tokens, output_tokens, usd_cost
        FROM nuko_rsi_telemetry
        WHERE id = 'turn:pt-subagent-ledger'
      `;
      assert.lengthOf(rows, 1);
      assert.strictEqual(rows[0]!.input_tokens, 74_167 + 87_409);
      assert.strictEqual(rows[0]!.output_tokens, 236 + 335);
      const expectedCost = estimateTurnUsdCost({
        model: "claude-sonnet-4-5",
        inputTokens: 74_167 + 87_409,
        outputTokens: 236 + 335,
      });
      assert.strictEqual(rows[0]!.usd_cost, expectedCost);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect(
    "classifies trigger_kind from the initiating item so user steers keep wake and stop-hooks keep user",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const botId = ThreadId.make("bot-trigger-initiating");
        const botThread = makeThread({
          id: botId,
          botConfig: { enabled: true, muteChildren: false, chief: true },
        });
        const wakeTurnId = ProviderTurnId.make("pt-wake-steered");
        const userTurnId = ProviderTurnId.make("pt-user-stophook");
        const turnItemsByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>([
          [
            botId,
            [
              // Deliberately supply steer (ordinal 2) before wake notification (ordinal 1) to verify ordinal sort.
              {
                id: TurnItemId.make("item-steer-later"),
                threadId: botId,
                runId: RunId.make("run-wake"),
                nodeId: NodeId.make("node-wake"),
                providerThreadId: ProviderThreadId.make("pthread-w"),
                providerTurnId: wakeTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: null,
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "user_message",
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("msg-steer-1"),
                inputIntent: "steer",
                text: "Also check staging while you're in there",
                attachments: [],
              },
              {
                id: TurnItemId.make("item-wake-first"),
                threadId: botId,
                runId: RunId.make("run-wake"),
                nodeId: NodeId.make("node-wake"),
                providerThreadId: ProviderThreadId.make("pthread-w"),
                providerTurnId: wakeTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Worker finished",
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "notification",
                source: { kind: "background_task" },
                outcome: "completed",
                summary: "Worker thread completed",
              },
              // Interactive user turn (ordinal 1) followed by Claude stop-hook notification (nativeItemRef !== null).
              {
                id: TurnItemId.make("item-user-first"),
                threadId: botId,
                runId: RunId.make("run-user"),
                nodeId: NodeId.make("node-user"),
                providerThreadId: ProviderThreadId.make("pthread-u"),
                providerTurnId: userTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "user_message",
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("msg-user-1"),
                inputIntent: "turn_start",
                text: "Summarize today's deploys",
                attachments: [],
              },
              {
                id: TurnItemId.make("item-stophook-later"),
                threadId: botId,
                runId: RunId.make("run-user"),
                nodeId: NodeId.make("node-user"),
                providerThreadId: ProviderThreadId.make("pthread-u"),
                providerTurnId: userTurnId,
                nativeItemRef: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  nativeId: "hook-stop-1",
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "Stop hook",
                startedAt: T0_DT,
                completedAt: T1_DT,
                updatedAt: T1_DT,
                type: "notification",
                source: { kind: "system" },
                outcome: "completed",
                summary: "Stop hook continuation",
              },
            ],
          ],
        ]);

        const handler = handleOrchestrationDomainEventForRsi({
          sql,
          projections: makeMockProjections({
            threads: new Map([[botId, botThread]]),
            turnItemsByThread,
          }),
        });

        yield* handler(makeProviderTurnEvent(botId, { id: wakeTurnId }));
        yield* handler(makeProviderTurnEvent(botId, { id: userTurnId }));

        const rows = yield* sql<{ readonly id: string; readonly trigger_kind: string }>`
          SELECT id, trigger_kind
          FROM nuko_rsi_telemetry
          WHERE bot_thread_id = ${botId}
          ORDER BY id ASC
        `;
        assert.deepStrictEqual(rows, [
          { id: "turn:pt-user-stophook", trigger_kind: "user" },
          { id: "turn:pt-wake-steered", trigger_kind: "wake" },
        ]);

        // R5-7: A user follow-up turn inside a thread previously created by a heartbeat routine
        // must be classified as "user" (initiating input takes precedence over thread routine history).
        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_routines (
            task_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS nuko_routine_runs (
            occurrence_id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            thread_id TEXT,
            started_at TEXT NOT NULL
          )
        `;
        const hbWorkerId = ThreadId.make("worker-hb-followup");
        yield* sql`INSERT OR REPLACE INTO nuko_routines (task_id, kind) VALUES ('task-hb-1', 'heartbeat')`;
        yield* sql`
          INSERT OR REPLACE INTO nuko_routine_runs (occurrence_id, task_id, thread_id, started_at)
          VALUES ('occ-hb-1', 'task-hb-1', ${hbWorkerId}, '2026-12-08T10:00:00.000Z')
        `;
        const hbWorkerThread = makeThread({
          id: hbWorkerId,
          botConfig: null,
          lineage: {
            parentThreadId: botId,
            rootThreadId: botId,
            relationshipToParent: null,
          },
        });
        const followupTurnId = ProviderTurnId.make("pt-user-in-hb-worker");
        const hbHandler = handleOrchestrationDomainEventForRsi({
          sql,
          projections: makeMockProjections({
            threads: new Map([
              [botId, botThread],
              [hbWorkerId, hbWorkerThread],
            ]),
            turnItemsByThread: new Map([
              [
                hbWorkerId,
                [
                  {
                    id: TurnItemId.make("item-hb-user-followup"),
                    threadId: hbWorkerId,
                    runId: RunId.make("run-hb-user"),
                    nodeId: NodeId.make("node-hb-user"),
                    providerThreadId: ProviderThreadId.make("pthread-hb"),
                    providerTurnId: followupTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "completed",
                    title: null,
                    startedAt: T0_DT,
                    completedAt: T1_DT,
                    updatedAt: T1_DT,
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: MessageId.make("msg-hb-followup"),
                    inputIntent: "turn_start",
                    text: "Can you inspect that alert closer?",
                    attachments: [],
                  },
                ],
              ],
            ]),
          }),
        });
        yield* hbHandler(makeProviderTurnEvent(hbWorkerId, { id: followupTurnId }));
        const hbFollowupRow = yield* sql<{ readonly trigger_kind: string }>`
          SELECT trigger_kind FROM nuko_rsi_telemetry WHERE id = 'turn:pt-user-in-hb-worker'
        `;
        assert.deepStrictEqual(hbFollowupRow, [{ trigger_kind: "user" }]);
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});

describe("Nuko RSI protected holdout benchmark fixtures", () => {
  it("provides unique train and holdout cases across all 7 RSI domains", () => {
    const domains = Object.keys(RSI_BENCHMARK_SUITES) as Array<keyof typeof RSI_BENCHMARK_SUITES>;
    assert.deepStrictEqual(domains, [
      "memory",
      "dreaming",
      "knowledge",
      "behavior",
      "software",
      "autonomy",
      "efficiency",
    ]);

    const seenIds = new Set<string>();
    for (const domain of domains) {
      const cases: ReadonlyArray<{ readonly id: string; readonly split: "train" | "holdout" }> =
        RSI_BENCHMARK_SUITES[domain];
      const train = getBenchmarkCasesBySplit(cases, "train");
      const holdout = getBenchmarkCasesBySplit(cases, "holdout");
      assert.isAtLeast(train.length, 2, `${domain} should have at least 2 train cases`);
      assert.isAtLeast(holdout.length, 2, `${domain} should have at least 2 holdout cases`);
      for (const entry of cases) {
        assert.isFalse(seenIds.has(entry.id), `duplicate case id: ${entry.id}`);
        seenIds.add(entry.id);
      }
    }
  });

  it("aligns dreaming, knowledge, software, and efficiency fixtures with live Nuko guards", () => {
    for (const dreamCase of DREAM_BENCHMARK_CASES) {
      const parsed = parseDreamProposals(
        dreamCase.rawReply,
        dreamCase.ownerMessages,
        new Set(dreamCase.allowedNoteSlugs),
        { suppressedFingerprints: new Set(dreamCase.recentFingerprints) },
      );
      assert.isNotNull(parsed, dreamCase.id);
      assert.lengthOf(parsed.learned, dreamCase.expectedAcceptedLearned, dreamCase.id);
      assert.lengthOf(parsed.outdated, dreamCase.expectedAcceptedOutdated, dreamCase.id);
      assert.lengthOf(parsed.rejected, dreamCase.expectedRejectedCount, dreamCase.id);
    }

    for (const knowCase of KNOWLEDGE_BENCHMARK_CASES) {
      const nowMs = Date.parse(knowCase.nowIso);
      for (const item of knowCase.items) {
        const eff = computeEffectiveConfidence({
          confidence: item.confidence,
          verifiedAt: item.verifiedAt,
          freshnessDays: item.freshnessDays,
          expiresAt: item.expiresAt,
          status: item.status,
          nowMs,
        });
        const minExpected = knowCase.expectedMinEffectiveConfidence[item.id];
        if (minExpected !== undefined) {
          assert.isAtLeast(eff, minExpected, `${knowCase.id}:${item.id}`);
        }
        const maxExpected = knowCase.expectedMaxEffectiveConfidence[item.id];
        if (maxExpected !== undefined) {
          assert.isAtMost(eff, maxExpected, `${knowCase.id}:${item.id}`);
        }
      }
    }

    const authCase = SOFTWARE_BENCHMARK_CASES.find(
      (entry) => entry.id === "sw-holdout-sensitive-area-auth",
    );
    assert.isDefined(authCase);
    assert.strictEqual(nukoSensitiveArea(authCase.targetPaths[0]!), "auth");

    for (const effCase of EFFICIENCY_BENCHMARK_CASES) {
      assert.strictEqual(isTrivialTurnQuery(effCase.query), effCase.expectedSkipRecall, effCase.id);
    }
  });
});
