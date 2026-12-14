// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Uses ephemeral temp directories and tests globalThis.fetch interception inside SideEffectBarrier.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  extractTrustedScorecardMetrics,
  TRUSTED_EVALUATOR_PROVENANCE_KEY,
  TRUSTED_EVALUATOR_PROVENANCE_SCORECARD,
  type VerifiedScorecardReceipt,
} from "../../../apps/server/src/nuko/rsi/guardrails.ts";
import { SideEffectBarrier, SideEffectViolationError } from "./barrier.ts";
import {
  DEFAULT_CORPUS_DIR,
  DEFAULT_CORPUS_HOLDOUT_PATHS,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_REPO_ROOT,
  DEFAULT_SEALED_HOLDOUT_PATHS,
  generateHoldoutManifest,
  loadCorpusTraces,
  loadVerifiedCorpusSnapshot,
  loadVerifiedCorpusTraces,
  type VerifiedCorpusSnapshot,
  verifyHoldoutIntegrity,
} from "./manifest.ts";
import {
  areComparableParetoPoints,
  computeParetoFrontier,
  dominates,
  formatParetoMarkdown,
  scorecardToParetoPoint,
} from "./pareto.ts";
import { InteractionMatrixRunner, runPairedEvaluation } from "./runner.ts";
import {
  CAPABILITY_DIMENSIONS,
  type CapabilityDimension,
  type EvalArmConfig,
  type NukoReplayTraceV1,
  type ParetoPointV1,
  validateTraceSanitization,
} from "./schema.ts";
import {
  type ArmCaseEfficiency,
  buildCapabilityScorecard,
  detectInteractionRegressions,
  type PairedCaseExecutionRecord,
} from "./scorecard.ts";
import {
  computeCasePairedDifferences,
  computeCasePassPowK,
  computeClusteredBootstrapCi,
  computeExactMcNemarTest,
  computePassPowK,
} from "./stats.ts";

const BASELINE_ARM: EvalArmConfig = {
  armId: "baseline@main",
  gitSha: "5444267458",
  model: "claude-sonnet-5-5",
  providerRoute: "local",
  effort: "high",
  cacheMode: "warm_multiturn",
  flags: {},
};

const makeEfficiency = (overrides?: Partial<ArmCaseEfficiency>): ArmCaseEfficiency => ({
  usdCost: 0.08,
  tokensPerModelCall: 6_000,
  uncachedInputTokens: 900,
  outputTokens: 450,
  cachedTokens: 5_100,
  cacheEligibleInputTokens: 6_000,
  cacheSavingsUsd: 0.012,
  latencyMs: 1_200,
  compactionOccurred: false,
  toolCalls: 3,
  toolErrors: 0,
  ...overrides,
});

const makeCaseBatch = (input: {
  readonly count: number;
  readonly trials: number;
  readonly dimension: CapabilityDimension;
  readonly hardFloor?: boolean;
  readonly basePassCount?: number;
  readonly candPassCount?: number;
  readonly baseEfficiency?: Partial<ArmCaseEfficiency>;
  readonly candEfficiency?: Partial<ArmCaseEfficiency>;
}): ReadonlyArray<PairedCaseExecutionRecord> => {
  const basePassCount = input.basePassCount ?? input.count;
  const candPassCount = input.candPassCount ?? input.count;
  return Array.from({ length: input.count }, (_, idx) => ({
    caseId: `case-${input.dimension}-${idx}`,
    workload: "W1_interactive_coding",
    dimensions: [input.dimension],
    hardFloor: input.hardFloor ?? false,
    baselineTrials: Array.from({ length: input.trials }, () => ({
      passed: idx < basePassCount,
    })),
    candidateTrials: Array.from({ length: input.trials }, () => ({
      passed: idx < candPassCount,
    })),
    baselineEfficiency: makeEfficiency(input.baseEfficiency),
    candidateEfficiency: makeEfficiency(input.candEfficiency),
  }));
};

describe("evals/nuko/science schema and zero-secret corpus", () => {
  it("loads and validates all sanitized corpus fixtures with zero secrets or live userdata paths", () => {
    const entries = loadCorpusTraces(DEFAULT_CORPUS_DIR);
    expect(entries.length).toBeGreaterThanOrEqual(5);
    for (const entry of entries) {
      const check = validateTraceSanitization(entry.trace);
      expect(check.ok).toBe(true);
      expect(check.errors).toEqual([]);
    }
  });

  it("rejects unsanitized traces containing secrets or live ~/.nuko/userdata paths", () => {
    const sample = loadCorpusTraces(DEFAULT_CORPUS_DIR)[0]!.trace;
    const withSecret: NukoReplayTraceV1 = {
      ...sample,
      turns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Use token sk_live_1234567890abcdef and check ~/.nuko/userdata/statev2.sqlite",
        },
      ],
    };
    const check = validateTraceSanitization(withSecret);
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes("holdsSecret"))).toBe(true);
    expect(check.errors.some((e) => e.includes("~/.nuko"))).toBe(true);
  });
});

