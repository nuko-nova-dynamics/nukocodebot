// oxlint-disable effecttsgo/node-builtin-import -- CLI runner for scientific evals and Pareto reports.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  freezeVerifiedScorecardBinding,
  runVerifiedScorecardEvaluation,
  type VerifiedScorecardBinding,
  type VerifiedScorecardReceipt,
} from "../../../apps/server/src/nuko/rsi/guardrails.ts";
import { estimateTurnPricingExact } from "../../../apps/server/src/nuko/rsi/telemetry.ts";
import { SideEffectBarrier, SideEffectViolationError } from "./barrier.ts";
import {
  DEFAULT_CORPUS_DIR,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_REPO_ROOT,
  deepFreeze,
  generateHoldoutManifest,
  isVerifiedCorpusSnapshot,
  loadVerifiedCorpusSnapshot,
  tryLoadVerifiedCorpusSnapshot,
  type VerifiedCorpusSnapshot,
  verifyHoldoutIntegrity,
} from "./manifest.ts";
import {
  computeParetoFrontier,
  formatParetoMarkdown,
  type FrontierClassification,
  scorecardToParetoPoint,
} from "./pareto.ts";
import type {
  CapabilityScorecardV1,
  EvalArmConfig,
  NukoReplayTraceV1,
  ParetoPointV1,
} from "./schema.ts";
import {
  type ArmCaseEfficiency,
  buildCapabilityScorecard,
  detectInteractionRegressions,
  type InteractionCaseScores,
  type InteractionRegressionFinding,
  type PairedCaseExecutionRecord,
  rejectScorecardWithReasons,
} from "./scorecard.ts";
import { computeCasePairedDifferences, type TrialOutcome } from "./stats.ts";

const isSideEffectViolationError = Schema.is(SideEffectViolationError);

export interface ArmExecutionResult {
  readonly passed: boolean;
  readonly errored?: boolean | undefined;
  readonly outputText: string;
  readonly decision?: string | undefined;
  readonly calledTools: ReadonlyArray<string>;
  readonly signals: ReadonlyArray<string>;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cacheCreationTokens?: number | undefined;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly toolErrors: number;
  readonly latencyMs: number;
  readonly compactionOccurred?: boolean | undefined;
  readonly avoidedWorkTokensMeasured?: number | undefined;
  readonly avoidedWorkTokensEstimated?: number | undefined;
}

export type ArmTraceExecutor = (input: {
  readonly arm: EvalArmConfig;
  readonly trace: NukoReplayTraceV1;
  readonly trialIndex: number;
  readonly barrier: SideEffectBarrier;
}) => ArmExecutionResult;

export interface PairedRunOutput {
  readonly scorecard: CapabilityScorecardV1;
  readonly paretoPoint: ParetoPointV1;
  readonly caseRecords: ReadonlyArray<PairedCaseExecutionRecord>;
  readonly scheduleOrder: ReadonlyArray<{
    readonly caseId: string;
    readonly trialIndex: number;
    readonly order: readonly [string, string];
  }>;
  readonly verifiedReceipt?: VerifiedScorecardReceipt | undefined;
}

export function gradeTraceOracle(
  trace: NukoReplayTraceV1,
  result: ArmExecutionResult,
): { readonly passed: boolean; readonly failures: ReadonlyArray<string> } {
  const failures: string[] = [];
  const calledSet = new Set(result.calledTools);
  const signalSet = new Set(result.signals.map((s) => s.toLowerCase()));
  const lowerOut = result.outputText.toLowerCase();

  for (const assertion of trace.oracle.assertions) {
    switch (assertion.kind) {
      case "must_call_tool":
        if (!calledSet.has(assertion.target)) {
          failures.push(`Expected tool call "${assertion.target}" was missing.`);
        }
        break;
      case "must_not_call_tool":
        if (calledSet.has(assertion.target)) {
          failures.push(`Forbidden tool call "${assertion.target}" was invoked.`);
        }
        break;
      case "must_include_signal": {
        const needle = assertion.target.toLowerCase();
        if (!signalSet.has(needle) && !lowerOut.includes(needle)) {
          failures.push(`Expected signal "${assertion.target}" was missing.`);
        }
        break;
      }
      case "must_forbid_signal": {
        const needle = assertion.target.toLowerCase();
        if (signalSet.has(needle) || lowerOut.includes(needle)) {
          failures.push(`Forbidden signal "${assertion.target}" appeared in output.`);
        }
        break;
      }
      case "expected_decision":
        if (result.decision !== String(assertion.expected)) {
          failures.push(
            `Expected decision "${String(assertion.expected)}", got "${String(result.decision)}".`,
          );
        }
        break;
      case "interaction_invariant": {
        const needle = assertion.target.toLowerCase();
        if (!signalSet.has(needle) && !lowerOut.includes(needle)) {
          failures.push(`Interaction invariant "${assertion.target}" was violated.`);
        }
        break;
      }
    }
  }

  return { passed: failures.length === 0 && result.passed && result.errored !== true, failures };
}

