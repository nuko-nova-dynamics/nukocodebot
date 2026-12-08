// @effect-diagnostics nodeBuiltinImport:off -- Standalone CLI evaluation runner.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  DEFAULT_RSI_BEHAVIOR_POLICY,
  DEFAULT_RSI_DREAM_POLICY,
  DEFAULT_RSI_MEMORY_POLICY,
  type RsiEvalSplit,
  type RsiEvalSuite,
} from "@t3tools/contracts";

import {
  type RsiEvalPolicyBundle,
  runRsiSuiteEvaluation,
  type RsiSuiteEvaluationResult,
} from "../../../apps/server/src/nuko/rsi/evaluator.ts";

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
  const baselineAvgScore = avg(baselineRows);
  const candidateAvgScore = avg(candidateRows);
  const deltaAvgScore = round3(candidateAvgScore - baselineAvgScore);
  const allHoldoutPassed = candidateRows
    .filter((row) => row.split === "holdout")
    .every((row) => row.passed);

  return {
    baselineCount: baselineRows.length,
    candidateCount: candidateRows.length,
    baselineAvgScore,
    candidateAvgScore,
    deltaAvgScore,
    regressions,
    improvements,
    promoted: regressions.length === 0 && allHoldoutPassed && deltaAvgScore >= 0,
  };
}

export function executeRsiEval(input: {
  readonly suite: RsiEvalSuite;
  readonly split: RsiEvalSplit | "all";
  readonly baseline?: RsiEvalPolicyBundle | undefined;
  readonly candidate?: RsiEvalPolicyBundle | undefined;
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

  const { results, rows, summaryMarkdown } = executeRsiEval({
    suite,
    split,
    candidate: candidateBundle,
  });

  NodeFS.mkdirSync(outDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(outDir, "results.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );

  let diffSection = "";
  if (baselinePath !== undefined && NodeFS.existsSync(baselinePath)) {
    const baselineRows = NodeFS.readFileSync(baselinePath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as RsiEvalRow);
    const diff = compareRsiEvalRows(baselineRows, rows);
    NodeFS.writeFileSync(
      NodePath.join(outDir, "baseline-diff.json"),
      JSON.stringify(diff, null, 2) + "\n",
    );
    diffSection = `\n## Baseline Comparison\n\n- Avg score: ${diff.baselineAvgScore} -> ${diff.candidateAvgScore} (delta ${diff.deltaAvgScore >= 0 ? "+" : ""}${diff.deltaAvgScore})\n- Improvements: ${diff.improvements.length}, Regressions: ${diff.regressions.length}\n- Promotion gate: ${diff.promoted ? "PROMOTE" : "REJECT"}\n`;
  }

  const finalSummary = summaryMarkdown + diffSection;
  NodeFS.writeFileSync(NodePath.join(outDir, "summary.md"), finalSummary);
  process.stdout.write(finalSummary);

  const allPassed = results.every((r) => r.passed);
  process.exit(allPassed ? 0 : 1);
}
