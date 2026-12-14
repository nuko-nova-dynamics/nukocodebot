// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone maintenance tooling that runs with Node built-ins only.
// Fails when a branch removes, disables or renames away a regression test that its base has,
// unless the PR body waives that test's tag. See docs/nuko/regression-suite.md.
//
//   node scripts/nuko/regression-guard.ts --base <ref> [--pr-body-file <file>]
//
// The PR body comes from --pr-body-file, else NUKO_PR_BODY, else `gh pr view` for the
// current branch. Tests are matched by tag across all regression files, so moving or
// renaming a file, or rewording a title under the same tag, passes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  extractTests,
  isWaived,
  parseWaivers,
  REGRESSION_FILE,
  ruleSuppressions,
} from "./regression-tests.ts";

/** Regression file path to source text. */
export type Snapshot = ReadonlyMap<string, string>;

export type ViolationKind = "removed" | "disabled" | "suppressed";

export interface Violation {
  readonly kind: ViolationKind;
  /** The PR or commit tag, or undefined for an untagged test. */
  readonly tag: string | undefined;
  readonly file: string;
  readonly title?: string;
  /** The file holding the removed test no longer exists (deleted, not renamed). */
  readonly fileDeleted?: boolean;
}

export interface GuardResult {
  readonly violations: ReadonlyArray<Violation>;
  readonly waived: ReadonlyArray<Violation>;
  readonly baseTests: number;
  readonly headTests: number;
}

interface Located {
  readonly file: string;
  readonly title: string;
  readonly tag: string | undefined;
  readonly disabled: boolean;
}

const locate = (snapshot: Snapshot): Array<Located> =>
  [...snapshot].flatMap(([file, source]) =>
    extractTests(source).map((test) => ({ file, ...test })),
  );

// Untagged tests are keyed by their exact title, since no tag can group them.
const keyOf = (test: { tag: string | undefined; title: string }) =>
  test.tag ? `tag:${test.tag.toLowerCase()}` : `title:${test.title}`;

const groupBy = <T>(items: ReadonlyArray<T>, key: (item: T) => string) => {
  const groups = new Map<string, Array<T>>();
  for (const item of items) {
    const list = groups.get(key(item)) ?? [];
    list.push(item);
    groups.set(key(item), list);
  }
  return groups;
};

const count = <T>(items: ReadonlyArray<T> | undefined, keep: (item: T) => boolean = () => true) =>
  (items ?? []).filter(keep).length;

export function compareSnapshots(
  base: Snapshot,
  head: Snapshot,
  waivers: ReadonlyMap<string, string>,
): GuardResult {
  const baseTests = locate(base);
  const headTests = locate(head);
  const baseByKey = groupBy(baseTests, keyOf);
  const headByKey = groupBy(headTests, keyOf);
  const found: Array<Violation> = [];

  for (const [key, before] of baseByKey) {
    const after = headByKey.get(key) ?? [];
    // A test with the same tag and a reworded title still covers the fix.
    const missing = before.length - after.length;
    if (missing > 0) {
      const kept = new Set(after.map((test) => test.title));
      const gone = before.filter((test) => !kept.has(test.title));
      for (const test of (gone.length >= missing ? gone : before).slice(-missing)) {
        found.push({
          kind: "removed",
          tag: test.tag,
          file: test.file,
          title: test.title,
          fileDeleted: !head.has(test.file),
        });
      }
    }
    const disabledNow = after.filter((test) => test.disabled);
    const newlyDisabled = disabledNow.length - count(before, (test) => test.disabled);
    // `slice(-0)` is the whole list, so only a real increase reports anything.
    for (const test of newlyDisabled > 0 ? disabledNow.slice(-newlyDisabled) : []) {
      found.push({ kind: "disabled", tag: test.tag, file: test.file, title: test.title });
    }
  }
  for (const [key, after] of headByKey) {
    if (baseByKey.has(key)) continue;
    for (const test of after.filter((item) => item.disabled)) {
      found.push({ kind: "disabled", tag: test.tag, file: test.file, title: test.title });
    }
  }

  const suppressions = (snapshot: Snapshot) =>
    [...snapshot].flatMap(([file, source]) =>
      ruleSuppressions(source).map((tag) => ({ file, tag })),
    );
  const baseSuppressions = groupBy(suppressions(base), (item) => item.tag.toLowerCase());
  for (const [tag, after] of groupBy(suppressions(head), (item) => item.tag.toLowerCase())) {
    const added = after.length - count(baseSuppressions.get(tag));
    for (const item of added > 0 ? after.slice(-added) : []) {
      found.push({
        kind: "suppressed",
        tag: item.tag === "untagged" ? undefined : item.tag,
        file: item.file,
      });
    }
  }

  // A skipped test fails the suite whatever the PR says, so a waiver covers deleting it, not skipping.
  const waivable = (violation: Violation) =>
    violation.kind !== "disabled" &&
    violation.tag !== undefined &&
    isWaived(violation.tag, waivers);
  return {
    violations: found.filter((violation) => !waivable(violation)),
    waived: found.filter(waivable),
    baseTests: baseTests.length,
    headTests: headTests.length,
  };
}

export const waiverLine = (tag: string | undefined) =>
  tag ? `Regression-waiver: ${tag} <reason>` : undefined;