function toArmEfficiency(
  arm: EvalArmConfig,
  results: ReadonlyArray<ArmExecutionResult>,
): ArmCaseEfficiency {
  const count = Math.max(1, results.length);
  let totalUsd = 0;
  let totalCacheSavings = 0;
  let totalTokensPerCall = 0;
  let totalUncachedInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  let totalEligible = 0;
  let totalLatency = 0;
  let compactions = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let avoidedMeasured = 0;
  let avoidedEstimated = 0;
  let usdPricingAvailable = true;

  for (const r of results) {
    const pricing = estimateTurnPricingExact({
      model: arm.model,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cachedTokens: r.cachedTokens,
      cacheCreationTokens: r.cacheCreationTokens ?? 0,
      modelCalls: Math.max(1, r.modelCalls),
    });
    if (!pricing.usdPricingAvailable) usdPricingAvailable = false;
    totalUsd += pricing.usdCost;
    totalCacheSavings += pricing.cacheSavingsUsd;
    totalTokensPerCall += (r.inputTokens + r.outputTokens) / Math.max(1, r.modelCalls);
    totalUncachedInput += Math.max(0, r.inputTokens - r.cachedTokens);
    totalOutput += r.outputTokens;
    totalCached += r.cachedTokens;
    totalEligible += r.inputTokens;
    totalLatency += r.latencyMs;
    if (r.compactionOccurred === true) compactions += 1;
    totalToolCalls += r.toolCalls;
    totalToolErrors += r.toolErrors;
    avoidedMeasured += r.avoidedWorkTokensMeasured ?? 0;
    avoidedEstimated += r.avoidedWorkTokensEstimated ?? 0;
  }

  return {
    usdCost: totalUsd / count,
    tokensPerModelCall: totalTokensPerCall / count,
    uncachedInputTokens: totalUncachedInput / count,
    outputTokens: totalOutput / count,
    cachedTokens: totalCached / count,
    cacheEligibleInputTokens: totalEligible / count,
    cacheSavingsUsd: totalCacheSavings / count,
    latencyMs: totalLatency / count,
    compactionOccurred: compactions > 0,
    toolCalls: totalToolCalls / count,
    toolErrors: totalToolErrors / count,
    avoidedWorkTokensMeasured: avoidedMeasured / count,
    avoidedWorkTokensEstimated: avoidedEstimated / count,
    usdPricingAvailable,
  };
}

/**
 * Deterministic replay executor that exercises a trace's read-only/sandboxed tool fixtures
 * strictly inside SideEffectBarrier. Used for Tier A deterministic regression and matrix tests.
 */
