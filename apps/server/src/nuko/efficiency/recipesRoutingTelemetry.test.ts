// @effect-diagnostics-next-line nodeBuiltinImport:off -- Creates temp fixture for usage-model-rates.json mtime cache test.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Builds temp fixture path.
import * as NodePath from "node:path";

import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import { resolveAdaptiveInferencePolicy } from "../inferenceRouter.ts";
import {
  adoptRecipe,
  invalidateRecipe,
  proposeRecipe,
  rollbackRecipe,
  runAdHocRecipeBatch,
  runRecipe,
  testRecipe,
  validateRecipeSpec,
  type RecipeStepExecutor,
} from "../rsi/recipes.ts";
import * as RsiService from "../rsi/RsiService.ts";
import { ensureRsiTables, listWeaknesses, readTelemetrySummary } from "../rsi/store.ts";
import {
  classifyTelemetryTriggerKind,
  estimateTurnPricing,
  loadCachedUsageRateTable,
  recordTurnTelemetryAndDetectWeaknesses,
} from "../rsi/telemetry.ts";

const botA = ThreadId.make("bot-eff-pr3-a");
const botB = ThreadId.make("bot-eff-pr3-b");
const claudeSelection = {
  instanceId: ProviderInstanceId.make("claude-1"),
  model: "claude-opus-5-5",
};
const codexSelection = {
  instanceId: ProviderInstanceId.make("codex-1"),
  model: "gpt-6.2-sol",
};