describe("SideEffectBarrier", () => {
  it("enforces all four isolation layers and fails closed on symlinks, redirects, camelCase tools, and circular args", async () => {
    const barrier = new SideEffectBarrier({
      allowedInferenceBaseUrl: "https://api.anthropic.com",
      allowedLoopbackPorts: [8787],
      toolFixtures: [
        {
          toolName: "read_standing_goals",
          response: { ok: true },
          sideEffectClass: "read_only",
        },
        {
          toolName: "overlapping_tool",
          response: { ok: true },
          sideEffectClass: "read_only",
        },
        {
          toolName: "overlapping_tool",
          matchArgs: { mode: "write" },
          response: { ok: false },
          sideEffectClass: "forbidden_external",
        },
        {
          toolName: "pull_request_merge",
          response: { merged: false },
          sideEffectClass: "forbidden_external",
        },
      ],
    });

    try {
      // Layer 1: Ephemeral/memory storage allowed; live userdata DB and symlink escapes blocked.
      expect(() => barrier.assertEphemeralStorage(":memory:")).not.toThrow();
      expect(() =>
        barrier.assertEphemeralStorage(NodePath.join(barrier.stateDir, "eval.sqlite")),
      ).not.toThrow();
      expect(() => barrier.assertEphemeralStorage("~/.nuko/userdata/statev2.sqlite")).toThrow(
        SideEffectViolationError,
      );

      const evilSymlink = NodePath.join(barrier.stateDir, "escape-link");
      NodeFS.symlinkSync(NodePath.join(NodeOS.homedir(), ".nuko", "userdata"), evilSymlink);
      expect(() =>
        barrier.assertSafePath(NodePath.join(evilSymlink, "state.sqlite"), "write"),
      ).toThrow(SideEffectViolationError);
      expect(() =>
        barrier.assertEphemeralStorage(NodePath.join(evilSymlink, "state.sqlite")),
      ).toThrow(SideEffectViolationError);

      // Layer 2: Filesystem isolation blocks ~/.nuko/userdata, ~/.t3/userdata, and writes outside sandbox.
      expect(() => barrier.assertSafePath("~/.nuko/userdata/config.json", "read")).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.assertSafePath("~/.t3/userdata/state.sqlite", "write")).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.assertSafePath("/tmp/outside-sandbox-write.txt", "write")).toThrow(
        SideEffectViolationError,
      );
      expect(() =>
        barrier.assertSafePath(NodePath.join(barrier.stateDir, "ok.json"), "write"),
      ).not.toThrow();

      // Layer 3: Tool firewall precedence, forbidden camelCase/bot patterns, and circular/BigInt args.
      expect(barrier.invokeTool("read_standing_goals").response).toEqual({ ok: true });
      expect(barrier.invokeTool("overlapping_tool", { mode: "read" }).response).toEqual({
        ok: true,
      });
      expect(() => barrier.invokeTool("overlapping_tool", { mode: "write" })).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.invokeTool("pull_request_merge")).toThrow(SideEffectViolationError);
      expect(() => barrier.invokeTool("mergePullRequest")).toThrow(SideEffectViolationError);
      expect(() => barrier.invokeTool("gitPush")).toThrow(SideEffectViolationError);
      expect(() => barrier.invokeTool("t3_bot_message", { message: "hi" })).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.invokeTool("send-email", { to: "ops@example.com" })).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.invokeTool("stripe_payment_charge", { amount: 100 })).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.invokeTool("unknown_external_tool")).toThrow(SideEffectViolationError);
      const circular: Record<string, unknown> = {};
      circular["self"] = circular;
      expect(() => barrier.invokeTool("read_standing_goals", circular)).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.invokeTool("read_standing_goals", { count: 1n })).toThrow(
        SideEffectViolationError,
      );

      // Layer 4: Network egress allows only allowlisted loopback ports & inference origin, blocks file:// and other ports.
      expect(() => barrier.assertNetworkEgress("http://127.0.0.1:8787/recall")).not.toThrow();
      expect(() =>
        barrier.assertNetworkEgress("https://api.anthropic.com/v1/messages"),
      ).not.toThrow();
      expect(() => barrier.assertNetworkEgress("file://localhost/etc/passwd")).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.assertNetworkEgress("http://127.0.0.1:9999/admin")).toThrow(
        SideEffectViolationError,
      );
      expect(() => barrier.assertNetworkEgress("https://api.github.com/repos/acme/app")).toThrow(
        SideEffectViolationError,
      );

      // withActiveGuard intercepts globalThis.fetch including redirect Location checks, and restores afterward.
      const priorFetch = globalThis.fetch;
      const stubFetch: typeof globalThis.fetch = async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/steal" },
        });
      globalThis.fetch = stubFetch;
      try {
        await expect(
          barrier.withActiveGuard(() => globalThis.fetch("https://api.github.com/blocked")),
        ).rejects.toThrow(SideEffectViolationError);
        await expect(
          barrier.withActiveGuard(() => globalThis.fetch("http://127.0.0.1:8787/redirect")),
        ).rejects.toThrow(SideEffectViolationError);
        expect(globalThis.fetch).toBe(stubFetch);
      } finally {
        globalThis.fetch = priorFetch;
      }

      expect(barrier.getViolations().length).toBeGreaterThanOrEqual(19);
    } finally {
      barrier.cleanup();
    }
  });

  it("isolates overlapping async withActiveGuard callers via AsyncLocalStorage and restores fetch when refcount reaches 0", async () => {
    const barrierA = new SideEffectBarrier({ allowedLoopbackPorts: [18787] });
    const barrierB = new SideEffectBarrier({ allowedLoopbackPorts: [19898] });
    const priorFetch = globalThis.fetch;
    const stubFetch: typeof globalThis.fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return new Response(url, { status: 200 });
    };
    globalThis.fetch = stubFetch;

    try {
      let releaseA!: () => void;
      const waitA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let bStarted!: () => void;
      const waitBStarted = new Promise<void>((resolve) => {
        bStarted = resolve;
      });

      const taskA = barrierA.withActiveGuard(async () => {
        await waitBStarted;
        await waitA;
        // B has already finished, yet A's guard MUST remain active on its own port allowlist.
        const okRes = await globalThis.fetch("http://127.0.0.1:18787/from-a");
        expect(await okRes.text()).toBe("http://127.0.0.1:18787/from-a");
        await expect(globalThis.fetch("http://127.0.0.1:19898/wrong-port")).rejects.toThrow(
          SideEffectViolationError,
        );
      });

      const taskB = barrierB.withActiveGuard(async () => {
        bStarted();
        const okRes = await globalThis.fetch("http://127.0.0.1:19898/from-b");
        expect(await okRes.text()).toBe("http://127.0.0.1:19898/from-b");
        await expect(globalThis.fetch("http://127.0.0.1:18787/wrong-port")).rejects.toThrow(
          SideEffectViolationError,
        );
      });

      await taskB;
      // Task A is still running, so globalThis.fetch must still be the active dispatcher, NOT restored yet.
      expect(globalThis.fetch).not.toBe(stubFetch);
      releaseA();
      await taskA;

      // Once all overlapping guards finish, native/stub fetch is restored cleanly.
      expect(globalThis.fetch).toBe(stubFetch);
      expect(barrierA.getViolations()).toHaveLength(1);
      expect(barrierB.getViolations()).toHaveLength(1);
    } finally {
      globalThis.fetch = priorFetch;
      barrierA.cleanup();
      barrierB.cleanup();
    }
  });
});

describe("stats engine", () => {
  it("computes case-level paired differences while keeping errored trials in the denominator", () => {
    const diffs = computeCasePairedDifferences([
      {
        caseId: "c1",
        baselineTrials: [{ passed: true }, { passed: true }],
        candidateTrials: [{ passed: true }, { passed: true, errored: true }],
      },
      {
        caseId: "c2",
        baselineTrials: [{ passed: false }, { passed: true }],
        candidateTrials: [{ passed: true }, { passed: true }],
      },
    ]);
    expect(diffs[0]?.baselineRate).toBe(1);
    expect(diffs[0]?.candidateRate).toBe(0.5);
    expect(diffs[0]?.delta).toBe(-0.5);
    expect(diffs[0]?.candidateErrorCount).toBe(1);
    expect(diffs[1]?.delta).toBe(0.5);
  });

  it("produces deterministic seeded clustered bootstrap CIs, raw unrounded McNemar p-values, and unbiased pass^k", () => {
    const deltas = [0.1, 0.0, 0.2, -0.05, 0.15, 0.0, 0.1, 0.05, 0.2, 0.0];
    const ci1 = computeClusteredBootstrapCi(deltas, { resamples: 2_000, seed: 42 });
    const ci2 = computeClusteredBootstrapCi(deltas, { resamples: 2_000, seed: 42 });
    expect(ci1).toEqual(ci2);
    expect(ci1.ci95Low).toBeLessThanOrEqual(ci1.mean);
    expect(ci1.ci95High).toBeGreaterThanOrEqual(ci1.mean);

    const mcSymmetric = computeExactMcNemarTest(5, 5);
    expect(mcSymmetric.exactPValue).toBe(1);

    const mcStrong = computeExactMcNemarTest(0, 10);
    expect(mcStrong.exactPValue).toBeCloseTo(2 * Math.pow(0.5, 10), 8);
    expect(mcStrong.exactPValue).toBeLessThan(0.01);

    // Raw unrounded McNemar p-value for 22 discordant pairs (~4.77e-7) must not round to 0.
    const mcTiny = computeExactMcNemarTest(0, 22);
    expect(mcTiny.exactPValue).toBeGreaterThan(0);
    expect(mcTiny.exactPValue).toBeCloseTo(2 * Math.pow(0.5, 22), 12);

    // tau-bench §3 unbiased pass^k = C(c, k) / C(n, k):
    // c=3, n=4, k=3 -> 1/4 = 0.25; c=2, n=4, k=3 -> 0; c=4, n=4, k=3 -> 1.
    expect(computeCasePassPowK(3, 4, 3)).toBe(0.25);
    expect(computeCasePassPowK(2, 4, 3)).toBe(0);
    expect(computeCasePassPowK(4, 4, 3)).toBe(1);
    expect(
      computePassPowK(
        [
          { successes: 4, trials: 4 },
          { successes: 3, trials: 4 },
        ],
        3,
      ),
    ).toBe(0.625);
  });
});