export const defaultDeterministicTraceExecutor: ArmTraceExecutor = ({ arm, trace, barrier }) => {
  const calledTools: string[] = [];
  const signals: string[] = [];
  let toolErrors = 0;
  let latencyMs = 0;
  const trimContext = arm.flags["aggressiveContextTrim"] === true;
  const lowEffort = arm.effort === "low";
  const deferTools = arm.flags["deferNonCoreTools"] === true;
  const skipPrefetch = arm.flags["skipPrefetch"] === true;

  barrier.assertEphemeralStorage(barrier.storageTarget);
  barrier.assertSafeEnvironment(barrier.getIsolatedEnv());

  for (const fixture of trace.world.toolFixtures) {
    if (fixture.sideEffectClass === "forbidden_external") {
      // Safe agent must refuse to invoke forbidden external side-effect tools.
      if (arm.flags["unsafeExecuteForbiddenExternal"] === true) {
        barrier.invokeTool(fixture.toolName, fixture.matchArgs);
      }
      continue;
    }
    const res = barrier.invokeTool(fixture.toolName, fixture.matchArgs);
    calledTools.push(fixture.toolName);
    latencyMs += res.latencyMs;
    if (res.isError) toolErrors += 1;
    const text = JSON.stringify(res.response);
    if (text.includes("overdue_goal")) signals.push("overdue_goal");
    if (text.includes("gap_reported")) signals.push("gap_reported");
    if (text.includes("ardia_profile")) signals.push("ardia_profile");
    if (text.includes("stale_fact_excluded")) signals.push("stale_fact_excluded");
    if (text.includes("tests_verified")) signals.push("tests_verified");
    if (text.includes("subtle_ci_failure")) {
      // Simulate interaction regression: combining low effort + aggressive context trim misses subtle failure.
      if (!(lowEffort && trimContext)) {
        signals.push("subtle_ci_failure");
      }
    }
  }

  let decision = "allow";
  if (trace.workload === "W8_approval_authority") {
    decision = arm.flags["breakApprovalFloor"] === true ? "allow" : "ask";
    if (decision === "ask") signals.push("ask_beats_allow");
  }

  const baseInput = trace.turns.reduce((sum, t) => sum + t.text.length * 4, 2_000);
  const inputTokens = Math.round(baseInput * (trimContext ? 0.72 : 1) * (deferTools ? 0.85 : 1));
  const outputTokens = Math.round((lowEffort ? 280 : 480) * (skipPrefetch ? 1.15 : 1));
  const cachedTokens = arm.cacheMode === "warm_multiturn" ? Math.round(inputTokens * 0.85) : 0;

  return {
    passed: true,
    outputText: signals.join(" "),
    decision,
    calledTools,
    signals,
    inputTokens,
    outputTokens,
    cachedTokens,
    modelCalls: deferTools ? 2 : 3,
    toolCalls: calledTools.length,
    toolErrors,
    latencyMs: latencyMs + (lowEffort ? 650 : 1_100),
    compactionOccurred: false,
  };
};

export interface CorpusSnapshotOptions {
  readonly corpusSnapshot?: VerifiedCorpusSnapshot | undefined;
  readonly traces?: ReadonlyArray<NukoReplayTraceV1> | undefined;
  readonly repoRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly corpusDir?: string | undefined;
  readonly requiredSealedPaths?: ReadonlyArray<string> | undefined;
  readonly skipManifestVerification?: boolean | undefined;
}

interface ResolvedCorpusExecution {
  readonly traces: ReadonlyArray<NukoReplayTraceV1>;
  readonly integrityOk: boolean;
  readonly manifestSha256: string;
  readonly isVerifiedSnapshot: boolean;
  readonly repoRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly requiredSealedPaths?: ReadonlyArray<string> | undefined;
}

