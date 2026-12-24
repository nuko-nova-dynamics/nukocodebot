// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone maintenance tooling that runs with Node built-ins only.
// Runs every tracked regression test file (`*.regression.test.ts`) and prints passed, failed and
// known-failure counts.
//
//   vp run nuko:regression [-- --report <file.json>] [--post-status <sha>]
//
// --post-status posts the commit status `nuko/regression-suite` on <sha> with `gh api`.
// No regression files is a failure. Exits non-zero on any failure.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isKnownFailureTitle, REGRESSION_FILE } from "./regression-tests.ts";

export const STATUS_CONTEXT = "nuko/regression-suite";

/** The parts of Vitest's JSON report this runner reads. */
export interface VitestReport {
  readonly testResults: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly message?: string;
    readonly assertionResults: ReadonlyArray<{
      readonly title: string;
      readonly fullName: string;
      readonly status: string;
    }>;
  }>;
}

export interface SuiteSummary {
  readonly ok: boolean;
  readonly files: number;
  /** The files Vitest reported, relative to the repo root; the catch-up checks it covers them all. */
  readonly ranFiles: ReadonlyArray<string>;
  readonly passed: number;
  readonly failed: number;
  readonly knownFailures: number;
  /** Skipped, todo or pending tests, which regression files must not have. */
  readonly skipped: number;
  readonly knownFailureNames: ReadonlyArray<string>;
  readonly failedNames: ReadonlyArray<string>;
  /** Files that failed to load or run outside any test (import errors, hook failures). */
  readonly fileErrors: ReadonlyArray<string>;
  readonly reason?: string;
}

export function listRegressionFiles(root: string): Array<string> {
  const listing = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return listing
    .split("\0")
    .filter((file) => REGRESSION_FILE.test(file) && NodeFS.existsSync(NodePath.join(root, file)))
    .sort();
}

export function emptySummary(reason: string): SuiteSummary {
  return {
    ok: false,
    files: 0,
    ranFiles: [],
    passed: 0,
    failed: 0,
    knownFailures: 0,
    skipped: 0,
    knownFailureNames: [],
    failedNames: [],
    fileErrors: [],
    reason,
  };
}

/**
 * Counts a Vitest JSON report. A test whose title contains "known failure" is registered with
 * `it.fails`, so it passes while the bug is still there and fails once someone fixes it: a
 * passing one is a known failure, a failing one a failure to look at (flip it to a plain test).
 */
export function summarize(
  report: VitestReport,
  input: { readonly root: string; readonly files: number; readonly exitCode: number | null },
): SuiteSummary {
  let passed = 0;
  let skipped = 0;
  const knownFailureNames: Array<string> = [];
  const failedNames: Array<string> = [];
  const fileErrors: Array<string> = [];
  for (const suite of report.testResults) {
    const file = NodePath.relative(input.root, suite.name);
    if (suite.status === "failed" && suite.assertionResults.every((t) => t.status !== "failed")) {
      fileErrors.push(`${file}: ${(suite.message ?? "failed outside a test").split("\n")[0]}`);
    }
    for (const test of suite.assertionResults) {
      const name = `${file} > ${test.fullName}`;
      if (test.status === "failed") failedNames.push(name);
      else if (test.status !== "passed") skipped += 1;
      else if (isKnownFailureTitle(test.title)) knownFailureNames.push(name);
      else passed += 1;
    }
  }
  const ran = report.testResults.length;
  const reason =
    ran < input.files
      ? `Vitest reported ${ran} of ${input.files} regression files`
      : input.exitCode !== 0 && failedNames.length === 0 && fileErrors.length === 0
        ? `Vitest exited with ${input.exitCode}`
        : undefined;
  return {
    ok:
      failedNames.length === 0 && fileErrors.length === 0 && skipped === 0 && reason === undefined,
    files: input.files,
    ranFiles: report.testResults
      .map((suite) => NodePath.relative(input.root, suite.name).replaceAll("\\", "/"))
      .sort(),
    passed,
    failed: failedNames.length,
    knownFailures: knownFailureNames.length,
    skipped,
    knownFailureNames,
    failedNames,
    fileErrors,
    ...(reason ? { reason } : {}),
  };
}