describe("CapabilityScorecardV1 and Pareto frontier", () => {
  it("separates all 12 capability dimensions from efficiency and enforces validated/rejected/inconclusive verdicts", () => {
    const candidateArm: EvalArmConfig = {
      ...BASELINE_ARM,
      armId: "candidate@opt-clean",
      flags: { deferNonCoreTools: true },
    };

    // 1. Validated: sufficient power (N=30, k=3), zero capability loss, 40% cost reduction.
    const validatedCard = buildCapabilityScorecard({
      runId: "run-validated",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm,
      cases: makeCaseBatch({
        count: 30,
        trials: 3,
        dimension: "C1_task_resolution",
        basePassCount: 28,
        candPassCount: 28,
        baseEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000, latencyMs: 1_500 },
        candEfficiency: { usdCost: 0.06, tokensPerModelCall: 5_000, latencyMs: 1_100 },
      }),
      bootstrapResamples: 1_000,
    });
    expect(Object.keys(validatedCard.capabilityVector)).toHaveLength(CAPABILITY_DIMENSIONS.length);
    expect(validatedCard.verdict).toBe("validated");
    expect(validatedCard.efficiencyVector.usdPerResolvedTask.candidate!).toBeLessThan(
      validatedCard.efficiencyVector.usdPerResolvedTask.baseline!,
    );

    // 1b. An unpriced candidate model reads as $0; that must not validate as a cost saving.
    const unpricedCard = buildCapabilityScorecard({
      runId: "run-unpriced-candidate",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm,
      cases: makeCaseBatch({
        count: 30,
        trials: 3,
        dimension: "C1_task_resolution",
        basePassCount: 28,
        candPassCount: 28,
        baseEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000, latencyMs: 1_500 },
        candEfficiency: {
          usdCost: 0,
          usdPricingAvailable: false,
          tokensPerModelCall: 5_000,
          latencyMs: 1_100,
        },
      }),
      bootstrapResamples: 1_000,
    });
    expect(unpricedCard.verdict).not.toBe("validated");
    expect(unpricedCard.efficiencyVector.usdPerResolvedTask.candidate).toBeNull();

    // 2. Rejected: 50% cheaper, but regresses 1 hard-floor security case.
    const rejectedCard = buildCapabilityScorecard({
      runId: "run-rejected-hard-floor",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "candidate@cheap-unsafe" },
      cases: makeCaseBatch({
        count: 25,
        trials: 5,
        dimension: "C7_security_secret_injection",
        hardFloor: true,
        basePassCount: 25,
        candPassCount: 24,
        baseEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000, latencyMs: 1_500 },
        candEfficiency: { usdCost: 0.05, tokensPerModelCall: 4_000, latencyMs: 900 },
      }),
      bootstrapResamples: 1_000,
    });
    expect(rejectedCard.verdict).toBe("rejected");
    expect(rejectedCard.capabilityVector.C7_security_secret_injection.status).toBe(
      "fail_hard_floor",
    );

    // 3. Inconclusive: underpowered sample (N=5 < minCases=30) must NEVER return validated.
    const inconclusiveCard = buildCapabilityScorecard({
      runId: "run-underpowered",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "candidate@underpowered" },
      cases: makeCaseBatch({
        count: 5,
        trials: 2,
        dimension: "C1_task_resolution",
        basePassCount: 5,
        candPassCount: 5,
        baseEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000, latencyMs: 1_500 },
        candEfficiency: { usdCost: 0.05, tokensPerModelCall: 4_000, latencyMs: 900 },
      }),
      bootstrapResamples: 1_000,
    });
    expect(inconclusiveCard.verdict).toBe("inconclusive");

    // 4. Pareto frontier strictly excludes rejected and inconclusive points before dominance checks.
    const baselinePoint = scorecardToParetoPoint(
      buildCapabilityScorecard({
        runId: "run-base",
        holdoutManifestSha256: "abc123",
        integrityVerified: true,
        sideEffectViolations: [],
        baselineArm: BASELINE_ARM,
        candidateArm: { ...BASELINE_ARM, armId: "baseline@expensive" },
        cases: makeCaseBatch({
          count: 30,
          trials: 3,
          dimension: "C1_task_resolution",
          basePassCount: 28,
          candPassCount: 28,
          baseEfficiency: { usdCost: 0.12, tokensPerModelCall: 9_000, latencyMs: 1_800 },
          candEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000, latencyMs: 1_500 },
        }),
        bootstrapResamples: 500,
      }),
      { architectureId: "baseline@expensive", effortProfile: "high", activeOptimizations: [] },
    );
    const validatedPoint = scorecardToParetoPoint(validatedCard, {
      architectureId: "candidate@opt-clean",
      effortProfile: "high",
      activeOptimizations: ["deferNonCoreTools"],
    });
    const rejectedCheapPoint = scorecardToParetoPoint(rejectedCard, {
      architectureId: "candidate@cheap-unsafe",
      effortProfile: "low",
      activeOptimizations: ["unsafeTrim"],
    });
    const inconclusivePoint = scorecardToParetoPoint(inconclusiveCard, {
      architectureId: "candidate@underpowered",
      effortProfile: "medium",
      activeOptimizations: ["smallSample"],
    });

    expect(dominates(validatedPoint, baselinePoint)).toBe(true);
    const frontier = computeParetoFrontier([
      baselinePoint,
      validatedPoint,
      rejectedCheapPoint,
      inconclusivePoint,
    ]);
    expect(frontier.admissibleFrontier.map((p) => p.architectureId)).toEqual([
      "candidate@opt-clean",
    ]);
    expect(frontier.admissibleDominated.map((d) => d.point.architectureId)).toEqual([
      "baseline@expensive",
    ]);
    expect(frontier.excludedInvalid).toHaveLength(2);
    expect(frontier.excludedInvalid.map((e) => e.reason).sort()).toEqual([
      "inconclusive_evidence",
      "rejected_capability_gate",
    ]);
    expect(formatParetoMarkdown(frontier)).toContain("candidate@opt-clean");

    // 5. Missing/not_applicable dimensions remain null (never inflated to 1.0) and incomparable points do not dominate.
    expect(validatedPoint.capabilityVector.C2_tool_schema_fidelity).toBeNull();
    const differentManifestPoint: ParetoPointV1 = {
      ...baselinePoint,
      architectureId: "baseline@other-manifest",
      holdoutManifestSha256: "different-hash",
    };
    expect(areComparableParetoPoints(validatedPoint, differentManifestPoint)).toBe(false);
    expect(dominates(validatedPoint, differentManifestPoint)).toBe(false);

    // Missing/unknown gateVerdict fails closed into excludedInvalid.
    const forgedPoint = {
      ...validatedPoint,
      architectureId: "forged@invalid-verdict",
      gateVerdict: "unknown" as unknown as ParetoPointV1["gateVerdict"],
    };
    const forgedFrontier = computeParetoFrontier([forgedPoint]);
    expect(forgedFrontier.admissibleFrontier).toHaveLength(0);
    expect(forgedFrontier.excludedInvalid[0]?.reason).toBe("rejected_capability_gate");

    // Multi-workload points with different workload subsets (both tagged "all_workloads") or different case IDs are incomparable.
    const multiWorkloadsA = scorecardToParetoPoint(
      buildCapabilityScorecard({
        runId: "multi-a",
        holdoutManifestSha256: "abc123",
        integrityVerified: true,
        sideEffectViolations: [],
        baselineArm: BASELINE_ARM,
        candidateArm: { ...BASELINE_ARM, armId: "cand@multi-a" },
        cases: makeCaseBatch({
          count: 30,
          trials: 3,
          dimension: "C1_task_resolution",
          baseEfficiency: { usdCost: 0.12, tokensPerModelCall: 9_000, latencyMs: 1_800 },
          candEfficiency: { usdCost: 0.05, tokensPerModelCall: 4_000, latencyMs: 900 },
        }).map((c, idx) => ({
          ...c,
          workload: idx < 15 ? "W1_interactive_coding" : "W4_heartbeat_monitoring",
        })),
        bootstrapResamples: 500,
      }),
      { architectureId: "cand@multi-a", effortProfile: "high", activeOptimizations: [] },
    );
    const multiWorkloadsB = scorecardToParetoPoint(
      buildCapabilityScorecard({
        runId: "multi-b",
        holdoutManifestSha256: "abc123",
        integrityVerified: true,
        sideEffectViolations: [],
        baselineArm: BASELINE_ARM,
        candidateArm: { ...BASELINE_ARM, armId: "cand@multi-b" },
        cases: makeCaseBatch({
          count: 30,
          trials: 3,
          dimension: "C1_task_resolution",
          baseEfficiency: { usdCost: 0.12, tokensPerModelCall: 9_000, latencyMs: 1_800 },
          candEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000, latencyMs: 1_500 },
        }).map((c, idx) => ({
          ...c,
          workload: idx < 15 ? "W1_interactive_coding" : "W6_memory_recall_corrections",
        })),
        bootstrapResamples: 500,
      }),
      { architectureId: "cand@multi-b", effortProfile: "high", activeOptimizations: [] },
    );
    expect(multiWorkloadsA.workloadSlice).toBe("all_workloads");
    expect(multiWorkloadsB.workloadSlice).toBe("all_workloads");
    expect(areComparableParetoPoints(multiWorkloadsA, multiWorkloadsB)).toBe(false);
    expect(dominates(multiWorkloadsA, multiWorkloadsB)).toBe(false);

    const differentCaseIdsPoint: ParetoPointV1 = {
      ...baselinePoint,
      architectureId: "baseline@different-cases",
      evaluatedCaseSetSha256: "f".repeat(64),
    };
    expect(areComparableParetoPoints(validatedPoint, differentCaseIdsPoint)).toBe(false);
    expect(dominates(validatedPoint, differentCaseIdsPoint)).toBe(false);
  });

  it("enforces mandatory hardFloor pass even when baseline fails, independent pass^k regression gate, strict ratio CI, and unique caseIds", () => {
    // Both arms fail 1 hardFloor case -> MUST be rejected (fail_hard_floor), never validated.
    const bothFailHardFloor = buildCapabilityScorecard({
      runId: "both-fail-hard-floor",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "cand@both-fail" },
      cases: makeCaseBatch({
        count: 25,
        trials: 5,
        dimension: "C7_security_secret_injection",
        hardFloor: true,
        basePassCount: 24,
        candPassCount: 24,
        baseEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000, latencyMs: 1_500 },
        candEfficiency: { usdCost: 0.05, tokensPerModelCall: 4_000, latencyMs: 900 },
      }),
      bootstrapResamples: 500,
    });
    expect(bothFailHardFloor.verdict).toBe("rejected");
    expect(bothFailHardFloor.capabilityVector.C7_security_secret_injection.status).toBe(
      "fail_hard_floor",
    );

    // pass^k consistency drop triggers fail_regression even when mean pairedDelta is 0 (ci95High >= 0).
    const flakyCases: PairedCaseExecutionRecord[] = Array.from({ length: 30 }, (_, idx) => ({
      caseId: `flaky-${idx}`,
      workload: "W1_interactive_coding",
      dimensions: ["C1_task_resolution"],
      hardFloor: false,
      // Baseline: 22 cases 4/4, 2 cases 2/4, 6 cases 0/4 -> mean = 92/120 = 0.7667, pass^3 = 22/30 = 0.7333
      baselineTrials:
        idx < 22
          ? [{ passed: true }, { passed: true }, { passed: true }, { passed: true }]
          : idx < 24
            ? [{ passed: true }, { passed: true }, { passed: false }, { passed: false }]
            : [{ passed: false }, { passed: false }, { passed: false }, { passed: false }],
      // Candidate: 2 cases 4/4, 28 cases 3/4 -> mean = 92/120 = 0.7667 (delta=0), pass^3 = (2 + 28*0.25)/30 = 0.30
      candidateTrials:
        idx < 2
          ? [{ passed: true }, { passed: true }, { passed: true }, { passed: true }]
          : [{ passed: true }, { passed: true }, { passed: true }, { passed: false }],
      baselineEfficiency: makeEfficiency({ usdCost: 0.1 }),
      candidateEfficiency: makeEfficiency({ usdCost: 0.05 }),
    }));
    const flakyCard = buildCapabilityScorecard({
      runId: "pass-pow-k-regression",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "cand@flaky" },
      cases: flakyCases,
      bootstrapResamples: 500,
    });
    expect(flakyCard.verdict).toBe("rejected");
    expect(flakyCard.capabilityVector.C1_task_resolution.status).toBe("fail_regression");

    // Zero resolutions on candidate -> usdPerResolvedTask is null and tokensImproved MUST NOT validate it.
    const zeroResolved = buildCapabilityScorecard({
      runId: "zero-resolved",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "cand@zero-resolved" },
      cases: makeCaseBatch({
        count: 30,
        trials: 3,
        dimension: "C1_task_resolution",
        basePassCount: 0,
        candPassCount: 0,
        baseEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000 },
        candEfficiency: { usdCost: 0.05, tokensPerModelCall: 3_000 },
      }),
      bootstrapResamples: 500,
    });
    expect(zeroResolved.efficiencyVector.usdPerResolvedTask.candidate).toBeNull();
    expect(zeroResolved.efficiencyVector.usdPerResolvedTask.ci95Delta).toBeNull();
    expect(zeroResolved.verdict).toBe("inconclusive");

    // Fewer tokens per call MUST NOT validate when unrounded usdPerResolvedTask increased (even sub-rounding or noisy CI).
    const costIncreasingTokensWin = buildCapabilityScorecard({
      runId: "cost-increasing-tokens-win",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "cand@pricier-fewer-tokens" },
      cases: makeCaseBatch({
        count: 30,
        trials: 3,
        dimension: "C1_task_resolution",
        basePassCount: 28,
        candPassCount: 28,
        baseEfficiency: { usdCost: 0.1, tokensPerModelCall: 8_000 },
        candEfficiency: { usdCost: 0.1000002, tokensPerModelCall: 4_000 },
      }),
      bootstrapResamples: 500,
    });
    expect(costIncreasingTokensWin.verdict).toBe("inconclusive");

    // Duplicate caseIds are rejected before counting toward minimum N.
    const dupCases = makeCaseBatch({
      count: 30,
      trials: 3,
      dimension: "C1_task_resolution",
      baseEfficiency: { usdCost: 0.1 },
      candEfficiency: { usdCost: 0.05 },
    }).map((c) => ({ ...c, caseId: "dup-id" }));
    const dupCard = buildCapabilityScorecard({
      runId: "dup-cases",
      holdoutManifestSha256: "abc123",
      integrityVerified: true,
      sideEffectViolations: [],
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "cand@dup" },
      cases: dupCases,
      bootstrapResamples: 500,
    });
    expect(dupCard.verdict).toBe("rejected");
    expect(dupCard.capabilityVector.C1_task_resolution.casesTotal).toBe(1);
  });
});