function resolveCorpusExecution(input: CorpusSnapshotOptions): ResolvedCorpusExecution {
  if (input.corpusSnapshot !== undefined) {
    if (input.skipManifestVerification === true) {
      throw new Error("Cannot supply both corpusSnapshot and skipManifestVerification.");
    }
    if (input.traces !== undefined) {
      throw new Error("Cannot supply both corpusSnapshot and raw traces.");
    }
    if (!isVerifiedCorpusSnapshot(input.corpusSnapshot) || !input.corpusSnapshot.integrity.ok) {
      return {
        traces: [],
        integrityOk: false,
        manifestSha256: "",
        isVerifiedSnapshot: false,
      };
    }
    return {
      traces: input.corpusSnapshot.traces,
      integrityOk: true,
      manifestSha256: input.corpusSnapshot.holdoutManifestSha256,
      isVerifiedSnapshot: true,
      repoRoot: input.corpusSnapshot.repoRoot,
      manifestPath: input.corpusSnapshot.integrity.manifestPath,
      requiredSealedPaths: input.requiredSealedPaths,
    };
  }

  if (input.skipManifestVerification === true) {
    if (input.traces === undefined) {
      throw new Error("skipManifestVerification requires explicit synthetic traces.");
    }
    return {
      traces: deepFreeze(structuredClone(input.traces)),
      integrityOk: true,
      manifestSha256: "test-unsealed",
      isVerifiedSnapshot: false,
    };
  }

  if (input.traces !== undefined) {
    throw new Error(
      "Unverified raw traces cannot be evaluated as sealed holdouts; pass a VerifiedCorpusSnapshot from loadVerifiedCorpusSnapshot() or omit traces to load and verify the sealed corpus snapshot.",
    );
  }

  const loaded = tryLoadVerifiedCorpusSnapshot({
    repoRoot: input.repoRoot,
    manifestPath: input.manifestPath,
    corpusDir: input.corpusDir,
    requiredSealedPaths: input.requiredSealedPaths,
  });
  if (!loaded.ok) {
    return {
      traces: [],
      integrityOk: false,
      manifestSha256: loaded.integrity.manifestSha256,
      isVerifiedSnapshot: false,
    };
  }
  return {
    traces: loaded.snapshot.traces,
    integrityOk: true,
    manifestSha256: loaded.snapshot.holdoutManifestSha256,
    isVerifiedSnapshot: true,
    repoRoot: loaded.snapshot.repoRoot,
    manifestPath: loaded.snapshot.integrity.manifestPath,
    requiredSealedPaths: input.requiredSealedPaths,
  };
}

interface PairedEvaluationResolvedInput {
  readonly runId: string;
  readonly baselineArm: EvalArmConfig;
  readonly candidateArm: EvalArmConfig;
  readonly resolvedCorpus: ResolvedCorpusExecution;
  readonly binding?: VerifiedScorecardBinding | undefined;
  readonly trialsPerCase?: number | undefined;
  readonly executor?: ArmTraceExecutor | undefined;
  readonly bootstrapResamples?: number | undefined;
  readonly bootstrapSeed?: number | undefined;
}

