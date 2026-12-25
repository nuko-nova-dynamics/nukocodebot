// oxlint-disable effecttsgo/node-builtin-import -- Standalone CLI evaluation runner.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
  type RsiEvalSplit,
  type RsiEvalSuite,
} from "@t3tools/contracts/nuko/rsi";

import {
  type RsiEvalPolicyBundle,
  runRsiSuiteEvaluation,
  type RsiSuiteEvaluationResult,
} from "../../../apps/server/src/nuko/rsi/evaluator.ts";
import { hasProvenMetricCostCut } from "../../../apps/server/src/nuko/rsi/guardrails.ts";

export interface RsiEvalRow {
  readonly id: string;
  readonly domain: string;
  readonly split: RsiEvalSplit;
  readonly passed: boolean;
  readonly score: number;
  readonly detail: string;
}

export interface RsiBaselineDiff {
  readonly baselineCount: number;
  readonly candidateCount: number;
  readonly baselineAvgScore: number;
  readonly candidateAvgScore: number;
  readonly deltaAvgScore: number;
  readonly regressions: ReadonlyArray<{
    readonly id: string;
    readonly beforeScore: number;
    readonly afterScore: number;
  }>;
  readonly improvements: ReadonlyArray<{
    readonly id: string;
    readonly beforeScore: number;
    readonly afterScore: number;
  }>;
  readonly promoted: boolean;
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

export function compareRsiEvalRows(
  baselineRows: ReadonlyArray<RsiEvalRow>,
  candidateRows: ReadonlyArray<RsiEvalRow>,
  options?: { readonly costCut?: boolean | undefined },
): RsiBaselineDiff {
  const baseById = new Map(baselineRows.map((row) => [row.id, row]));
  const regressions: Array<{
    readonly id: string;
    readonly beforeScore: number;
    readonly afterScore: number;
  }> = [];
  const improvements: Array<{
    readonly id: string;
    readonly beforeScore: number;
    readonly afterScore: number;
  }> = [];

  for (const cand of candidateRows) {
    const base = baseById.get(cand.id);
    if (base === undefined) continue;
    if ((base.passed && !cand.passed) || cand.score < base.score - 0.001) {
      regressions.push({ id: cand.id, beforeScore: base.score, afterScore: cand.score });
    } else if (cand.score > base.score + 0.001 || (!base.passed && cand.passed)) {
      improvements.push({ id: cand.id, beforeScore: base.score, afterScore: cand.score });
    }
  }

  const avg = (rows: ReadonlyArray<RsiEvalRow>) =>
    rows.length === 0 ? 0 : round3(rows.reduce((sum, r) => sum + r.score, 0) / rows.length);
  const matchedPairs = candidateRows
    .map((cand) => {
      const base = baseById.get(cand.id);
      return base === undefined ? null : ([base, cand] as const);
    })
    .filter((pair): pair is readonly [RsiEvalRow, RsiEvalRow] => pair !== null);
  const baselineAvgScore = avg(matchedPairs.map(([base]) => base));
  const candidateAvgScore = avg(matchedPairs.map(([, cand]) => cand));
  const deltaAvgScore = round3(candidateAvgScore - baselineAvgScore);
  const allHoldoutPassed = candidateRows
    .filter((row) => row.split === "holdout")
    .every((row) => row.passed);

  return {
    baselineCount: matchedPairs.length,
    candidateCount: matchedPairs.length,
    baselineAvgScore,
    candidateAvgScore,
    deltaAvgScore,
    regressions,
    improvements,
    promoted:
      matchedPairs.length > 0 &&
      regressions.length === 0 &&
      allHoldoutPassed &&
      (deltaAvgScore > 0 || (deltaAvgScore === 0 && options?.costCut === true)),
  };
}

export function executeRsiEval(input: {
  readonly suite: RsiEvalSuite;
  readonly split: RsiEvalSplit | "all";
  readonly baseline?: RsiEvalPolicyBundle | undefined;
  readonly candidate?: RsiEvalPolicyBundle | undefined;
  readonly requireGain?: boolean | undefined;
}): {
  readonly results: ReadonlyArray<RsiSuiteEvaluationResult>;
  readonly rows: ReadonlyArray<RsiEvalRow>;
  readonly summaryMarkdown: string;
} {
  const splits: ReadonlyArray<RsiEvalSplit> =
    input.split === "all" ? ["train", "holdout"] : [input.split];
  const results = splits.map((split) =>
    runRsiSuiteEvaluation({
      suite: input.suite,
      split,
      baseline: input.baseline,
      candidate: input.candidate,
      requireGain: input.requireGain ?? input.candidate !== undefined,
    }),
  );
  const rows: RsiEvalRow[] = results.flatMap((res) =>
    res.caseResults.map((c) => ({
      id: c.id,
      domain: c.domain,
      split: c.split,
      passed: c.passed,
      score: c.score,
      detail: c.detail,
    })),
  );
  const lines = [
    `# Nuko RSI Eval Summary (${input.suite} / ${input.split})`,
    "",
    "| Split | Passed | Score | Baseline | Delta | Status |",
    "| --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (r) =>
        `| ${r.split} | ${r.casesPassed}/${r.casesTotal} | ${r.candidateScore} | ${r.baselineScore} | ${r.deltaScore >= 0 ? "+" : ""}${r.deltaScore} | ${r.passed ? "PASS" : "FAIL"} |`,
    ),
    "",
  ];
  return { results, rows, summaryMarkdown: lines.join("\n") };
}