export function describeCounts(summary: SuiteSummary): string {
  const parts = [
    `${summary.passed} passed`,
    `${summary.failed} failed`,
    `${summary.knownFailures} known failure${summary.knownFailures === 1 ? "" : "s"}`,
  ];
  if (summary.skipped > 0) parts.push(`${summary.skipped} skipped`);
  if (summary.fileErrors.length > 0) parts.push(`${summary.fileErrors.length} file errors`);
  return `${parts.join(", ")} in ${summary.files} file${summary.files === 1 ? "" : "s"}`;
}

export function formatSummary(summary: SuiteSummary): string {
  const lines = [
    `nuko/regression-suite: ${summary.ok ? "PASS" : "FAIL"}  ${describeCounts(summary)}`,
  ];
  if (summary.reason) lines.push(`  ${summary.reason}`);
  if (summary.knownFailureNames.length > 0) {
    lines.push("Known failures (regressed on main, tracked with it.fails):");
    for (const name of summary.knownFailureNames) lines.push(`  - ${name}`);
  }
  if (summary.failedNames.length > 0) {
    lines.push("Failed:");
    for (const name of summary.failedNames) lines.push(`  - ${name}`);
  }
  for (const error of summary.fileErrors) lines.push(`  file error: ${error}`);
  if (summary.skipped > 0)
    lines.push("  Skipped or todo tests are not allowed in regression files.");
  return lines.join("\n");
}

/** The `gh api` arguments that post the commit status. GitHub caps a description at 140 characters. */
export function statusArgs(sha: string, summary: SuiteSummary, repository: string): Array<string> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha))
    throw new Error(`--post-status needs a commit SHA, got ${sha}.`);
  if (!REPOSITORY.test(repository))
    throw new Error(`--post-status needs an owner/name repository, got ${repository}.`);
  const description = (summary.reason ?? describeCounts(summary)).slice(0, 140);
  // The same repository the waiver was checked against, on github.com, never gh's own guess.
  return [
    "api",
    "--hostname",
    "github.com",
    "--method",
    "POST",
    `repos/${repository}/statuses/${sha}`,
    "-f",
    `state=${summary.ok ? "success" : "failure"}`,
    "-f",
    `context=${STATUS_CONTEXT}`,
    "-f",
    `description=${description}`,
  ];
}

