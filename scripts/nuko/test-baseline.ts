// @effect-diagnostics nodeBuiltinImport:off - Standalone maintenance tooling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { json, removeWorktree, run, toolchain, worktree } from "./maintenance.ts";

const list = "upstream-test-failures.json";
type Suite = {
  name: string;
  assertionResults: Array<{ fullName: string; status: string; failureMessages: string[] }>;
};
type Report = { success: boolean; numFailedTests: number; testResults: Suite[] };

function failures(repo: string, files: string[], reportPath: string) {
  const { env } = toolchain(repo);
  const command = run(
    repo,
    "vp",
    ["test", "run", ...files, "--reporter=json", "--outputFile", reportPath],
    env,
  );
  if (!NodeFS.existsSync(reportPath) || (command.status !== 0 && command.status !== 1)) {
    throw new Error("Vitest did not produce a baseline comparison report.");
  }
  const report = json<Report>(reportPath);
  const failures = new Map<string, string[]>();
  let total = 0;
  for (const suite of report.testResults) {
    const file = NodePath.relative(repo, suite.name);
    if (!files.includes(file))
      throw new Error("Vitest returned a test file outside the comparison list.");
    const failed = suite.assertionResults
      .filter((test) => test.status === "failed")
      .map((test) =>
        JSON.stringify([
          test.fullName,
          test.failureMessages.map((message) =>
            message
              .replaceAll(repo, "<checkout>")
              .replace(/^\s+at .+$/gm, "")
              .trim(),
          ),
        ]),
      )
      .sort();
    total += failed.length;
    failures.set(file, failed);
  }
  if (
    failures.size !== files.length ||
    total !== report.numFailedTests ||
    (command.status === 0) !== report.success ||
    (total === 0) !== report.success
  ) {
    throw new Error("Vitest reported a suite or runner failure without comparable assertions.");
  }
  return failures;
}

export function verifyBaseline(
  repo: string,
  scratch: string,
  candidate: string,
  main: string,
  selected: ReadonlySet<string>,
  note: (text: string) => void,
) {
  const observed = json<Record<string, string>>(NodePath.join(import.meta.dirname, list));
  const files = Object.keys(observed).filter(
    (file) => selected.has(file) && NodeFS.existsSync(NodePath.join(candidate, file)),
  );
  if (files.length === 0) return [];
  const reference = worktree(repo, scratch, main);
  try {
    const comparable = files.filter((file) => NodeFS.existsSync(NodePath.join(reference, file)));
    if (comparable.length === 0) return [];
    toolchain(reference).vp(["i", "--frozen-lockfile"]);
    const upstream = failures(reference, comparable, NodePath.join(scratch, "upstream-tests.json"));
    const proposed = failures(
      candidate,
      comparable,
      NodePath.join(scratch, "candidate-tests.json"),
    );
    const verified = comparable.filter((file) => {
      const failed = proposed.get(file) ?? [];
      const known = upstream.get(file) ?? [];
      if (failed.length === 0) return false;
      if (failed.some((test) => !known.includes(test)))
        throw new Error(`New test failure in ${file}.`);
      note(
        `Confirmed the same failure upstream at ${main} in ${file} (first listed at ${observed[file]}).`,
      );
      return true;
    });
    return verified;
  } finally {
    removeWorktree(repo, reference);
    // Reports contain raw subprocess diagnostics and may contain credentials.
    for (const name of ["upstream-tests.json", "candidate-tests.json"]) {
      const file = NodePath.join(scratch, name);
      NodeFS.rmSync(file, { force: true });
    }
  }
}

export function withoutVerifiedUpstreamFailures(tests: {
  vitestTests: string[];
  nodeTests: string[];
}) {
  const allowlist = process.env.NUKO_VERIFIED_UPSTREAM_FAILURES;
  if (!allowlist || !process.env.CI?.startsWith("nuko-nightly-")) return tests;
  const known = json<Record<string, string>>(NodePath.join(import.meta.dirname, list));
  const verified = new Set(allowlist.split("\n").filter((file) => Object.hasOwn(known, file)));
  return { ...tests, vitestTests: tests.vitestTests.filter((file) => !verified.has(file)) };
}