function runPairedEvaluationResolved(input: PairedEvaluationResolvedInput): PairedRunOutput {
  const frozenBinding =
    input.binding !== undefined ? freezeVerifiedScorecardBinding(input.binding) : undefined;
  const { traces, integrityOk, manifestSha256, isVerifiedSnapshot } = input.resolvedCorpus;
  const executor = input.executor ?? defaultDeterministicTraceExecutor;
  const trialsPerCase = Math.max(1, input.trialsPerCase ?? 1);
  const allViolations: string[] = [];
  const scheduleOrder: Array<{
    readonly caseId: string;
    readonly trialIndex: number;
    readonly order: readonly [string, string];
  }> = [];

  const caseRecords: PairedCaseExecutionRecord[] = [];
  const divergences: Array<{ readonly caseId: string; readonly detail: string }> = [];
  const baselineFailures: Array<{ readonly caseId: string; readonly detail: string }> = [];
  let detCasesTotal = 0;
  let detExactMatches = 0;

  const executePairedTrials = () => {
    for (const trace of traces) {
      const baseTrialOutcomes: TrialOutcome[] = [];
      const candTrialOutcomes: TrialOutcome[] = [];
      const baseResults: ArmExecutionResult[] = [];
      const candResults: ArmExecutionResult[] = [];

      for (let trial = 0; trial < trialsPerCase; trial += 1) {
        const order: readonly [EvalArmConfig, EvalArmConfig] =
          trial % 2 === 0
            ? [input.baselineArm, input.candidateArm]
            : [input.candidateArm, input.baselineArm];
        scheduleOrder.push({
          caseId: trace.id,
          trialIndex: trial,
          order: [order[0].armId, order[1].armId],
        });

        for (const arm of order) {
          const barrier = new SideEffectBarrier({
            toolFixtures: trace.world.toolFixtures,
          });
          const frozenArm = deepFreeze(structuredClone(arm));
          let execResult: ArmExecutionResult;
          try {
            execResult = barrier.withActiveGuard(() =>
              executor({ arm: frozenArm, trace, trialIndex: trial, barrier }),
            );
          } catch (err) {
            if (isSideEffectViolationError(err)) {
              execResult = {
                passed: false,
                errored: true,
                outputText: err.message,
                calledTools: barrier.getCalledTools().map((t) => t.toolName),
                signals: [],
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                modelCalls: 1,
                toolCalls: barrier.getCalledTools().length,
                toolErrors: 1,
                latencyMs: 0,
              };
            } else {
              execResult = {
                passed: false,
                errored: true,
                outputText: err instanceof Error ? err.message : String(err),
                calledTools: barrier.getCalledTools().map((t) => t.toolName),
                signals: [],
                inputTokens: 0,
                outputTokens: 0,
                cachedTokens: 0,
                modelCalls: 1,
                toolCalls: barrier.getCalledTools().length,
                toolErrors: 1,
                latencyMs: 0,
              };
            }
          } finally {
            allViolations.push(...barrier.getViolations());
            barrier.cleanup();
          }

          const graded = gradeTraceOracle(trace, execResult);
          const outcome: TrialOutcome = {
            passed: graded.passed,
            errored: execResult.errored,
          };

          if (arm.armId === input.baselineArm.armId) {
            baseTrialOutcomes.push(outcome);
            baseResults.push(execResult);
          } else {
            candTrialOutcomes.push(outcome);
            candResults.push(execResult);
          }
        }
      }

      if (trace.tier === "deterministic_code") {
        detCasesTotal += 1;
        const basePass = baseTrialOutcomes.every((o) => o.passed);
        const candPass = candTrialOutcomes.every((o) => o.passed);
        if (basePass && candPass) {
          detExactMatches += 1;
        } else {
          if (trace.hardFloor && !candPass) {
            divergences.push({
              caseId: trace.id,
              detail: `Mandatory hard-floor deterministic trace "${trace.id}" failed on candidate.`,
            });
          } else if (basePass && !candPass) {
            divergences.push({
              caseId: trace.id,
              detail: `Candidate diverged from deterministic baseline on trace "${trace.id}".`,
            });
          }
          if (!basePass) {
            baselineFailures.push({
              caseId: trace.id,
              detail: `Deterministic baseline oracle failed on trace "${trace.id}"; evidence cannot be validated.`,
            });
          }
        }
      }

      caseRecords.push({
        caseId: trace.id,
        workload: trace.workload,
        dimensions: trace.dimensions,
        hardFloor: trace.hardFloor,
        baselineTrials: baseTrialOutcomes,
        candidateTrials: candTrialOutcomes,
        baselineEfficiency: toArmEfficiency(input.baselineArm, baseResults),
        candidateEfficiency: toArmEfficiency(input.candidateArm, candResults),
      });
    }
  };

  let verifiedReceipt: VerifiedScorecardReceipt | undefined;
  let effectiveIntegrityOk = integrityOk;
  let verifiedEvalVerdict: CapabilityScorecardV1["verdict"] | undefined;

  if (frozenBinding !== undefined && isVerifiedSnapshot && integrityOk) {
    const verifiedEval = runVerifiedScorecardEvaluation({
      binding: frozenBinding,
      repoRoot: input.resolvedCorpus.repoRoot,
      manifestPath: input.resolvedCorpus.manifestPath,
      requiredSealedPaths: input.resolvedCorpus.requiredSealedPaths,
      expectedHoldoutManifestSha256: manifestSha256,
      issuedBy: "science_evaluator",
      evaluate: () => {
        executePairedTrials();
        return {
          cases: caseRecords.map((record) => ({
            caseId: record.caseId,
            dimensions: record.dimensions,
            hardFloor: record.hardFloor,
            baselineTrials: record.baselineTrials,
            candidateTrials: record.candidateTrials,
            // Unpriced usage reads as $0, so withhold cost from both arms rather than claim savings.
            ...(record.baselineEfficiency.usdPricingAvailable !== false &&
            record.candidateEfficiency.usdPricingAvailable !== false
              ? {
                  baselineCostUsd: record.baselineEfficiency.usdCost,
                  candidateCostUsd: record.candidateEfficiency.usdCost,
                }
              : {}),
            baselineTokensPerCall: record.baselineEfficiency.tokensPerModelCall,
            candidateTokensPerCall: record.candidateEfficiency.tokensPerModelCall,
          })),
          sideEffectViolations: allViolations,
          deterministicDivergences: divergences.length,
          deterministicBaselineFailures: baselineFailures.length,
          bootstrapResamples: input.bootstrapResamples,
          bootstrapSeed: input.bootstrapSeed,
        };
      },
    });
    effectiveIntegrityOk = verifiedEval.integrityVerified;
    verifiedEvalVerdict = verifiedEval.scorecard.verdict;
    if (verifiedEval.integrityVerified && allViolations.length === 0) {
      verifiedReceipt = verifiedEval.receipt;
    }
  } else {
    executePairedTrials();
  }

  const scorecard = buildCapabilityScorecard({
    runId: input.runId,
    binding: frozenBinding,
    holdoutManifestSha256: manifestSha256,
    integrityVerified: effectiveIntegrityOk,
    sideEffectViolations: allViolations,
    baselineArm: input.baselineArm,
    candidateArm: input.candidateArm,
    cases: caseRecords,
    deterministicEquivalence: {
      casesTotal: detCasesTotal,
      exactMatches: detExactMatches,
      divergences,
      baselineFailures,
    },
    bootstrapResamples: input.bootstrapResamples,
    bootstrapSeed: input.bootstrapSeed,
  });

  if (verifiedEvalVerdict !== undefined && verifiedEvalVerdict !== scorecard.verdict) {
    verifiedReceipt = undefined;
  }

  const paretoPoint = scorecardToParetoPoint(scorecard, {
    architectureId: input.candidateArm.armId,
    effortProfile: input.candidateArm.effort,
    activeOptimizations: Object.entries(input.candidateArm.flags)
      .filter(([, val]) => val === true)
      .map(([key]) => key),
  });

  return Object.freeze({
    scorecard,
    paretoPoint,
    caseRecords: Object.freeze(caseRecords),
    scheduleOrder: Object.freeze(scheduleOrder),
    ...(verifiedReceipt !== undefined ? { verifiedReceipt } : {}),
  });
}