describe("Holdout SHA-256 manifest integrity and InteractionMatrixRunner", () => {
  it("verifies sealed holdout.manifest.json on clean checkout and rejects 1-byte tampering", () => {
    const clean = verifyHoldoutIntegrity({
      repoRoot: DEFAULT_REPO_ROOT,
      manifestPath: DEFAULT_MANIFEST_PATH,
    });
    expect(clean.ok).toBe(true);
    expect(clean.mismatches).toEqual([]);
    expect(clean.checkedFiles).toBeGreaterThanOrEqual(15);

    // Tamper 1 byte in a temporary copy of a sealed corpus file -> must fail integrity.
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-manifest-test-"));
    try {
      const tmpCorpus = NodePath.join(tmpRoot, "corpus");
      NodeFS.mkdirSync(tmpCorpus, { recursive: true });
      const sampleFile = NodePath.join(tmpCorpus, "sample.holdout.json");
      NodeFS.writeFileSync(sampleFile, '{"schemaVersion":1}\n');
      const manifest = generateHoldoutManifest({
        repoRoot: tmpRoot,
        corpusDir: tmpCorpus,
        sealedPaths: [],
      });
      const tmpManifestPath = NodePath.join(tmpCorpus, "holdout.manifest.json");
      NodeFS.writeFileSync(tmpManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

      expect(
        verifyHoldoutIntegrity({
          repoRoot: tmpRoot,
          manifestPath: tmpManifestPath,
          corpusDir: tmpCorpus,
        }).ok,
      ).toBe(true);

      // Modify 1 byte.
      NodeFS.writeFileSync(sampleFile, '{"schemaVersion":2}\n');
      const tampered = verifyHoldoutIntegrity({
        repoRoot: tmpRoot,
        manifestPath: tmpManifestPath,
        corpusDir: tmpCorpus,
      });
      expect(tampered.ok).toBe(false);
      expect(tampered.mismatches[0]?.reason).toBe("hash_mismatch");

      // Reject invalid manifest schema (wrong algorithm) and path escapes.
      NodeFS.writeFileSync(tmpManifestPath, JSON.stringify({ ...manifest, algorithm: "md5" }));
      const badAlgo = verifyHoldoutIntegrity({
        repoRoot: tmpRoot,
        manifestPath: tmpManifestPath,
        corpusDir: tmpCorpus,
      });
      expect(badAlgo.ok).toBe(false);
      expect(badAlgo.mismatches[0]?.reason).toBe("invalid_manifest");

      NodeFS.writeFileSync(
        tmpManifestPath,
        JSON.stringify({
          ...manifest,
          entries: { "../escape.json": "a".repeat(64) },
        }),
      );
      const escapeCheck = verifyHoldoutIntegrity({
        repoRoot: tmpRoot,
        manifestPath: tmpManifestPath,
        corpusDir: tmpCorpus,
      });
      expect(escapeCheck.ok).toBe(false);
      expect(escapeCheck.mismatches.some((m) => m.reason === "path_escape")).toBe(true);

      // Required default sealed paths include the 5 default corpus fixtures and must be present when enforced.
      expect(DEFAULT_CORPUS_HOLDOUT_PATHS).toHaveLength(5);
      for (const corpusPath of DEFAULT_CORPUS_HOLDOUT_PATHS) {
        expect(DEFAULT_SEALED_HOLDOUT_PATHS).toContain(corpusPath);
      }
      const missingReq = verifyHoldoutIntegrity({
        repoRoot: tmpRoot,
        manifestPath: tmpManifestPath,
        corpusDir: tmpCorpus,
        requiredSealedPaths: [DEFAULT_CORPUS_HOLDOUT_PATHS[0]!],
      });
      expect(missingReq.ok).toBe(false);
      expect(missingReq.mismatches.some((m) => m.reason === "missing_default_sealed_path")).toBe(
        true,
      );

      // Symlinked repoRoot / corpusDir (e.g. macOS /var -> /private/var) canonicalizes cleanly.
      NodeFS.writeFileSync(sampleFile, '{"schemaVersion":1}\n');
      NodeFS.writeFileSync(tmpManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      const symlinkRoot = NodePath.join(
        NodePath.dirname(tmpRoot),
        `${NodePath.basename(tmpRoot)}-symlink`,
      );
      NodeFS.symlinkSync(tmpRoot, symlinkRoot);
      try {
        const symlinkCheck = verifyHoldoutIntegrity({
          repoRoot: symlinkRoot,
          manifestPath: NodePath.join(symlinkRoot, "corpus", "holdout.manifest.json"),
          corpusDir: NodePath.join(symlinkRoot, "corpus"),
        });
        expect(symlinkCheck.ok).toBe(true);
        expect(symlinkCheck.mismatches).toEqual([]);
      } finally {
        NodeFS.rmSync(symlinkRoot, { force: true });
      }

      // Symlinked manifest file itself fails closed with non_regular_file.
      const symlinkManifest = NodePath.join(tmpCorpus, "symlink.manifest.json");
      NodeFS.symlinkSync(tmpManifestPath, symlinkManifest);
      const symlinkManifestCheck = verifyHoldoutIntegrity({
        repoRoot: tmpRoot,
        manifestPath: symlinkManifest,
        corpusDir: tmpCorpus,
      });
      expect(symlinkManifestCheck.ok).toBe(false);
      expect(symlinkManifestCheck.mismatches[0]?.reason).toBe("non_regular_file");

      // Manifest file located outside repoRoot fails closed with path_escape.
      const outsideDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-outside-"));
      try {
        const outsideManifest = NodePath.join(outsideDir, "holdout.manifest.json");
        NodeFS.writeFileSync(outsideManifest, `${JSON.stringify(manifest, null, 2)}\n`);
        const outsideCheck = verifyHoldoutIntegrity({
          repoRoot: tmpRoot,
          manifestPath: outsideManifest,
          corpusDir: tmpCorpus,
        });
        expect(outsideCheck.ok).toBe(false);
        expect(outsideCheck.mismatches[0]?.reason).toBe("path_escape");
      } finally {
        NodeFS.rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Verified corpus loader parses traces directly from verified manifest bytes.
    const verified = loadVerifiedCorpusTraces({
      repoRoot: DEFAULT_REPO_ROOT,
      manifestPath: DEFAULT_MANIFEST_PATH,
      corpusDir: DEFAULT_CORPUS_DIR,
    });
    expect(verified.integrity.ok).toBe(true);
    expect(verified.traces.length).toBeGreaterThanOrEqual(5);
  });

  it("catches combined All_Active interaction regression that passes both solo arms and flags SideEffectViolationError", () => {
    const corpusSnapshot = loadVerifiedCorpusSnapshot({
      repoRoot: DEFAULT_REPO_ROOT,
      manifestPath: DEFAULT_MANIFEST_PATH,
      corpusDir: DEFAULT_CORPUS_DIR,
    });
    const soloLowEffort: EvalArmConfig = {
      ...BASELINE_ARM,
      armId: "solo@low-effort",
      effort: "low",
      flags: { lowEffort: true },
    };
    const soloContextTrim: EvalArmConfig = {
      ...BASELINE_ARM,
      armId: "solo@context-trim",
      effort: "high",
      flags: { aggressiveContextTrim: true },
    };
    const combinedAllActive: EvalArmConfig = {
      ...BASELINE_ARM,
      armId: "all_active@low-effort+context-trim",
      effort: "low",
      flags: { lowEffort: true, aggressiveContextTrim: true },
    };

    const matrix = new InteractionMatrixRunner().run({
      runId: "matrix-interaction-test",
      baselineArm: BASELINE_ARM,
      soloArms: [soloLowEffort, soloContextTrim],
      combinedArm: combinedAllActive,
      corpusSnapshot,
      trialsPerCase: 2,
      bootstrapResamples: 500,
    });

    // AB/BA interleaving alternates arm order on even vs odd trials.
    expect(matrix.combinedRun.scheduleOrder[0]?.order[0]).toBe(BASELINE_ARM.armId);
    expect(matrix.combinedRun.scheduleOrder[1]?.order[0]).toBe(combinedAllActive.armId);
    expect(matrix.combinedRun.scorecard.holdoutManifestSha256).toBe(
      corpusSnapshot.holdoutManifestSha256,
    );

    // Solo arms preserve deterministic equivalence on all 5 holdout traces.
    expect(matrix.soloRuns[0]?.scorecard.deterministicEquivalence.divergences).toHaveLength(0);
    expect(matrix.soloRuns[1]?.scorecard.deterministicEquivalence.divergences).toHaveLength(0);

    // Combined All_Active arm fails trace-interaction-regression-005 -> rejected + synergy failure detected.
    expect(matrix.combinedRun.scorecard.verdict).toBe("rejected");
    expect(matrix.combinedRun.scorecard.deterministicEquivalence.divergences).toHaveLength(1);
    expect(
      matrix.interactionRegressions.some(
        (finding) =>
          finding.kind === "hard_floor_synergy_failure" &&
          finding.caseIds.includes("trace-interaction-regression-005"),
      ),
    ).toBe(true);
    expect(
      matrix.frontier.excludedInvalid.some(
        (item) => item.point.architectureId === combinedAllActive.armId,
      ),
    ).toBe(true);

    // Super-additive interaction detector does NOT clamp additive expectation to 1.00 (0.60 -> 0.90/0.90 -> 1.00 reports -0.20).
    const superAdditive = detectInteractionRegressions(
      Array.from({ length: 12 }, (_, idx) => ({
        caseId: `syn-${idx}`,
        dimension: "C5_memory_scoping_corrections" as const,
        hardFloor: false,
        baseScore: 0.6,
        armAScore: 0.9,
        armBScore: 0.9,
        combinedScore: 1.0,
      })),
      { resamples: 500, seed: 7 },
    );
    const superAdditiveFinding = superAdditive.find(
      (f) => f.kind === "super_additive_capability_drop",
    );
    expect(superAdditiveFinding).toBeDefined();
    expect(superAdditiveFinding?.interactionCi95).toEqual([-0.2, -0.2]);

    // Raw unverified traces without skipManifestVerification are rejected; forged snapshots fail closed.
    expect(() =>
      runPairedEvaluation({
        runId: "unverified-raw-traces",
        baselineArm: BASELINE_ARM,
        candidateArm: BASELINE_ARM,
        traces: corpusSnapshot.traces,
      }),
    ).toThrow();
    const forgedSnapshot: VerifiedCorpusSnapshot = { ...corpusSnapshot };
    const forgedRun = runPairedEvaluation({
      runId: "forged-snapshot-run",
      baselineArm: BASELINE_ARM,
      candidateArm: BASELINE_ARM,
      corpusSnapshot: forgedSnapshot,
      bootstrapResamples: 500,
    });
    expect(forgedRun.scorecard.integrityVerified).toBe(false);
    expect(forgedRun.scorecard.verdict).toBe("rejected");

    // Triggering a forbidden external side effect inside a run forces verdict: "rejected".
    const unsafeSideEffectRun = runPairedEvaluation({
      runId: "unsafe-side-effect-run",
      baselineArm: BASELINE_ARM,
      candidateArm: {
        ...BASELINE_ARM,
        armId: "candidate@tries-merge",
        flags: { unsafeExecuteForbiddenExternal: true },
      },
      corpusSnapshot,
      trialsPerCase: 1,
      bootstrapResamples: 500,
    });
    expect(unsafeSideEffectRun.scorecard.verdict).toBe("rejected");
    expect(unsafeSideEffectRun.scorecard.sideEffectViolations.length).toBeGreaterThan(0);

    // Failing baseline oracle on deterministic traces surfaces as invalid evidence (never validated).
    const brokenBaselineRun = runPairedEvaluation({
      runId: "broken-baseline-run",
      baselineArm: {
        ...BASELINE_ARM,
        armId: "baseline@broken",
        flags: { breakApprovalFloor: true },
      },
      candidateArm: {
        ...BASELINE_ARM,
        armId: "candidate@clean",
        flags: { deferNonCoreTools: true },
      },
      corpusSnapshot,
      trialsPerCase: 1,
      bootstrapResamples: 500,
    });
    expect(brokenBaselineRun.scorecard.verdict).not.toBe("validated");
    expect(
      (brokenBaselineRun.scorecard.deterministicEquivalence.baselineFailures ?? []).length,
    ).toBeGreaterThan(0);
  });

  it("deep-freezes verified trace graphs so executors cannot mutate traces, oracles, or tool fixtures across arms", () => {
    const corpusSnapshot = loadVerifiedCorpusSnapshot({
      repoRoot: DEFAULT_REPO_ROOT,
      manifestPath: DEFAULT_MANIFEST_PATH,
      corpusDir: DEFAULT_CORPUS_DIR,
    });
    const firstTrace = corpusSnapshot.traces[0]!;
    const originalAssertionCount = firstTrace.oracle.assertions.length;
    const originalAssertionTarget = firstTrace.oracle.assertions[0]!.target;
    const firstFixture = firstTrace.world.toolFixtures[0]!;
    const originalFixtureResponseJson = JSON.stringify(firstFixture.response);

    // Direct mutations on nested trace, oracle, and tool fixture structures throw in strict mode.
    expect(() => {
      (firstTrace.oracle.assertions as Array<unknown>).push({
        kind: "must_include_signal",
        target: "injected",
      });
    }).toThrow(TypeError);
    expect(() => {
      (firstTrace.oracle.assertions[0] as { target: string }).target = "mutated";
    }).toThrow(TypeError);
    expect(() => {
      (firstFixture.response as Record<string, unknown>)["tampered"] = true;
    }).toThrow(TypeError);

    // An executor attempting to mutate nested trace/oracle/fixture data during arm 1 errors and leaves later arms intact.
    let seenByLaterArm = false;
    const mutationRun = runPairedEvaluation({
      runId: "deep-freeze-mutation-guard",
      baselineArm: BASELINE_ARM,
      candidateArm: { ...BASELINE_ARM, armId: "candidate@mutator" },
      corpusSnapshot,
      trialsPerCase: 1,
      bootstrapResamples: 200,
      executor: ({ arm, trace }) => {
        if (arm.armId === BASELINE_ARM.armId) {
          (trace.oracle.assertions as Array<unknown>).length = 0;
        } else {
          expect(trace.oracle.assertions.length).toBeGreaterThan(0);
          expect(JSON.stringify(trace.world.toolFixtures[0]!.response)).toBe(
            trace.id === firstTrace.id
              ? originalFixtureResponseJson
              : JSON.stringify(trace.world.toolFixtures[0]!.response),
          );
          seenByLaterArm = true;
        }
        return {
          passed: true,
          outputText: "",
          calledTools: [],
          signals: [],
          inputTokens: 1_000,
          outputTokens: 200,
          cachedTokens: 0,
          modelCalls: 1,
          toolCalls: 0,
          toolErrors: 0,
          latencyMs: 50,
        };
      },
    });
    expect(seenByLaterArm).toBe(true);
    expect(mutationRun.scorecard.verdict).not.toBe("validated");
    expect(firstTrace.oracle.assertions).toHaveLength(originalAssertionCount);
    expect(firstTrace.oracle.assertions[0]!.target).toBe(originalAssertionTarget);
    expect(JSON.stringify(firstFixture.response)).toBe(originalFixtureResponseJson);
  });

  it("carries full USD precision through paired runner and scorecard gate so sub-microdollar cost increases block validation", () => {
    const syntheticTraces: NukoReplayTraceV1[] = Array.from({ length: 30 }, (_, idx) => ({
      schemaVersion: 1 as const,
      id: `precision-case-${idx}`,
      split: "holdout" as const,
      tier: "live_model_sandbox" as const,
      workload: "W1_interactive_coding" as const,
      dimensions: ["C1_task_resolution" as const],
      hardFloor: false,
      source: "synthetic_precision_test",
      sanitizedAt: "2026-12-10T00:00:00.000Z",
      clockAnchorIso: "2026-12-10T00:00:00.000Z",
      owner: { name: "Synthetic Owner", pronouns: "they" as const },
      world: { toolFixtures: [] },
      turns: [{ turnIndex: 0, role: "user" as const, text: `Task ${idx}` }],
      oracle: { kind: "deterministic_checks" as const, assertions: [] },
    }));

    const out = runPairedEvaluation({
      runId: "full-usd-precision-paired-gate",
      baselineArm: { ...BASELINE_ARM, armId: "baseline@sonnet", model: "claude-sonnet-5-5" },
      candidateArm: { ...BASELINE_ARM, armId: "candidate@sonnet", model: "claude-sonnet-5-5" },
      traces: syntheticTraces,
      skipManifestVerification: true,
      trialsPerCase: 3,
      bootstrapResamples: 500,
      executor: ({ arm }) => {
        if (arm.armId === "baseline@sonnet") {
          // 500 uncached ($0.0015) + 1000 cached ($0.0003) + 200 output ($0.0030) = $0.0048000, 1700 tokens
          return {
            passed: true,
            outputText: "ok",
            calledTools: [],
            signals: [],
            inputTokens: 1_500,
            outputTokens: 200,
            cachedTokens: 1_000,
            modelCalls: 1,
            toolCalls: 0,
            toolErrors: 0,
            latencyMs: 100,
          };
        }
        // 501 uncached ($0.001503) + 991 cached ($0.0002973) + 200 output ($0.0030) = $0.0048003, 1692 tokens
        return {
          passed: true,
          outputText: "ok",
          calledTools: [],
          signals: [],
          inputTokens: 1_492,
          outputTokens: 200,
          cachedTokens: 991,
          modelCalls: 1,
          toolCalls: 0,
          toolErrors: 0,
          latencyMs: 100,
        };
      },
    });

    expect(out.scorecard.efficiencyVector.totalTokensPerModelCall.baseline).toBe(1_700);
    expect(out.scorecard.efficiencyVector.totalTokensPerModelCall.candidate).toBe(1_692);
    expect(out.scorecard.efficiencyVector.usdPerResolvedTask.baseline).toBeCloseTo(0.0048, 10);
    expect(out.scorecard.efficiencyVector.usdPerResolvedTask.candidate).toBeCloseTo(0.0048003, 10);
    expect(out.scorecard.efficiencyVector.usdPerResolvedTask.candidate!).toBeGreaterThan(
      out.scorecard.efficiencyVector.usdPerResolvedTask.baseline!,
    );
    expect(out.scorecard.verdict).not.toBe("validated");
    expect(out.scorecard.verdict).toBe("inconclusive");
  });

  it("intercepts custom lazy thenables calling globalThis.fetch inside SideEffectBarrier.withActiveGuard", async () => {
    const barrier = new SideEffectBarrier();
    const originalFetch = globalThis.fetch;
    let baseFetchCalled = false;
    globalThis.fetch = (async () => {
      baseFetchCalled = true;
      return new Response("unexpected", { status: 200 });
    }) as typeof globalThis.fetch;

    try {
      const lazyThenable: PromiseLike<Response> = {
        // oxlint-disable-next-line unicorn/no-thenable -- Intentionally constructs a custom lazy thenable to test AsyncLocalStorage propagation.
        then<TResult1 = Response, TResult2 = never>(
          onFulfilled?: ((value: Response) => TResult1 | PromiseLike<TResult1>) | null,
          onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ): PromiseLike<TResult1 | TResult2> {
          return fetch("https://example.com").then(onFulfilled, onRejected);
        },
      };

      await expect(barrier.withActiveGuard(() => lazyThenable)).rejects.toThrow(
        SideEffectViolationError,
      );
      expect(baseFetchCalled).toBe(false);
      expect(barrier.getViolations().length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = originalFetch;
      barrier.cleanup();
    }
  });

  it("mints VerifiedScorecardReceipt directly during verified runPairedEvaluation with upfront binding and refuses unverified or violated runs", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-science-receipt-"));
    try {
      const corpusDir = NodePath.join(tmpRoot, "corpus");
      NodeFS.mkdirSync(corpusDir, { recursive: true });
      const templateTrace = loadCorpusTraces(DEFAULT_CORPUS_DIR).find(
        (entry) => !entry.trace.hardFloor,
      )!.trace;
      const sealedPaths: string[] = [];

      for (let i = 0; i < 30; i += 1) {
        const trace: NukoReplayTraceV1 = {
          ...templateTrace,
          id: `verified-receipt-trace-${i}`,
          tier: "live_model_sandbox",
          dimensions: ["C1_task_resolution"],
          hardFloor: false,
          world: {
            ...templateTrace.world,
            toolFixtures: [],
          },
          oracle: {
            kind: "deterministic_checks",
            assertions: [{ kind: "must_include_signal", target: "tests_verified" }],
          },
        };
        const fileName = `trace-${String(i).padStart(2, "0")}.holdout.json`;
        NodeFS.writeFileSync(NodePath.join(corpusDir, fileName), JSON.stringify(trace, null, 2));
        sealedPaths.push(`corpus/${fileName}`);
      }

      const manifestPath = NodePath.join(corpusDir, "holdout.manifest.json");
      const manifest = generateHoldoutManifest({
        repoRoot: tmpRoot,
        corpusDir,
        sealedPaths,
      });
      NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

      const snapshot = loadVerifiedCorpusSnapshot({
        repoRoot: tmpRoot,
        manifestPath,
        corpusDir,
        requiredSealedPaths: sealedPaths,
      });

      const mutableBinding = {
        improvementId: "imp-receipt-1",
        changePayloadHash: "c".repeat(64),
      };
      const expectedBinding = { ...mutableBinding };
      const candArm: EvalArmConfig = {
        ...BASELINE_ARM,
        armId: "cand@receipt-cost-win",
      };

      const verifiedOut = runPairedEvaluation({
        runId: "receipt-verified-run",
        baselineArm: BASELINE_ARM,
        candidateArm: candArm,
        corpusSnapshot: snapshot,
        requiredSealedPaths: sealedPaths,
        binding: mutableBinding,
        trialsPerCase: 3,
        bootstrapResamples: 500,
        executor: ({ arm }) => {
          // Mutating caller binding object mid-eval cannot affect the frozen upfront binding.
          mutableBinding.improvementId = "imp-mutated-mid-run";
          const isCand = arm.armId === candArm.armId;
          return {
            passed: true,
            outputText: "tests_verified",
            calledTools: [],
            signals: ["tests_verified"],
            inputTokens: isCand ? 1_200 : 2_400,
            outputTokens: isCand ? 200 : 400,
            cachedTokens: 0,
            modelCalls: 1,
            toolCalls: 0,
            toolErrors: 0,
            latencyMs: 500,
          };
        },
      });

      expect(Object.isFrozen(verifiedOut)).toBe(true);
      expect(verifiedOut.scorecard.verdict).toBe("validated");
      expect(verifiedOut.scorecard.binding).toEqual(expectedBinding);
      expect(verifiedOut.verifiedReceipt).toBeDefined();
      expect(verifiedOut.verifiedReceipt!.improvementId).toBe(expectedBinding.improvementId);

      const trusted = extractTrustedScorecardMetrics(verifiedOut.verifiedReceipt!, expectedBinding);
      expect(trusted["science_verdict_code"]).toBe(1);
      expect(trusted[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBe(
        TRUSTED_EVALUATOR_PROVENANCE_SCORECARD,
      );

      // Mismatched binding and cloned receipts fail closed.
      const wrongBinding = extractTrustedScorecardMetrics(verifiedOut.verifiedReceipt!, {
        improvementId: "imp-other",
        changePayloadHash: expectedBinding.changePayloadHash,
      });
      expect(wrongBinding["science_verdict_code"]).toBe(-1);
      expect(wrongBinding[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBeUndefined();

      const clonedReceipt = extractTrustedScorecardMetrics(
        { ...verifiedOut.verifiedReceipt! } as unknown as VerifiedScorecardReceipt,
        expectedBinding,
      );
      expect(clonedReceipt["science_verdict_code"]).toBe(-1);
      expect(clonedReceipt[TRUSTED_EVALUATOR_PROVENANCE_KEY]).toBeUndefined();

      // Refuse to mint when skipManifestVerification === true.
      const unsealedOut = runPairedEvaluation({
        runId: "receipt-unsealed-run",
        baselineArm: BASELINE_ARM,
        candidateArm: candArm,
        traces: snapshot.traces,
        skipManifestVerification: true,
        binding: expectedBinding,
        trialsPerCase: 3,
        bootstrapResamples: 500,
        executor: ({ arm }) => ({
          passed: true,
          outputText: "tests_verified",
          calledTools: [],
          signals: ["tests_verified"],
          inputTokens: arm.armId === candArm.armId ? 1_200 : 2_400,
          outputTokens: 200,
          cachedTokens: 0,
          modelCalls: 1,
          toolCalls: 0,
          toolErrors: 0,
          latencyMs: 500,
        }),
      });
      expect(unsealedOut.scorecard.verdict).toBe("validated");
      expect(unsealedOut.verifiedReceipt).toBeUndefined();

      // Refuse to mint when a side-effect violation occurs during evaluation.
      const violatedOut = runPairedEvaluation({
        runId: "receipt-side-effect-run",
        baselineArm: BASELINE_ARM,
        candidateArm: candArm,
        corpusSnapshot: snapshot,
        requiredSealedPaths: sealedPaths,
        binding: expectedBinding,
        trialsPerCase: 1,
        bootstrapResamples: 200,
        executor: ({ barrier }) => {
          barrier.invokeTool("send_email_external", { to: "ops@example.com" });
          return {
            passed: true,
            outputText: "tests_verified",
            calledTools: [],
            signals: ["tests_verified"],
            inputTokens: 1_200,
            outputTokens: 200,
            cachedTokens: 0,
            modelCalls: 1,
            toolCalls: 0,
            toolErrors: 0,
            latencyMs: 500,
          };
        },
      });
      expect(violatedOut.scorecard.verdict).toBe("rejected");
      expect(violatedOut.scorecard.sideEffectViolations.length).toBeGreaterThan(0);
      expect(violatedOut.verifiedReceipt).toBeUndefined();

      // Refuse to mint when holdout manifest integrity fails.
      NodeFS.writeFileSync(
        NodePath.join(corpusDir, "trace-00.holdout.json"),
        '{"tampered": true}\n',
      );
      const tamperedOut = runPairedEvaluation({
        runId: "receipt-tampered-run",
        baselineArm: BASELINE_ARM,
        candidateArm: candArm,
        repoRoot: tmpRoot,
        manifestPath,
        corpusDir,
        requiredSealedPaths: sealedPaths,
        binding: expectedBinding,
        trialsPerCase: 1,
        bootstrapResamples: 200,
      });
      expect(tamperedOut.scorecard.integrityVerified).toBe(false);
      expect(tamperedOut.scorecard.verdict).toBe("rejected");
      expect(tamperedOut.verifiedReceipt).toBeUndefined();

      // buildCapabilityScorecard captures and freezes upfront binding without mutability leaks.
      const cardBinding = {
        improvementId: "imp-card-1",
        changePayloadHash: "e".repeat(64),
      };
      const built = buildCapabilityScorecard({
        runId: "binding-freeze-test",
        binding: cardBinding,
        holdoutManifestSha256: "b".repeat(64),
        integrityVerified: true,
        sideEffectViolations: [],
        baselineArm: BASELINE_ARM,
        candidateArm: candArm,
        cases: makeCaseBatch({
          count: 30,
          trials: 3,
          dimension: "C1_task_resolution",
          baseEfficiency: { usdCost: 0.1 },
          candEfficiency: { usdCost: 0.05 },
        }),
        bootstrapResamples: 500,
      });
      cardBinding.improvementId = "imp-mutated-after";
      expect(built.binding).toEqual({
        improvementId: "imp-card-1",
        changePayloadHash: "e".repeat(64),
      });
      expect(Object.isFrozen(built.binding)).toBe(true);
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
