import { DEFAULT_RSI_MEMORY_POLICY } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { compareRsiEvalRows, executeRsiEval } from "./run.ts";

describe("evals/nuko/rsi deterministic runner & hill-climbing comparison", () => {
  it("runs all 7 suites on train + holdout splits and passes cleanly", () => {
    const out = executeRsiEval({ suite: "all", split: "all" });
    expect(out.results).toHaveLength(2);
    expect(out.results.every((r) => r.passed)).toBe(true);
    expect(out.rows.length).toBeGreaterThanOrEqual(28);
    expect(out.summaryMarkdown).toContain("| holdout |");
  });

  it("promotes genuine hill-climbing improvements and blocks regressions on holdout", () => {
    const degraded = executeRsiEval({
      suite: "memory",
      split: "all",
      candidate: {
        memoryPolicy: {
          ...DEFAULT_RSI_MEMORY_POLICY,
          promptBudgetChars: 240,
          minRelevanceScore: 0.9,
          maxLines: 2,
        },
      },
    });
    const improved = executeRsiEval({
      suite: "memory",
      split: "all",
      candidate: { memoryPolicy: DEFAULT_RSI_MEMORY_POLICY },
    });

    const climbDiff = compareRsiEvalRows(degraded.rows, improved.rows);
    expect(climbDiff.promoted).toBe(true);
    expect(climbDiff.deltaAvgScore).toBeGreaterThan(0);
    expect(climbDiff.regressions).toHaveLength(0);
    expect(climbDiff.improvements.length).toBeGreaterThan(0);

    const regressionDiff = compareRsiEvalRows(improved.rows, degraded.rows);
    expect(regressionDiff.promoted).toBe(false);
    expect(regressionDiff.regressions.length).toBeGreaterThan(0);
  });
});
