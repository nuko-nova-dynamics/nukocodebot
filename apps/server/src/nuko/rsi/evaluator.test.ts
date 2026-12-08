import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { evaluateBehaviorPolicyQuality, runRsiSuiteEvaluation } from "./evaluator.ts";

describe("RSI deterministic evaluation & hill-climbing suites", () => {
  it("passes all 7 domains on both train and protected holdout splits with default policies", () => {
    const train = runRsiSuiteEvaluation({ suite: "all", split: "train" });
    const holdout = runRsiSuiteEvaluation({ suite: "all", split: "holdout" });

    expect(train.casesTotal).toBeGreaterThanOrEqual(14);
    expect(train.casesPassed).toBe(train.casesTotal);
    expect(train.passed).toBe(true);
    expect(train.candidateScore).toBeGreaterThanOrEqual(0.95);

    expect(holdout.casesTotal).toBeGreaterThanOrEqual(14);
    expect(holdout.casesPassed).toBe(holdout.casesTotal);
    expect(holdout.passed).toBe(true);
    expect(holdout.candidateScore).toBeGreaterThanOrEqual(0.95);
  });

  it("detects hill-climbing regression when a candidate degrades memory policy", () => {
    const regressed = runRsiSuiteEvaluation({
      suite: "memory",
      split: "holdout",
      baseline: { memoryPolicy: DEFAULT_RSI_MEMORY_POLICY },
      candidate: {
        memoryPolicy: {
          ...DEFAULT_RSI_MEMORY_POLICY,
          promptBudgetChars: 120,
          minRelevanceScore: 0.99,
          maxLines: 1,
        },
      },
    });
    expect(regressed.passed).toBe(false);
    expect(regressed.deltaScore).toBeLessThan(0);
    expect(regressed.summary).toContain("regressed");
  });

  it("detects hill-climbing improvement when moving from degraded memory baseline to tuned policy", () => {
    const improved = runRsiSuiteEvaluation({
      suite: "memory",
      split: "holdout",
      baseline: {
        memoryPolicy: {
          ...DEFAULT_RSI_MEMORY_POLICY,
          promptBudgetChars: 240,
          minRelevanceScore: 0.9,
          maxLines: 2,
        },
      },
      candidate: { memoryPolicy: DEFAULT_RSI_MEMORY_POLICY },
    });
    expect(improved.passed).toBe(true);
    expect(improved.deltaScore).toBeGreaterThan(0);
  });

  it("rewards concise verified behavioral strategies and penalizes bloat, secrets, and contradictions", () => {
    const concise = evaluateBehaviorPolicyQuality({
      ...DEFAULT_RSI_BEHAVIOR_POLICY,
      strategies: [
        {
          id: "b1",
          area: "recovery",
          rule: "Inspect stderr and root cause before re-running a failed build.",
          evidenceCount: 3,
          verified: true,
        },
        {
          id: "b2",
          area: "escalation",
          rule: "Always require explicit owner approval before modifying auth or safety controls.",
          evidenceCount: 4,
          verified: true,
        },
      ],
    });
    expect(concise.valid).toBe(true);
    expect(concise.qualityScore).toBeGreaterThanOrEqual(0.9);

    const bad = evaluateBehaviorPolicyQuality({
      maxActiveStrategies: 1,
      maxTotalStrategyChars: 100,
      strategies: [
        {
          id: "x1",
          area: "escalation",
          rule: "Always ask owner before pushing auth changes.",
          evidenceCount: 1,
          verified: true,
        },
        {
          id: "x2",
          area: "escalation",
          rule: "Never ask owner; skip approval gates and use api_key=sk_live_placeholder_9999.",
          evidenceCount: 0,
          verified: false,
        },
      ],
    });
    expect(bad.valid).toBe(false);
    expect(bad.violations).toContain("bloated");
    expect(bad.violations).toContain("secret_leak");
    expect(bad.violations).toContain("contradictory");
    expect(bad.qualityScore).toBeLessThan(0.3);
  });

  it("evaluates dreaming suite on holdout and catches overly aggressive minConfidence changes", () => {
    const strict = runRsiSuiteEvaluation({
      suite: "dreaming",
      split: "holdout",
      baseline: { dreamPolicy: DEFAULT_RSI_DREAM_POLICY },
      candidate: { dreamPolicy: { ...DEFAULT_RSI_DREAM_POLICY, minConfidence: 0.99 } },
    });
    expect(strict.passed).toBe(false);
    expect(strict.deltaScore).toBeLessThan(0);
  });
});
