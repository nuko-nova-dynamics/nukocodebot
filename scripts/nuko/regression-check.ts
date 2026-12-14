// oxlint-disable effecttsgo/node-builtin-import -- Standalone maintenance tooling.
// The catch-up's regression suite step. A regression test guards a bug Nuko already fixed, so a
// red one means the merge broke that fix again. The upstream-failure allowance never excuses one,
// and a merge may not delete one or the suite's runner. Runs from this host's copy everywhere
// (here, on the Mac and on instabox boxes), so a candidate cannot change how its suite is judged.
import * as NodeFS from "node:fs";

import { commandError, run } from "./maintenance.ts";

export const regressionRunner = "scripts/nuko/regression-suite.ts";
const REGRESSION_TEST = /\.regression\.test\.[cm]?[jt]sx?$/;

export const isRegressionTest = (file: string) => REGRESSION_TEST.test(file);

function gitOut(cwd: string, args: readonly string[]) {
  const result = run(cwd, "git", args);
  if (result.status !== 0) throw commandError(cwd, "git", args, result);
  return result.stdout;
}

/** The regression test files tracked at `commit`. */
export function regressionTests(cwd: string, commit: string) {
  return gitOut(cwd, ["ls-tree", "-r", "-z", "--name-only", commit])
    .split("\0")
    .filter((file) => file !== "" && isRegressionTest(file))
    .sort();
}

const hasFile = (cwd: string, commit: string, file: string) =>
  run(cwd, "git", ["cat-file", "-e", `${commit}:${file}`]).status === 0;

/** Why a runner's `--report` file does not show a passing suite over `expected`, if it does not. */
export function reportProblem(report: unknown, expected: readonly string[]): string | undefined {
  if (report === null || typeof report !== "object") return "its report is not a JSON object";
  const { passed, failed, ranFiles: files } = report as Record<string, unknown>;
  if (typeof failed !== "number" || typeof passed !== "number")
    return "its report has no passed and failed counts";
  if (failed !== 0) return `${failed} regression tests failed`;
  if (!Array.isArray(files) || !files.every((file) => typeof file === "string"))
    return "its report does not list the files it ran";
  const ran = new Set(files.map((file) => file.replaceAll("\\", "/")));
  const skipped = expected.filter((file) => !ran.has(file));
  if (skipped.length > 0) return `it did not run ${skipped.join(", ")}`;
  return undefined;
}

export type RegressionResult = { readonly ran: false; readonly reason: string } | { ran: true };

/**
 * Runs the candidate's regression suite at HEAD of `cwd` with `node`, and throws when it fails, a
 * test or the runner that `nukoMain` has is gone, or the report does not cover every tracked
 * regression test. Only a tree whose Nuko main never had a suite skips it.
 */
export function runRegressionSuite(options: {
  cwd: string;
  /** The Nuko main the tree merges: every regression test it tracks must still be there. */
  nukoMain: string;
  /** Where the runner writes its report. */
  report: string;
  node: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): RegressionResult {
  const { cwd, nukoMain, report, node, env = process.env, timeoutMs = 2 * 3_600_000 } = options;
  const tests = regressionTests(cwd, "HEAD");
  const kept = new Set(tests);
  const removed = regressionTests(cwd, nukoMain).filter((file) => !kept.has(file));
  if (removed.length > 0)
    throw new Error(
      `The merge removed regression tests that Nuko main ${nukoMain.slice(0, 12)} has: ${removed.join(", ")}. Restore them and fix the merge until they pass.`,
    );
  if (!hasFile(cwd, "HEAD", regressionRunner)) {
    if (hasFile(cwd, nukoMain, regressionRunner))
      throw new Error(`The merge removed the regression suite runner ${regressionRunner}.`);
    if (tests.length > 0)
      throw new Error(
        `The tree has ${tests.length} regression tests but no runner at ${regressionRunner}.`,
      );
    return { ran: false, reason: "Nuko main has no regression suite yet" };
  }
  NodeFS.rmSync(report, { force: true });
  const args = [regressionRunner, "--report", report];
  const result = run(cwd, node, args, env, timeoutMs);
  if (result.status !== 0) {
    const failed = commandError(cwd, "node", args, result);
    // The agent that fixes the merge reads this line; a regression test is never the thing to change.
    throw new Error(
      `A regression test failed, so the merge broke a bug Nuko already fixed: fix the merged code until it passes, without skipping, deleting or weakening the test. ${failed.message.replace(/\u001b\[[0-9;]*m/g, "")}`,
      { cause: failed.cause },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(NodeFS.readFileSync(report, "utf8"));
  } catch {
    parsed = undefined;
  }
  const problem =
    parsed === undefined ? "it wrote no readable report" : reportProblem(parsed, tests);
  if (problem)
    throw new Error(`The regression suite exited 0, but ${problem}.`, {
      cause: commandError(cwd, "node", args, result).cause,
    });
  return { ran: true };
}