describe("PR 3 deterministic recipes, adaptive routing, telemetry, and observability", () => {
  it.effect(
    "runs versioned deterministic recipes with projection, secret masking, diff-only output, rollback, invalidation, and ad-hoc batch",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* ensureRsiTables(sql);

        let stepState = {
          notes: ["deploy-checklist.md", "runbook.md"],
          secretLine: "token=ghp_abcdefghijklmnop1234567890",
          alerts: ["disk ok", "cert valid 60d"],
        };

        const executor: RecipeStepExecutor = {
          executeStep: (_botId, step) =>
            Effect.sync(() => {
              if (step.id === "mem") {
                return { notes: stepState.notes, extra: stepState.secretLine };
              }
              return { alerts: stepState.alerts };
            }),
        };

        // Unsafe / unknown step kinds are rejected.
        expect(
          validateRecipeSpec({ steps: [{ id: "bad", kind: "shell", params: { cmd: "rm -rf /" } }] })
            .ok,
        ).toBe(false);

        const draft = yield* proposeRecipe(sql, {
          botThreadId: botA,
          name: "Daily Ops Diff",
          description: "Check notes & alerts outside LLM context and emit only changes.",
          spec: {
            steps: [
              { id: "mem", kind: "bot_memory_read", project: ["notes", "extra"] },
              { id: "alerts", kind: "project_snapshot", filterContains: "cert" },
            ],
            expectedStepIds: ["mem", "alerts"],
          },
        });
        expect(draft.status).toBe("draft");
        expect(draft.version).toBe(1);

        // Adopting before testing is refused.
        const adoptBeforeTest = yield* Effect.exit(
          adoptRecipe(sql, { botThreadId: botA, recipeId: draft.id }),
        );
        expect(adoptBeforeTest._tag).toBe("Failure");

        const tested = yield* testRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          executor,
        });
        expect(tested.passed).toBe(true);
        expect(tested.status).toBe("tested");
        // Fail-closed secret masking applied inside recipe step output.
        expect(JSON.stringify(tested.results)).not.toContain("ghp_abcdefghijklmnop1234567890");

        const adopted = yield* adoptRecipe(sql, { botThreadId: botA, recipeId: draft.id });
        expect(adopted.status).toBe("adopted");

        // Run 1: baseline snapshot establishes hash and returns full delta.
        const run1 = yield* runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor });
        expect(run1.unchanged).toBe(false);
        expect(run1.changedStepIds).toEqual(["mem", "alerts"]);

        // Run 2: identical state returns unchanged: true with 0 delta payload and logs measured avoided-work!
        const run2 = yield* runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor });
        expect(run2.unchanged).toBe(true);
        expect(run2.delta).toBeUndefined();
        expect(run2.measuredTokensSaved).toBeGreaterThan(0);

        const telAfterUnchanged = yield* readTelemetrySummary(sql, botA, 168);
        expect(telAfterUnchanged.avoidedWork?.totalEvents).toBe(1);
        expect(telAfterUnchanged.avoidedWork?.measuredTokensSaved).toBe(run2.measuredTokensSaved);

        // Run 3: only `alerts` changed -> `mem` omitted from delta!
        stepState = { ...stepState, alerts: ["disk ok", "cert expires in 5d"] };
        const run3 = yield* runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor });
        expect(run3.unchanged).toBe(false);
        expect(run3.changedStepIds).toEqual(["alerts"]);
        expect(run3.unchangedStepIds).toEqual(["mem"]);
        expect(run3.delta).toEqual({ alerts: { alerts: ["cert expires in 5d"] } });

        // Versioning + rollback + invalidation.
        const v2 = yield* proposeRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          name: "Daily Ops Diff v2",
          description: "Narrowed to alerts only.",
          spec: { steps: [{ id: "alerts", kind: "project_snapshot" }] },
        });
        expect(v2.version).toBe(2);
        const rolled = yield* rollbackRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          targetVersion: 1,
        });
        expect(rolled.version).toBe(1);
        expect(rolled.status).toBe("rolled_back");

        const inv = yield* invalidateRecipe(sql, {
          botThreadId: botA,
          recipeId: draft.id,
          reason: "Replaced by newer check",
        });
        expect(inv.status).toBe("invalidated");
        const runInvalidated = yield* Effect.exit(
          runRecipe(sql, { botThreadId: botA, recipeId: draft.id, executor }),
        );
        expect(runInvalidated._tag).toBe("Failure");

        // Ad-hoc batch runs multiple authorized steps in 1 call.
        const batch = yield* runAdHocRecipeBatch({
          botThreadId: botA,
          steps: [
            { id: "mem", kind: "bot_memory_read", project: ["notes"] },
            { id: "alerts", kind: "project_snapshot", filterContains: "cert" },
          ],
          executor,
        });
        expect(batch.stepCount).toBe(2);
        expect(batch.results["mem"]).toEqual({ notes: ["deploy-checklist.md", "runbook.md"] });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("applies bounded adaptive reasoning effort to background work while preserving interactive quality and auto-escalating on risk or failure", () => {
    // Interactive & complex workers ALWAYS keep full configured effort.
    const interactive = resolveAdaptiveInferencePolicy({
      taskKind: "interactive",
      modelSelection: claudeSelection,
      providerKind: "claudeAgent",
    });
    expect(interactive.tier).toBe("default");
    expect(interactive.modelSelection).toEqual(claudeSelection);

    const complex = resolveAdaptiveInferencePolicy({
      taskKind: "complex_worker",
      modelSelection: codexSelection,
      providerKind: "codex",
    });
    expect(complex.tier).toBe("default");

    // Clean heartbeat uses low effort; routine/dream use medium effort.
    const hbClaude = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
      providerKind: "claudeAgent",
    });
    expect(hbClaude.tier).toBe("low");
    expect(hbClaude.escalated).toBe(false);
    expect(hbClaude.modelSelection.options).toEqual([{ id: "effort", value: "low" }]);

    const routineCodex = resolveAdaptiveInferencePolicy({
      taskKind: "routine",
      modelSelection: codexSelection,
      providerKind: "codex",
    });
    expect(routineCodex.tier).toBe("medium");
    expect(routineCodex.modelSelection.options).toEqual([
      { id: "reasoningEffort", value: "medium" },
    ]);

    // Escalation triggers restore full effort immediately.
    const afterFailure = resolveAdaptiveInferencePolicy({
      taskKind: "heartbeat",
      modelSelection: claudeSelection,
      providerKind: "claudeAgent",
      priorFailure: true,
    });
    expect(afterFailure.escalated).toBe(true);
    expect(afterFailure.tier).toBe("default");
    expect(afterFailure.modelSelection).toEqual(claudeSelection);

    const sensitive = resolveAdaptiveInferencePolicy({
      taskKind: "routine",
      modelSelection: codexSelection,
      providerKind: "codex",
      highRiskOrSensitive: true,
    });
    expect(sensitive.escalated).toBe(true);
    expect(sensitive.tier).toBe("default");

    // Explicit user effort override is respected when requested.
    const explicitSelection = {
      ...claudeSelection,
      options: [{ id: "effort", value: "high" }],
    };
    const preserved = resolveAdaptiveInferencePolicy({
      taskKind: "routine",
      modelSelection: explicitSelection,
      providerKind: "claudeAgent",
      preserveExplicitEffort: true,
    });
    expect(preserved.tier).toBe("default");
    expect(preserved.modelSelection.options).toEqual([{ id: "effort", value: "high" }]);
  });

  it.effect(
    "loads LiteLLM rate table, computes cache savings, detects efficiency weaknesses, and summarizes fleet efficiency",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-eff-rates-")),
        );
        try {
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(tmpDir, "usage-model-rates.json"),
              JSON.stringify({
                "anthropic/claude-opus-5-5": {
                  input_cost_per_token: 0.000015,
                  output_cost_per_token: 0.000075,
                  cache_read_input_token_cost: 0.0000015,
                  cache_creation_input_token_cost: 0.00001875,
                },
              }),
            ),
          );
          const table = loadCachedUsageRateTable(tmpDir);
          expect(table).toBeDefined();
          const priced = estimateTurnPricing({
            model: "claude-opus-5-5",
            inputTokens: 100_000,
            cachedTokens: 80_000,
            cacheCreationTokens: 10_000,
            outputTokens: 1_000,
            rateTable: table,
          });
          // Uncached 10k * 15/M = 0.15; cached 80k * 1.5/M = 0.12; write 10k * 18.75/M = 0.1875; out 1k * 75/M = 0.075 => 0.5325
          expect(priced.usdCost).toBeCloseTo(0.5325, 4);
          // Cache savings: 80k * (15 - 1.5)/M = 1.08 USD
          expect(priced.cacheSavingsUsd).toBeCloseTo(1.08, 4);

          expect(
            classifyTelemetryTriggerKind({
              isBotThread: true,
              title: "Heartbeat",
              scheduledTaskId: "task-hb",
            }),
          ).toBe("heartbeat");
          expect(
            classifyTelemetryTriggerKind({
              isBotThread: true,
              isCompactionFlush: true,
            }),
          ).toBe("compaction");
          expect(
            classifyTelemetryTriggerKind({
              isBotThread: true,
              isWakeNotification: true,
            }),
          ).toBe("wake");

          yield* TestClock.setTime(Date.parse("2026-12-08T16:00:00.000Z"));
          const rsi = yield* RsiService.RsiService;
          const sql = yield* SqlClient.SqlClient;
          const nowIso = DateTime.formatIso(yield* DateTime.now);

          // Feed 8 cold-cache routine turns + 3 compactions to trigger efficiency weakness detectors.
          for (let i = 0; i < 8; i += 1) {
            yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
              id: `turn-cold-${i}`,
              botThreadId: botA,
              threadId: botA,
              category: "routine",
              triggerKind: "routine",
              provider: "claude-1",
              model: "claude-opus-5-5",
              inputTokens: 20_000,
              cachedTokens: 4_000,
              cacheCreationTokens: 2_000,
              outputTokens: 500,
              compactionOccurred: i < 3,
              rateTable: table,
              createdAt: nowIso,
            });
          }

          yield* rsi.recordAvoidedWork({
            botThreadId: botA,
            kind: "heartbeat_skip",
            estimatedTokensSaved: 18_000,
            estimatedUsdSaved: 0.04,
            detail: "Unchanged snapshot",
          });
          yield* rsi.recordStallEvent({
            botThreadId: botA,
            workerThreadId: ThreadId.make("worker-stalled-1"),
            detail: "Worker quiet 12m",
          });

          // Bot B has high cache hit rate.
          yield* recordTurnTelemetryAndDetectWeaknesses(sql, {
            id: "turn-warm-b",
            botThreadId: botB,
            threadId: botB,
            category: "chat",
            triggerKind: "user",
            provider: "claude-1",
            model: "claude-opus-5-5",
            inputTokens: 100_000,
            cachedTokens: 92_000,
            outputTokens: 600,
            rateTable: table,
            createdAt: nowIso,
          });

          const weaknesses = yield* listWeaknesses(sql, botA, 20);
          const fingerprints = new Set(weaknesses.map((w) => w.fingerprint));
          expect(fingerprints.has("telemetry:low-cache-hit-rate")).toBe(true);
          expect(fingerprints.has("telemetry:frequent-compactions")).toBe(true);
          expect(fingerprints.has("telemetry:high-routine-spend")).toBe(true);
          expect(fingerprints.has("telemetry:worker-stalls")).toBe(true);

          const snapA = yield* rsi.getBotSnapshot(botA);
          expect(snapA.telemetry.stallCount).toBe(1);
          expect(snapA.telemetry.cacheHitRate).toBeCloseTo(0.2, 2);
          expect(snapA.telemetry.byTrigger?.length).toBeGreaterThanOrEqual(1);
          expect(snapA.telemetry.byModel?.[0]?.model).toBe("claude-opus-5-5");
          expect(snapA.telemetry.dailyTrend?.length).toBeGreaterThanOrEqual(1);
          expect(snapA.telemetry.avoidedWork?.totalEvents).toBe(1);
          expect(snapA.telemetry.avoidedWork?.estimatedTokensSaved).toBe(18_000);
          expect((snapA.telemetry.cacheSavingsUsd ?? 0) > 0).toBe(true);

          const fleet = yield* rsi.fleetOverview();
          const rowA = fleet.bots.find((b) => b.botThreadId === botA);
          const rowB = fleet.bots.find((b) => b.botThreadId === botB);
          expect(rowA?.avoidedWorkCount).toBe(1);
          expect(rowA?.cacheHitRate).toBeCloseTo(0.2, 2);
          expect(rowB?.cacheHitRate).toBeCloseTo(0.92, 2);
          expect((rowB?.cacheSavingsUsd ?? 0) > 1).toBe(true);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(
        Effect.provide(
          Layer.provideMerge(RsiService.layer, NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
  );
});