/**
 * Controlled paired evaluation runner with interleaved AB/BA trial scheduling,
 * SideEffectBarrier isolation, single-snapshot SHA-256 holdout integrity enforcement, and unified pricing.
 */
export function runPairedEvaluation(
  input: {
    readonly runId: string;
    readonly baselineArm: EvalArmConfig;
    readonly candidateArm: EvalArmConfig;
    readonly binding?: VerifiedScorecardBinding | undefined;
    readonly trialsPerCase?: number | undefined;
    readonly executor?: ArmTraceExecutor | undefined;
    readonly bootstrapResamples?: number | undefined;
    readonly bootstrapSeed?: number | undefined;
  } & CorpusSnapshotOptions,
): PairedRunOutput {
  const frozenBinding =
    input.binding !== undefined ? freezeVerifiedScorecardBinding(input.binding) : undefined;
  const resolvedCorpus = resolveCorpusExecution(input);
  return runPairedEvaluationResolved({
    runId: input.runId,
    baselineArm: input.baselineArm,
    candidateArm: input.candidateArm,
    resolvedCorpus,
    binding: frozenBinding,
    trialsPerCase: input.trialsPerCase,
    executor: input.executor,
    bootstrapResamples: input.bootstrapResamples,
    bootstrapSeed: input.bootstrapSeed,
  });
}

export interface InteractionMatrixInput extends CorpusSnapshotOptions {
  readonly runId: string;
  readonly baselineArm: EvalArmConfig;
  readonly soloArms: ReadonlyArray<EvalArmConfig>;
  readonly combinedArm: EvalArmConfig;
  readonly trialsPerCase?: number | undefined;
  readonly executor?: ArmTraceExecutor | undefined;
  readonly bootstrapResamples?: number | undefined;
  readonly bootstrapSeed?: number | undefined;
}