/** Why this checkout is not exactly `sha`, or undefined when it is. */
export function postStatusMismatch(root: string, sha: string): string | undefined {
  if (!/^[0-9a-f]{40}$/i.test(sha))
    return `--post-status needs the full 40-character SHA, got ${sha}.`;
  const git = (args: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const head = git(["rev-parse", "HEAD"]);
  if (head.status !== 0) return "git could not read HEAD.";
  if (head.stdout.trim().toLowerCase() !== sha.toLowerCase())
    return `the suite ran on ${head.stdout.trim()}, not ${sha}. Check out ${sha} and run it again.`;
  const status = git(["status", "--porcelain", "--untracked-files=all"]);
  if (status.status !== 0) return "git could not read the working tree.";
  if (status.stdout.trim() !== "")
    return "the working tree has uncommitted or untracked changes, so the run did not test that commit alone.";
  return undefined;
}

interface PrView {
  readonly url: string;
  readonly headRefOid: string;
  readonly body: string;
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
/** A PR number or a github.com PR URL; anything else (a flag such as `--jq=...`) is refused. */
export const PR_SELECTOR = /^(?:\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)$/;

/** `gh pr view --json url,headRefOid,body` output, or undefined unless all three are strings. */
export function parsePrView(stdout: string): PrView | undefined {
  try {
    const value = JSON.parse(stdout) as Record<string, unknown>;
    return typeof value?.url === "string" &&
      typeof value.headRefOid === "string" &&
      typeof value.body === "string"
      ? { url: value.url, headRefOid: value.headRefOid, body: value.body }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The PR body whose waivers may count for a status on `sha`: only a PR in the checkout's own
 * repository whose head is `sha`. Without `--pr`, any other PR just contributes no waivers;
 * a `--pr` that is not that PR stops the status.
 */
export function waiverBody(input: {
  readonly view: PrView | undefined;
  readonly repository: string | undefined;
  readonly sha: string;
  readonly explicit: boolean;
}): { readonly body: string } | { readonly refuse: string } {
  const { view, repository, sha } = input;
  const prRepository = view
    ? /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/i.exec(view.url)?.[1]
    : undefined;
  const here =
    prRepository !== undefined &&
    repository !== undefined &&
    prRepository.toLowerCase() === repository.toLowerCase();
  const atSha = view !== undefined && view.headRefOid.toLowerCase() === sha.toLowerCase();
  if (view && here && atSha) return { body: view.body };
  if (!input.explicit) return { body: "" };
  if (view === undefined) return { refuse: "the PR could not be read" };
  if (!here)
    return { refuse: `${view.url} is not a PR in ${repository ?? "this checkout's repository"}` };
  return { refuse: `${view.url} is at ${view.headRefOid}, not ${sha}` };
}

const parseRepoUrl = (stdout: string): string | undefined => {
  try {
    const url = (JSON.parse(stdout) as Record<string, unknown>)?.url;
    return typeof url === "string" ? url : undefined;
  } catch {
    return undefined;
  }
};

export function parseArgs(argv: ReadonlyArray<string>): {
  readonly report: string | undefined;
  readonly postStatus: string | undefined;
  readonly guardBase: string;
  readonly pr: string | undefined;
} {
  let report: string | undefined;
  let postStatus: string | undefined;
  let guardBase = "origin/main";
  let pr: string | undefined;
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = () => {
      const next = args[++index];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    if (arg === "--report") report = value();
    else if (arg === "--post-status") postStatus = value();
    else if (arg === "--guard-base") guardBase = value();
    else if (arg === "--pr") {
      pr = value();
      if (!PR_SELECTOR.test(pr))
        throw new Error(`--pr takes a PR number or a github.com PR URL, got ${pr}.`);
    } else
      throw new Error(
        `Unknown argument ${arg}. Usage: --report <file.json> --post-status <sha> [--guard-base <ref>] [--pr <number or URL>]`,
      );
  }
  return { report, postStatus, guardBase, pr };
}

async function runFile(root: string, file: string, reportPath: string): Promise<number | null> {
  const started = performance.now();
  // From the repo root, the root vite.config.ts hands each file to its package's project.
  const child = NodeChildProcess.spawn(
    "vp",
    [
      "test",
      "run",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportPath}`,
      file,
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  const output: Array<Buffer> = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("error", (error) => {
      output.push(Buffer.from(`vp failed to start: ${error.message}\n`));
      resolve(null);
    });
    child.once("close", resolve);
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`${Buffer.concat(output).toString()}\n${file}: exit ${exitCode}, ${seconds}s`);
  return exitCode;
}

async function runVitest(root: string, files: ReadonlyArray<string>): Promise<SuiteSummary> {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-regression-"));
  const queue = [...files.entries()];
  const testResults: Array<VitestReport["testResults"][number]> = [];
  let failedExit: number | null = 0;
  const work = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const reportPath = NodePath.join(dir, `${next[0]}.json`);
      const exitCode = await runFile(root, next[1], reportPath);
      if (exitCode !== 0) failedExit = exitCode;
      if (!NodeFS.existsSync(reportPath)) continue;
      const report = JSON.parse(NodeFS.readFileSync(reportPath, "utf8")) as VitestReport;
      testResults.push(...report.testResults);
    }
  };
  try {
    await Promise.all(Array.from({ length: NodeOS.availableParallelism() }, work));
    return summarize({ testResults }, { root, files: files.length, exitCode: failedExit });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(argv: ReadonlyArray<string>, root: string): Promise<boolean> {
  const args = parseArgs(argv);
  // Checked before and after the run, so a status always vouches for the tree that was tested.
  const before = args.postStatus ? postStatusMismatch(root, args.postStatus) : undefined;
  if (before) {
    console.error(`Not posting ${STATUS_CONTEXT}: ${before}`);
    return false;
  }
  const files = listRegressionFiles(root);
  console.log(`nuko/regression-suite: ${files.length} regression test files`);
  const tested =
    files.length === 0
      ? emptySummary("No tracked *.regression.test.ts files; an empty suite counts as a failure.")
      : await runVitest(root, files);
  // With CI off the merge gate reads only this status, so it also carries the deletion guard:
  // a passing suite with a regression test deleted, skipped or renamed away is still a failure.
  let summary = tested;
  const { GH_REPO: _repo, GH_HOST: _host, ...ghEnv } = process.env;
  let repository: string | undefined;
  if (args.postStatus) {
    // The checkout's repository, resolved once with GH_REPO and GH_HOST ignored; the waiver is
    // checked against it and the status is posted to it by name, so the two cannot differ.
    const repo = NodeChildProcess.spawnSync("gh", ["repo", "view", "--json", "url"], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env: ghEnv,
    });
    const repoUrl = repo.status === 0 ? parseRepoUrl(repo.stdout) : undefined;
    repository = repoUrl
      ? /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/.exec(repoUrl)?.[1]
      : undefined;
    if (repository === undefined) {
      console.error(
        `Not posting ${STATUS_CONTEXT}: this checkout's repository is not one on github.com (${repoUrl ?? "unreadable"}).`,
      );
      return false;
    }
    // Head, body and URL come from one read, so the body is the one at the head that was checked.
    const read = NodeChildProcess.spawnSync(
      "gh",
      ["pr", "view", ...(args.pr === undefined ? [] : [args.pr]), "--json", "url,headRefOid,body"],
      { cwd: root, encoding: "utf8", timeout: 20_000, env: ghEnv },
    );
    const source = waiverBody({
      view: read.status === 0 ? parsePrView(read.stdout) : undefined,
      repository,
      sha: args.postStatus,
      explicit: args.pr !== undefined,
    });
    if ("refuse" in source) {
      console.error(`Not posting ${STATUS_CONTEXT}: ${source.refuse}.`);
      return false;
    }
    const bodyDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-regression-body-"));
    const bodyFile = NodePath.join(bodyDir, "body.md");
    NodeFS.writeFileSync(bodyFile, source.body);
    // Only that body counts, never a NUKO_PR_BODY left in the shell or a second lookup.
    const { NUKO_PR_BODY: _stale, ...env } = process.env;
    const guard = NodeChildProcess.spawnSync(
      process.execPath,
      ["scripts/nuko/regression-guard.ts", "--base", args.guardBase, "--pr-body-file", bodyFile],
      { cwd: root, encoding: "utf8", env },
    );
    NodeFS.rmSync(bodyDir, { recursive: true, force: true });
    console.log(`${guard.stdout}${guard.stderr}`.trimEnd());
    if (guard.status !== 0)
      summary = {
        ...tested,
        ok: false,
        reason: `the regression guard against ${args.guardBase} failed`,
      };
  }
  console.log(formatSummary(summary));
  if (args.report) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(args.report)), { recursive: true });
    NodeFS.writeFileSync(args.report, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`Report written to ${args.report}`);
  }
  if (args.postStatus && repository !== undefined) {
    const mismatch = postStatusMismatch(root, args.postStatus);
    if (mismatch) {
      console.error(`Not posting ${STATUS_CONTEXT}: ${mismatch}`);
      return false;
    }
    const posted = NodeChildProcess.spawnSync(
      "gh",
      statusArgs(args.postStatus, summary, repository),
      { cwd: root, encoding: "utf8", env: ghEnv },
    );
    if (posted.status !== 0) {
      console.error(`Posting ${STATUS_CONTEXT} failed: ${posted.stderr.trim()}`);
      return false;
    }
    console.log(
      `Posted ${STATUS_CONTEXT}=${summary.ok ? "success" : "failure"} on ${args.postStatus}`,
    );
  }
  return summary.ok;
}

if (import.meta.main) {
  try {
    const root = NodePath.resolve(import.meta.dirname, "../..");
    process.exitCode = (await main(process.argv.slice(2), root)) ? 0 : 1;
  } catch (error) {
    console.error(
      `nuko/regression-suite: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