export function formatViolation(violation: Violation): string {
  const where = violation.fileDeleted ? `${violation.file}, file deleted` : violation.file;
  const what =
    violation.kind === "removed"
      ? `removed or renamed away from its tag: "${violation.title}"`
      : violation.kind === "disabled"
        ? `skipped or disabled: "${violation.title}"`
        : "suppresses t3code/regression-test-conventions";
  const allow = violation.kind === "disabled" ? undefined : waiverLine(violation.tag);
  return [
    `  ${violation.tag ?? "(untagged)"} ${what} (${where})`,
    allow
      ? `      allowed by this PR body line: ${allow}`
      : violation.kind === "disabled"
        ? "      a regression test never skips; delete it instead, with Regression-waiver: <tag> <reason>"
        : violation.kind === "suppressed"
          ? "      name the fix tag in the suppression reason, then waive it: Regression-waiver: #<pr> <reason>"
          : "      an untagged test cannot be waived; restore it, or tag it in a separate change first",
  ].join("\n");
}

const git = (root: string, args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited with ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout;
};

const regressionPaths = (listing: string) =>
  listing.split("\0").filter((file) => REGRESSION_FILE.test(file));

export function baseSnapshot(root: string, ref: string): { base: string; snapshot: Snapshot } {
  const base = git(root, ["merge-base", "HEAD", ref]).trim();
  const snapshot = new Map<string, string>();
  for (const file of regressionPaths(git(root, ["ls-tree", "-r", "-z", "--name-only", base]))) {
    snapshot.set(file, git(root, ["show", `${base}:${file}`]));
  }
  return { base, snapshot };
}

/** Tracked and untracked (not ignored) regression files as they are on disk. */
export function workingTreeSnapshot(root: string): Snapshot {
  const listing = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const snapshot = new Map<string, string>();
  for (const file of new Set(regressionPaths(listing))) {
    const path = NodePath.join(root, file);
    if (NodeFS.existsSync(path)) snapshot.set(file, NodeFS.readFileSync(path, "utf8"));
  }
  return snapshot;
}

export function resolvePrBody(input: {
  readonly bodyFile: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly ghPrView: () => string | undefined;
}): { readonly body: string; readonly source: string } {
  if (input.bodyFile !== undefined) {
    return { body: NodeFS.readFileSync(input.bodyFile, "utf8"), source: input.bodyFile };
  }
  if (input.env.NUKO_PR_BODY !== undefined) {
    return { body: input.env.NUKO_PR_BODY, source: "NUKO_PR_BODY" };
  }
  const viewed = input.ghPrView();
  return viewed === undefined
    ? { body: "", source: "none (no PR for this branch)" }
    : { body: viewed, source: "gh pr view" };
}

const ghPrView = (root: string, pr: string | undefined) => () => {
  // Without a PR, gh uses the current branch, which a detached checkout does not have.
  const selector = pr === undefined ? [] : [pr];
  const result = NodeChildProcess.spawnSync(
    "gh",
    ["pr", "view", ...selector, "--json", "body", "-q", ".body"],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  return result.status === 0 ? result.stdout : undefined;
};

export function parseArgs(argv: ReadonlyArray<string>): {
  readonly base: string;
  readonly bodyFile: string | undefined;
  readonly bodyFromEnv: boolean;
  readonly pr: string | undefined;
} {
  let base: string | undefined;
  let bodyFile: string | undefined;
  let bodyFromEnv = false;
  let pr: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    if (arg === "--base") base = value();
    else if (arg === "--pr-body-file") bodyFile = value();
    // check:changed caches on NUKO_PR_BODY, so it must not read a live body that the key misses.
    else if (arg === "--body-from-env") bodyFromEnv = true;
    else if (arg === "--pr") pr = value();
    else throw new Error(`Unknown argument ${arg}.`);
  }
  if (!base)
    throw new Error(
      "Usage: regression-guard.ts --base <ref> [--pr-body-file <file> | --body-from-env | --pr <number or URL>]",
    );
  return { base, bodyFile, bodyFromEnv, pr };
}

export function runGuard(root: string, argv: ReadonlyArray<string>, env: NodeJS.ProcessEnv) {
  const args = parseArgs(argv);
  const { base, snapshot: before } = baseSnapshot(root, args.base);
  const after = workingTreeSnapshot(root);
  const pr = resolvePrBody({
    bodyFile: args.bodyFile,
    env: args.bodyFromEnv ? { ...env, NUKO_PR_BODY: env.NUKO_PR_BODY ?? "" } : env,
    ghPrView: ghPrView(root, args.pr),
  });
  const result = compareSnapshots(before, after, parseWaivers(pr.body));
  const lines = [
    `regression-guard: ${result.baseTests} regression tests in ${before.size} files at merge base ${base.slice(0, 12)} (${args.base}), ${result.headTests} in ${after.size} files now; PR body from ${pr.source}.`,
  ];
  for (const violation of result.waived) {
    lines.push(`  waived ${violation.tag}: ${formatViolation(violation).trim().split("\n")[0]}`);
  }
  if (result.violations.length > 0) {
    lines.push(`regression-guard: ${result.violations.length} violation(s):`);
    for (const violation of result.violations) lines.push(formatViolation(violation));
  } else {
    lines.push("regression-guard: no regression test was removed, disabled or suppressed.");
  }
  return { ok: result.violations.length === 0, output: lines.join("\n") };
}

if (import.meta.main) {
  try {
    const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
    const { ok, output } = runGuard(root, process.argv.slice(2), process.env);
    console.log(output);
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.error(`regression-guard: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