const parseArg = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
};

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  const outDir = parseArg(process.argv, "--out");
  if (outDir === undefined) {
    process.stderr.write(
      "Usage: node evals/nuko/rsi/run.ts --out <dir> [--suite all] [--split all] [--baseline <results.jsonl>] [--candidate-policy <policy.json>]\n",
    );
    process.exit(1);
  }
  const suite = (parseArg(process.argv, "--suite") ?? "all") as RsiEvalSuite;
  const split = (parseArg(process.argv, "--split") ?? "all") as RsiEvalSplit | "all";
  const baselinePath = parseArg(process.argv, "--baseline");
  const candidatePolicyPath = parseArg(process.argv, "--candidate-policy");

  let candidateBundle: RsiEvalPolicyBundle | undefined;
  if (candidatePolicyPath !== undefined) {
    const raw = JSON.parse(NodeFS.readFileSync(candidatePolicyPath, "utf8")) as RsiEvalPolicyBundle;
    candidateBundle = {
      memoryPolicy: raw.memoryPolicy
        ? { ...DEFAULT_RSI_MEMORY_POLICY, ...raw.memoryPolicy }
        : DEFAULT_RSI_MEMORY_POLICY,
      dreamPolicy: raw.dreamPolicy
        ? { ...DEFAULT_RSI_DREAM_POLICY, ...raw.dreamPolicy }
        : DEFAULT_RSI_DREAM_POLICY,
      behaviorPolicy: raw.behaviorPolicy
        ? { ...DEFAULT_RSI_BEHAVIOR_POLICY, ...raw.behaviorPolicy }
        : DEFAULT_RSI_BEHAVIOR_POLICY,
    };
  }

  const hasBaselineFile = baselinePath !== undefined && NodeFS.existsSync(baselinePath);
  const { results, rows, summaryMarkdown } = executeRsiEval({
    suite,
    split,
    candidate: candidateBundle,
    requireGain: hasBaselineFile ? false : candidateBundle !== undefined,
  });

  NodeFS.mkdirSync(outDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(outDir, "results.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const currentMetricsBySplit: Record<
    string,
    Readonly<Record<string, number>>
  > = Object.fromEntries(results.map((r) => [r.split, r.metrics]));
  NodeFS.writeFileSync(
    NodePath.join(outDir, "metrics.json"),
    JSON.stringify(currentMetricsBySplit, null, 2) + "\n",
  );

  let diffSection = "";
  let baselineDiff: RsiBaselineDiff | null = null;
  if (baselinePath !== undefined && NodeFS.existsSync(baselinePath)) {
    const baselineRows = NodeFS.readFileSync(baselinePath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as RsiEvalRow);
    const baselineMetricsPath = NodePath.join(NodePath.dirname(baselinePath), "metrics.json");
    let savedBaselineCostCut = false;
    if (NodeFS.existsSync(baselineMetricsPath)) {
      const savedMetrics = JSON.parse(NodeFS.readFileSync(baselineMetricsPath, "utf8")) as Record<
        string,
        Readonly<Record<string, number>>
      >;
      const holdoutResult = results.find((r) => r.split === "holdout") ?? results[0];
      const baseSplitMetrics =
        holdoutResult === undefined ? undefined : savedMetrics[holdoutResult.split];
      if (holdoutResult !== undefined && baseSplitMetrics !== undefined) {
        savedBaselineCostCut = hasProvenMetricCostCut(baseSplitMetrics, holdoutResult.metrics);
      }
    }
    const inlineCostCut = results.some(
      (r) => r.passed && r.deltaScore === 0 && hasProvenMetricCostCut(r.baselineMetrics, r.metrics),
    );
    baselineDiff = compareRsiEvalRows(baselineRows, rows, {
      costCut: savedBaselineCostCut || inlineCostCut,
    });
    NodeFS.writeFileSync(
      NodePath.join(outDir, "baseline-diff.json"),
      JSON.stringify(baselineDiff, null, 2) + "\n",
    );
    diffSection = `\n## Baseline Comparison\n\n- Avg score: ${baselineDiff.baselineAvgScore} -> ${baselineDiff.candidateAvgScore} (delta ${baselineDiff.deltaAvgScore >= 0 ? "+" : ""}${baselineDiff.deltaAvgScore})\n- Improvements: ${baselineDiff.improvements.length}, Regressions: ${baselineDiff.regressions.length}\n- Promotion gate: ${baselineDiff.promoted ? "PROMOTE" : "REJECT"}\n`;
  }

  const finalSummary = summaryMarkdown + diffSection;
  NodeFS.writeFileSync(NodePath.join(outDir, "summary.md"), finalSummary);
  process.stdout.write(finalSummary);

  const allPassed =
    results.every((r) => r.passed) && (baselineDiff === null || baselineDiff.promoted);
  process.exit(allPassed ? 0 : 1);
}