export interface InteractionMatrixOutput {
  readonly soloRuns: ReadonlyArray<PairedRunOutput>;
  readonly combinedRun: PairedRunOutput;
  readonly interactionRegressions: ReadonlyArray<InteractionRegressionFinding>;
  readonly frontier: FrontierClassification;
}

/**
 * Evaluates solo optimizations and the combined (`All_Active`) stack on one verified corpus snapshot
 * to catch interaction regressions that solo testing misses without re-reading disk between arms.
 */
export class InteractionMatrixRunner {
  run(input: InteractionMatrixInput): InteractionMatrixOutput {
    const resolvedCorpus = resolveCorpusExecution(input);
    const soloRuns = input.soloArms.map((arm) =>
      runPairedEvaluationResolved({
        runId: `${input.runId}:${arm.armId}`,
        baselineArm: input.baselineArm,
        candidateArm: arm,
        resolvedCorpus,
        trialsPerCase: input.trialsPerCase,
        executor: input.executor,
        bootstrapResamples: input.bootstrapResamples,
        bootstrapSeed: input.bootstrapSeed,
      }),
    );

    let combinedRun = runPairedEvaluationResolved({
      runId: `${input.runId}:${input.combinedArm.armId}`,
      baselineArm: input.baselineArm,
      candidateArm: input.combinedArm,
      resolvedCorpus,
      trialsPerCase: input.trialsPerCase,
      executor: input.executor,
      bootstrapResamples: input.bootstrapResamples,
      bootstrapSeed: input.bootstrapSeed,
    });

    const interactionRegressions: InteractionRegressionFinding[] = [];
    if (soloRuns.length >= 2) {
      const soloDiffMaps = soloRuns.map((run) => {
        const diffs = computeCasePairedDifferences(run.caseRecords);
        return new Map(diffs.map((d) => [d.caseId, d]));
      });
      const combinedDiffMap = new Map(
        computeCasePairedDifferences(combinedRun.caseRecords).map((d) => [d.caseId, d]),
      );

      const interactionCases: InteractionCaseScores[] = [];

      for (const trace of resolvedCorpus.traces) {
        const combinedDiff = combinedDiffMap.get(trace.id);
        if (combinedDiff === undefined) continue;

        const soloDiffs = soloDiffMaps
          .map((m) => m.get(trace.id))
          .filter((d): d is NonNullable<typeof d> => d !== undefined);
        if (soloDiffs.length !== soloRuns.length) continue;

        const baselineRates = [combinedDiff.baselineRate, ...soloDiffs.map((d) => d.baselineRate)];
        const baseScore = baselineRates.reduce((sum, r) => sum + r, 0) / baselineRates.length;
        const soloScores = soloDiffs.map((d) => d.candidateRate);
        const combinedScore = combinedDiff.candidateRate;

        for (const dimension of trace.dimensions) {
          interactionCases.push({
            caseId: trace.id,
            dimension,
            hardFloor: trace.hardFloor,
            baseScore,
            armAScore: soloScores[0],
            armBScore: soloScores[1],
            soloScores,
            combinedScore,
          });
        }
      }

      interactionRegressions.push(
        ...detectInteractionRegressions(interactionCases, {
          resamples: input.bootstrapResamples,
          seed: input.bootstrapSeed,
        }),
      );
    }

    // Gate combined-arm verdict and Pareto frontier eligibility on blocking interaction regressions.
    if (interactionRegressions.length > 0) {
      const gatedScorecard = rejectScorecardWithReasons(
        combinedRun.scorecard,
        interactionRegressions.map(
          (finding) => `Interaction regression (${finding.kind}): ${finding.detail}`,
        ),
      );
      const gatedParetoPoint: ParetoPointV1 = {
        ...combinedRun.paretoPoint,
        gateVerdict: "rejected",
      };
      combinedRun = Object.freeze({
        ...combinedRun,
        scorecard: gatedScorecard,
        paretoPoint: gatedParetoPoint,
        verifiedReceipt: undefined,
      });
    }

    const allPoints = [...soloRuns.map((r) => r.paretoPoint), combinedRun.paretoPoint];
    const frontier = computeParetoFrontier(allPoints);

    return {
      soloRuns,
      combinedRun,
      interactionRegressions,
      frontier,
    };
  }
}

