import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
  computeCostPerResolvedTask,
  estimateTurnPricing,
  estimateTurnUsdCost,
  handleOrchestrationDomainEventForRsi,
  recordTurnTelemetryAndDetectWeaknesses,
  resolveOwningBotThreadId,
  resolvePricingModelAlias,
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

    // Unlisted model (e.g. Ollama) with empty rate table must NOT fabricate fallback USD pricing.
    const unlistedOllama = estimateTurnPricing({
      model: "ollama/qwen3:32b",
      inputTokens: 25_000,
      outputTokens: 2_000,
      rateTable: new Map(),
    });
    assert.strictEqual(unlistedOllama.usdPricingAvailable, false);
    assert.strictEqual(unlistedOllama.usdCost, 0);
    assert.strictEqual(unlistedOllama.cacheSavingsUsd, 0);

    // Explicit $0 known model in the rate table stays priced as available with $0 cost.
    const freeModelTable = parseRateTable({
      "ollama/qwen3:32b": {
        input_cost_per_token: 0,
        output_cost_per_token: 0,
      },
    });
    const knownFreeModel = estimateTurnPricing({
      model: "ollama/qwen3:32b",
      inputTokens: 25_000,
      outputTokens: 2_000,
      rateTable: freeModelTable,
    });
    assert.strictEqual(knownFreeModel.usdPricingAvailable, true);
    assert.strictEqual(knownFreeModel.usdCost, 0);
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

        // 3. 4th turn with an error: rolling rate = 3 / 4 = 0.75 >= 0.35 with >= 4 turns!
        const r4 = yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "t-4",
          botThreadId: botId,
          threadId: botId,
          category: "chat",
          model: "gpt-5",
          inputTokens: 4_000,
          outputTokens: 500,
          toolErrors: 1,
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
        // The turn had no tool error of its own, so only turn-failures counts it.
        assert.strictEqual(r6.weaknessesUpdated, 1);

        const weaknesses = yield* listWeaknesses(sql, botId);
        const byFp = new Map(weaknesses.map((w) => [w.fingerprint, w]));
        assert.strictEqual(byFp.size, 4);

        const toolErrWk = byFp.get("telemetry:high-tool-errors");
        assert.isDefined(toolErrWk);
        assert.strictEqual(toolErrWk.domain, "behavior");
        assert.strictEqual(toolErrWk.source, "telemetry");
        assert.strictEqual(toolErrWk.severity, 3);
        assert.strictEqual(toolErrWk.frequency, 2);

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

  it.effect(
    "restores telemetry for linked worker threads and linked subagents via linkOrigin.nukoBotThreadId while excluding user forks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const remoteBotId = ThreadId.make("bot-laptop-nico");
        const linkedRootWorkerId = ThreadId.make("worker-laptop-root");
        const linkedSubagentDirectId = ThreadId.make("worker-laptop-sub-direct");
        const linkedSubagentInheritedId = ThreadId.make("worker-laptop-sub-inherited");
        const userForkOfLinkedId = ThreadId.make("user-fork-of-linked");

        const linkOrigin = {
          sessionId: "sess-hermes-laptop",
          label: "laptop",
          access: "auto" as const,
          nukoBotThreadId: remoteBotId,
        };

        const linkedRootWorker = makeThread({
          id: linkedRootWorkerId,
          title: "Run linked build",
          botConfig: null,
          linkOrigin,
        });
        const linkedSubagentDirect = makeThread({
          id: linkedSubagentDirectId,
          title: "Linked subagent direct",
          botConfig: null,
          linkOrigin,
          lineage: {
            parentThreadId: linkedRootWorkerId,
            relationshipToParent: "subagent",
            rootThreadId: linkedRootWorkerId,
          },
        });
        const linkedSubagentInherited = makeThread({
          id: linkedSubagentInheritedId,
          title: "Linked subagent inherited",
          botConfig: null,
          lineage: {
            parentThreadId: linkedRootWorkerId,
            relationshipToParent: "subagent",
            rootThreadId: linkedRootWorkerId,
          },
        });
        const userForkOfLinked = makeThread({
          id: userForkOfLinkedId,
          title: "User fork of linked worker",
          botConfig: null,
          linkOrigin,
          lineage: {
            parentThreadId: linkedRootWorkerId,
            relationshipToParent: "fork",
            rootThreadId: linkedRootWorkerId,
          },
        });

        // No local Bot threads exist in projections (mirrors linked worker host like laptop).
        const projections = makeMockProjections({
          threads: new Map([
            [linkedRootWorkerId, linkedRootWorker],
            [linkedSubagentDirectId, linkedSubagentDirect],
            [linkedSubagentInheritedId, linkedSubagentInherited],
            [userForkOfLinkedId, userForkOfLinked],
          ]),
        });

        assert.strictEqual(
          yield* resolveOwningBotThreadId(projections, linkedRootWorker),
          remoteBotId,
        );
        assert.strictEqual(
          yield* resolveOwningBotThreadId(projections, linkedSubagentDirect),
          remoteBotId,
        );
        assert.strictEqual(
          yield* resolveOwningBotThreadId(projections, linkedSubagentInherited),
          remoteBotId,
        );
        assert.isNull(yield* resolveOwningBotThreadId(projections, userForkOfLinked));

        // Multi-hop subagent ancestry, subagent-of-fork exclusion, cycle safety, and missing-parent preservation.
        const multiHopSubId = ThreadId.make("worker-laptop-sub-hop2");
        const subagentOfForkId = ThreadId.make("subagent-of-user-fork");
        const missingParentSubId = ThreadId.make("subagent-missing-parent");
        const cycleAId = ThreadId.make("cycle-a");
        const cycleBId = ThreadId.make("cycle-b");

        const multiHopSub = makeThread({
          id: multiHopSubId,
          title: "2-hop linked subagent",
          botConfig: null,
          lineage: {
            parentThreadId: linkedSubagentInheritedId,
            relationshipToParent: "subagent",
            rootThreadId: linkedRootWorkerId,
          },
        });
        const subagentOfFork = makeThread({
          id: subagentOfForkId,
          title: "Subagent under user fork carrying inherited linkOrigin",
          botConfig: null,
          linkOrigin,
          lineage: {
            parentThreadId: userForkOfLinkedId,
            relationshipToParent: "subagent",
            rootThreadId: linkedRootWorkerId,
          },
        });
        const missingParentSub = makeThread({
          id: missingParentSubId,
          title: "Remote subagent whose parent row is absent locally",
          botConfig: null,
          linkOrigin,
          lineage: {
            parentThreadId: ThreadId.make("parent-not-present-locally"),
            relationshipToParent: "subagent",
            rootThreadId: ThreadId.make("parent-not-present-locally"),
          },
        });
        const cycleA = makeThread({
          id: cycleAId,
          title: "Cycle A",
          botConfig: null,
          lineage: {
            parentThreadId: cycleBId,
            relationshipToParent: "subagent",
            rootThreadId: cycleAId,
          },
        });
        const cycleB = makeThread({
          id: cycleBId,
          title: "Cycle B",
          botConfig: null,
          lineage: {
            parentThreadId: cycleAId,
            relationshipToParent: "subagent",
            rootThreadId: cycleAId,
          },
        });

        const extendedProjections = makeMockProjections({
          threads: new Map([
            [linkedRootWorkerId, linkedRootWorker],
            [linkedSubagentDirectId, linkedSubagentDirect],
            [linkedSubagentInheritedId, linkedSubagentInherited],
            [userForkOfLinkedId, userForkOfLinked],
            [multiHopSubId, multiHopSub],
            [subagentOfForkId, subagentOfFork],
            [missingParentSubId, missingParentSub],
            [cycleAId, cycleA],
            [cycleBId, cycleB],
          ]),
        });
        assert.strictEqual(
          yield* resolveOwningBotThreadId(extendedProjections, multiHopSub),
          remoteBotId,
        );
        assert.isNull(yield* resolveOwningBotThreadId(extendedProjections, subagentOfFork));
        assert.strictEqual(
          yield* resolveOwningBotThreadId(extendedProjections, missingParentSub),
          remoteBotId,
        );
        assert.isNull(yield* resolveOwningBotThreadId(extendedProjections, cycleA));

        const updatedBots: Array<ThreadId> = [];
        const handler = handleOrchestrationDomainEventForRsi({
          sql,
          projections,
          onUpdated: (id) =>
            Effect.sync(() => {
              updatedBots.push(id);
            }),
        });

        yield* handler(
          makeProviderTurnEvent(linkedRootWorkerId, {
            id: ProviderTurnId.make("pt-linked-root"),
            model: "claude-opus-5-5",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 1_000_000,
              cachedInputTokens: 980_000,
              outputTokens: 5_000,
              hasSubagents: false,
            },
          }),
        );
        yield* handler(
          makeProviderTurnEvent(linkedSubagentDirectId, {
            id: ProviderTurnId.make("pt-linked-sub-direct"),
            model: "gpt-sol-latest",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 500_000,
              cachedInputTokens: 450_000,
              outputTokens: 4_000,
              hasSubagents: false,
            },
          }),
        );
        yield* handler(
          makeProviderTurnEvent(linkedSubagentInheritedId, {
            id: ProviderTurnId.make("pt-linked-sub-inherited"),
            model: "gemini-4-neon-high",
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 200_000,
              cachedInputTokens: 180_000,
              outputTokens: 2_000,
              hasSubagents: false,
            },
          }),
        );
        yield* handler(
          makeProviderTurnEvent(userForkOfLinkedId, {
            id: ProviderTurnId.make("pt-user-fork"),
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              inputTokens: 50_000,
              outputTokens: 1_000,
              hasSubagents: false,
            },
          }),
        );

        assert.deepStrictEqual(updatedBots, [remoteBotId, remoteBotId, remoteBotId]);
        const rows = yield* sql<{
          readonly id: string;
          readonly bot_thread_id: string;
          readonly thread_id: string;
          readonly usd_cost: number;
        }>`
          SELECT id, bot_thread_id, thread_id, usd_cost
          FROM nuko_rsi_telemetry
          WHERE bot_thread_id = ${remoteBotId}
          ORDER BY id ASC
        `;
        assert.lengthOf(rows, 3);
        assert.deepStrictEqual(
          rows.map((row) => row.id),
          ["turn:pt-linked-root", "turn:pt-linked-sub-direct", "turn:pt-linked-sub-inherited"],
        );
        for (const row of rows) {
          assert.isAbove(row.usd_cost, 0);
        }
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("resolves gpt-sol-latest cleanly to gpt-6.2-sol rates (preferring provider-qualified keys) even when rateTable has zeroed placeholder rates", () => {
    assert.strictEqual(resolvePricingModelAlias("gpt-sol-latest"), "gpt-6.2-sol");
    assert.strictEqual(resolvePricingModelAlias("openai/gpt-sol-latest"), "openai/gpt-6.2-sol");

    const rateTableWithProviderQualified = parseRateTable({
      "openai/gpt-sol-latest": {
        input_cost_per_token: 0,
        output_cost_per_token: 0,
      },
      "openai/gpt-6.2-sol": {
        input_cost_per_token: 3 / 1_000_000,
        output_cost_per_token: 15 / 1_000_000,
        cache_read_input_token_cost: 0.3 / 1_000_000,
      },
      "gpt-6.2-sol": {
        input_cost_per_token: 2 / 1_000_000,
        output_cost_per_token: 10 / 1_000_000,
        cache_read_input_token_cost: 0.1 / 1_000_000,
      },
    });
    // Provider-qualified canonical key (`openai/gpt-6.2-sol`) wins over bare `gpt-6.2-sol` in rateTable.
    const qualifiedRateCost = estimateTurnUsdCost({
      model: "openai/gpt-sol-latest",
      inputTokens: 1_000_000,
      outputTokens: 0,
      rateTable: rateTableWithProviderQualified,
    });
    assert.strictEqual(qualifiedRateCost, 3);

    // Provider-qualified override (`openai/gpt-6.2-sol`) wins over bare override (`gpt-6.2-sol`).
    const qualifiedOverrideCost = estimateTurnUsdCost({
      model: "openai/gpt-sol-latest",
      inputTokens: 1_000_000,
      outputTokens: 0,
      overrides: {
        "openai/gpt-6.2-sol": {
          inputCostPerMillionTokens: 5,
          outputCostPerMillionTokens: 25,
        },
        "gpt-6.2-sol": {
          inputCostPerMillionTokens: 1,
          outputCostPerMillionTokens: 5,
        },
      },
    });
    assert.strictEqual(qualifiedOverrideCost, 5);

    // Provider-qualified base override (`openai/gpt-6.2-sol` at $2) MUST beat a bare bracketed
    // alias override (`gpt-6.2-sol[1m]` at $10) for `openai/gpt-sol-latest[1m]`.
    const qualifiedBaseBeatsBareBracketCost = estimateTurnUsdCost({
      model: "openai/gpt-sol-latest[1m]",
      inputTokens: 1_000_000,
      outputTokens: 0,
      overrides: {
        "openai/gpt-6.2-sol": {
          inputCostPerMillionTokens: 2,
          outputCostPerMillionTokens: 10,
        },
        "gpt-6.2-sol[1m]": {
          inputCostPerMillionTokens: 10,
          outputCostPerMillionTokens: 50,
        },
      },
    });
    assert.strictEqual(qualifiedBaseBeatsBareBracketCost, 2);

    // When only bare `gpt-6.2-sol` exists, provider-qualified `openai/gpt-sol-latest` falls back to bare canonical.
    const rateTableWithZeroPlaceholder = parseRateTable({
      "gpt-sol-latest": {
        input_cost_per_token: 0,
        output_cost_per_token: 0,
        cache_read_input_token_cost: 0,
      },
      "gpt-6.2-sol": {
        input_cost_per_token: 2 / 1_000_000,
        output_cost_per_token: 10 / 1_000_000,
        cache_read_input_token_cost: 0.1 / 1_000_000,
        cache_creation_input_token_cost: 2.5 / 1_000_000,
      },
    });
    const bareFallbackCost = estimateTurnUsdCost({
      model: "openai/gpt-sol-latest",
      inputTokens: 1_000_000,
      outputTokens: 0,
      rateTable: rateTableWithZeroPlaceholder,
    });
    assert.strictEqual(bareFallbackCost, 2);

    // Matches observed laptop unpriced gpt-sol-latest workload: 21.9M input (93.2% cached), 0.11M output.
    const inputTokens = 21_900_000;
    const cachedTokens = Math.round(inputTokens * 0.932);
    const outputTokens = 110_000;

    const aliasPriced = estimateTurnPricing({
      model: "gpt-sol-latest",
      inputTokens,
      cachedTokens,
      outputTokens,
      modelCalls: 233,
      rateTable: rateTableWithZeroPlaceholder,
    });
    const canonicalPriced = estimateTurnPricing({
      model: "gpt-6.2-sol",
      inputTokens,
      cachedTokens,
      outputTokens,
      modelCalls: 233,
      rateTable: rateTableWithZeroPlaceholder,
    });
    assert.strictEqual(aliasPriced.usdCost, canonicalPriced.usdCost);
    assert.strictEqual(aliasPriced.cacheSavingsUsd, canonicalPriced.cacheSavingsUsd);
    assert.isAbove(aliasPriced.usdCost, 6.0);
    assert.isBelow(aliasPriced.usdCost, 6.3);

    // Fallback pricing without a rateTable also aligns gpt-sol-latest with gpt-6.2-sol.
    const fallbackAlias = estimateTurnUsdCost({
      model: "openai/gpt-sol-latest",
      inputTokens: 1_000_000,
      cachedTokens: 900_000,
      outputTokens: 10_000,
    });
    const fallbackCanonical = estimateTurnUsdCost({
      model: "gpt-6.2-sol",
      inputTokens: 1_000_000,
      cachedTokens: 900_000,
      outputTokens: 10_000,
    });
    // 100k*2e-6 (0.2) + 900k*0.1e-6 (0.09) + 10k*10e-6 (0.1) = 0.39
    assert.strictEqual(fallbackAlias, 0.39);
    assert.strictEqual(fallbackCanonical, 0.39);

    // Current Claude Opus 5 fallback uses $4/M in, $0.20/M cache read, $20/M out.
    const opus5Cost = estimateTurnUsdCost({
      model: "claude-opus-5-5",
      inputTokens: 1_000_000,
      cachedTokens: 990_000,
      outputTokens: 10_000,
    });
    // 10k*4e-6 (0.04) + 990k*0.2e-6 (0.198) + 10k*20e-6 (0.2) = 0.438
    assert.strictEqual(opus5Cost, 0.438);
  });

  it("computes total economic cost per resolved task across attempts, retries, failed turns, and verifiers", () => {
    const empty = computeCostPerResolvedTask([]);
    assert.strictEqual(empty.totalTasks, 0);
    assert.strictEqual(empty.resolvedTasks, 0);
    assert.isNull(empty.costPerResolvedTaskUsd);
    assert.isNull(empty.meanResolvedTaskCostUsd);

    const summary = computeCostPerResolvedTask([
      // Task A: failed attempt 1 ($0.40) + retry attempt 2 ($0.30) + verifier ($0.10) = $0.80 (resolved)
      {
        taskId: "task-a",
        usdCost: 0.4,
        cacheSavingsUsd: 1.2,
        inputTokens: 100_000,
        outputTokens: 4_000,
        reasoningTokens: 1_200,
        durationMs: 30_000,
        outcome: "failed",
        triggerKind: "worker",
        attemptNumber: 1,
      },
      {
        taskId: "task-a",
        usdCost: 0.3,
        cacheSavingsUsd: 1.5,
        inputTokens: 120_000,
        outputTokens: 3_000,
        reasoningTokens: 900,
        durationMs: 25_000,
        outcome: "completed",
        triggerKind: "worker",
        attemptNumber: 2,
      },
      {
        taskId: "task-a",
        usdCost: 0.1,
        cacheSavingsUsd: 0.5,
        inputTokens: 40_000,
        outputTokens: 1_000,
        durationMs: 10_000,
        outcome: "completed",
        triggerKind: "rsi_verifier",
      },
      // Task B: clean single-attempt resolve ($0.20)
      {
        taskId: "task-b",
        usdCost: 0.2,
        inputTokens: 50_000,
        outputTokens: 2_000,
        durationMs: 15_000,
        outcome: "completed",
        triggerKind: "worker",
      },
      // Task C: cancelled attempt ($0.50) + interrupted retry ($0.50) = $1.00 (unresolved)
      {
        taskId: "task-c",
        usdCost: 0.5,
        outcome: "cancelled",
        triggerKind: "worker",
      },
      {
        taskId: "task-c",
        usdCost: 0.5,
        outcome: "interrupted",
        triggerKind: "worker",
      },
    ]);

    assert.strictEqual(summary.totalTasks, 3);
    assert.strictEqual(summary.resolvedTasks, 2);
    assert.strictEqual(summary.unresolvedTasks, 1);
    assert.closeTo(summary.resolutionRate, 2 / 3, 1e-6);
    assert.strictEqual(summary.totalUsdCost, 2.0);
    assert.strictEqual(summary.resolvedOnlyUsdCost, 1.0);
    assert.strictEqual(summary.wastedUnresolvedUsdCost, 1.0);
    assert.strictEqual(summary.retryUsdCost, 0.8);
    assert.strictEqual(summary.failedTurnUsdCost, 1.4);
    assert.strictEqual(summary.verifierUsdCost, 0.1);
    // Economic cost per resolved task = $2.00 / 2 resolved = $1.00; mean resolved task cost = $1.00 / 2 = $0.50.
    assert.strictEqual(summary.costPerResolvedTaskUsd, 1.0);
    assert.strictEqual(summary.meanResolvedTaskCostUsd, 0.5);

    const taskA = summary.tasks.find((t) => t.taskId === "task-a")!;
    assert.isTrue(taskA.resolved);
    assert.strictEqual(taskA.totalUsdCost, 0.8);
    assert.strictEqual(taskA.attemptCount, 2);
    assert.strictEqual(taskA.retryTurns, 1);
    assert.strictEqual(taskA.failedTurns, 1);
    assert.strictEqual(taskA.verifierTurns, 1);
    assert.strictEqual(taskA.verifierUsdCost, 0.1);
    assert.strictEqual(taskA.totalInputTokens, 260_000);
    assert.strictEqual(taskA.totalReasoningTokens, 2_100);

    const taskC = summary.tasks.find((t) => t.taskId === "task-c")!;
    assert.isFalse(taskC.resolved);
    assert.strictEqual(taskC.retryTurns, 1);
    assert.strictEqual(taskC.failedTurns, 2);

    // Strict resolution, attempt-scoped verifier association, and verifier exclusion from attempt/retry counts.
    const edgeSummary = computeCostPerResolvedTask([
      // Missing outcome must NOT default to "completed" -> unresolved.
      { taskId: "missing-outcome", usdCost: 0.25, triggerKind: "worker" },
      // Non-completed verifier outcome ("pending") -> unresolved; verifier attemptNumber: 2 must not inflate work attempts or retries.
      {
        taskId: "pending-verifier",
        usdCost: 0.2,
        outcome: "completed",
        triggerKind: "worker",
        attemptNumber: 1,
      },
      {
        taskId: "pending-verifier",
        usdCost: 0.05,
        outcome: "pending",
        isVerifier: true,
        attemptNumber: 2,
      },
      // Stale attempt-1 passing verifier must NOT resolve an unverified attempt 2.
      {
        taskId: "stale-verifier",
        usdCost: 0.1,
        outcome: "completed",
        triggerKind: "worker",
        attemptNumber: 1,
      },
      {
        taskId: "stale-verifier",
        usdCost: 0.05,
        outcome: "completed",
        isVerifier: true,
        attemptNumber: 1,
      },
      {
        taskId: "stale-verifier",
        usdCost: 0.15,
        outcome: "completed",
        triggerKind: "worker",
        attemptNumber: 2,
      },
      // Out-of-order late attempt-1 verifier failure must NOT override attempt-2 verifier pass.
      {
        taskId: "attempt-scoped-verifier",
        usdCost: 0.1,
        outcome: "completed",
        triggerKind: "worker",
        attemptNumber: 1,
      },
      {
        taskId: "attempt-scoped-verifier",
        usdCost: 0.2,
        outcome: "completed",
        triggerKind: "worker",
        attemptNumber: 2,
      },
      {
        taskId: "attempt-scoped-verifier",
        usdCost: 0.05,
        outcome: "completed",
        isVerifier: true,
        attemptNumber: 2,
      },
      {
        taskId: "attempt-scoped-verifier",
        usdCost: 0.05,
        outcome: "failed",
        isVerifier: true,
        attemptNumber: 1,
      },
    ]);

    const missingOutcome = edgeSummary.tasks.find((t) => t.taskId === "missing-outcome")!;
    assert.isFalse(missingOutcome.resolved);

    const pendingVerifier = edgeSummary.tasks.find((t) => t.taskId === "pending-verifier")!;
    assert.isFalse(pendingVerifier.resolved);
    assert.strictEqual(pendingVerifier.attemptCount, 1);
    assert.strictEqual(pendingVerifier.retryTurns, 0);
    assert.strictEqual(pendingVerifier.retryUsdCost, 0);
    assert.strictEqual(pendingVerifier.verifierTurns, 1);

    const staleVerifier = edgeSummary.tasks.find((t) => t.taskId === "stale-verifier")!;
    assert.isFalse(staleVerifier.resolved);

    const attemptScoped = edgeSummary.tasks.find((t) => t.taskId === "attempt-scoped-verifier")!;
    assert.isTrue(attemptScoped.resolved);
    assert.strictEqual(attemptScoped.attemptCount, 2);
    assert.strictEqual(attemptScoped.retryTurns, 1);
    assert.strictEqual(attemptScoped.verifierTurns, 2);
  });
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

  it("counts timed_out verifier turns as failed and unresolved in cost-per-resolved-task rollups", () => {
    const summary = computeCostPerResolvedTask([
      {
        taskId: "task-timeout-verifier",
        usdCost: 0.3,
        outcome: "completed",
        triggerKind: "worker",
        attemptNumber: 1,
      },
      {
        taskId: "task-timeout-verifier",
        usdCost: 0.15,
        durationMs: 600_000,
        outcome: "timed_out",
        triggerKind: "rsi_verifier",
      },
    ]);
    assert.strictEqual(summary.totalTasks, 1);
    assert.strictEqual(summary.resolvedTasks, 0);
    assert.strictEqual(summary.unresolvedTasks, 1);
    assert.strictEqual(summary.verifierUsdCost, 0.15);
    assert.strictEqual(summary.failedTurnUsdCost, 0.15);
    assert.isNull(summary.costPerResolvedTaskUsd);
    assert.strictEqual(summary.tasks[0]!.resolved, false);
    assert.strictEqual(summary.tasks[0]!.failedTurns, 1);
    assert.strictEqual(summary.tasks[0]!.verifierTurns, 1);
  });

  it.effect(
    "records timed_out rsi_verifier telemetry and creates a verifier timeout weakness",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const botId = ThreadId.make("bot-tel-verifier-timeout");

        const result = yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
          id: "verif-imp-timeout-1",
          botThreadId: botId,
          threadId: ThreadId.make("verifier-hung-1"),
          category: "eval",
          triggerKind: "rsi_verifier",
          model: "gpt-6.2-sol",
          inputTokens: 0,
          outputTokens: 0,
          usdCost: 0,
          durationMs: 600_000,
          outcome: "timed_out",
          failureSummary: 'Verifier timed out after 10m while reviewing "imp-timeout-1".',
          createdAt: "2026-12-11T10:00:00.000Z",
        });
        assert.isTrue(result.recorded);
        assert.strictEqual(result.weaknessesUpdated, 1);

        const rows = yield* sql<{ readonly outcome: string; readonly trigger_kind: string }>`
        SELECT outcome, trigger_kind FROM nuko_rsi_telemetry
        WHERE id = 'verif-imp-timeout-1'
      `;
        assert.lengthOf(rows, 1);
        assert.strictEqual(rows[0]!.outcome, "timed_out");
        assert.strictEqual(rows[0]!.trigger_kind, "rsi_verifier");

        const weaknesses = yield* sql<{ readonly fingerprint: string; readonly title: string }>`
        SELECT fingerprint, title FROM nuko_rsi_weaknesses
        WHERE bot_thread_id = ${botId}
      `;
        assert.lengthOf(weaknesses, 1);
        assert.strictEqual(weaknesses[0]!.fingerprint, "telemetry:rsi-verifier-timeouts");
        assert.include(weaknesses[0]!.title, "timed out");
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