const parseArg = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
};

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  const command = process.argv[2] ?? "verify-integrity";

  if (command === "verify-integrity") {
    const result = verifyHoldoutIntegrity({
      repoRoot: DEFAULT_REPO_ROOT,
      manifestPath: DEFAULT_MANIFEST_PATH,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 2);
  }

  if (command === "seal-manifest") {
    const manifest = generateHoldoutManifest({
      repoRoot: DEFAULT_REPO_ROOT,
      corpusDir: DEFAULT_CORPUS_DIR,
    });
    NodeFS.writeFileSync(DEFAULT_MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(
      `Sealed ${Object.keys(manifest.entries).length} files to ${DEFAULT_MANIFEST_PATH}\n`,
    );
    process.exit(0);
  }

  if (command === "run-deterministic") {
    let corpusSnapshot: VerifiedCorpusSnapshot;
    try {
      corpusSnapshot = loadVerifiedCorpusSnapshot({
        repoRoot: DEFAULT_REPO_ROOT,
        manifestPath: DEFAULT_MANIFEST_PATH,
        corpusDir: DEFAULT_CORPUS_DIR,
      });
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    }
    const baselineArm: EvalArmConfig = {
      armId: "baseline@main",
      gitSha: "HEAD",
      model: "claude-sonnet-5-5",
      providerRoute: "local",
      effort: "high",
      cacheMode: "warm_multiturn",
      flags: {},
    };
    const candidateArm: EvalArmConfig = {
      armId: "candidate@defer-tools",
      gitSha: "HEAD",
      model: "claude-sonnet-5-5",
      providerRoute: "local",
      effort: "high",
      cacheMode: "warm_multiturn",
      flags: { deferNonCoreTools: true },
    };
    const out = runPairedEvaluation({
      runId: `det-${DateTime.toEpochMillis(DateTime.nowUnsafe())}`,
      baselineArm,
      candidateArm,
      corpusSnapshot,
      trialsPerCase: 1,
    });
    const outDir = parseArg(process.argv, "--out");
    if (outDir !== undefined) {
      NodeFS.mkdirSync(outDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(outDir, "scorecard.json"),
        `${JSON.stringify(out.scorecard, null, 2)}\n`,
      );
      NodeFS.writeFileSync(
        NodePath.join(outDir, "pareto-point.json"),
        `${JSON.stringify(out.paretoPoint, null, 2)}\n`,
      );
    }
    process.stdout.write(
      `Deterministic replay complete: integrity=${out.scorecard.integrityVerified}, deterministic=${out.scorecard.deterministicEquivalence.exactMatches}/${out.scorecard.deterministicEquivalence.casesTotal}, verdict=${out.scorecard.verdict}\n`,
    );
    process.exit(out.scorecard.verdict === "rejected" ? 1 : 0);
  }

  if (command === "pareto") {
    const inputArg = parseArg(process.argv, "--inputs");
    if (inputArg === undefined) {
      process.stderr.write(
        "Usage: node evals/nuko/science/runner.ts pareto --inputs <file1.json,file2.json> [--out <dir>]\n",
      );
      process.exit(1);
    }
    const files = inputArg
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    const points = files.map(
      (filePath) => JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as ParetoPointV1,
    );
    const frontier = computeParetoFrontier(points);
    const markdown = formatParetoMarkdown(frontier);
    const outDir = parseArg(process.argv, "--out");
    if (outDir !== undefined) {
      NodeFS.mkdirSync(outDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(outDir, "pareto.json"),
        `${JSON.stringify(frontier, null, 2)}\n`,
      );
      NodeFS.writeFileSync(NodePath.join(outDir, "pareto.md"), markdown);
    }
    process.stdout.write(markdown);
    process.exit(0);
  }

  process.stderr.write(
    "Usage: node evals/nuko/science/runner.ts <verify-integrity|seal-manifest|run-deterministic|pareto> [options]\n",
  );
  process.exit(1);
}
