// oxlint-disable effecttsgo/node-builtin-import -- Standalone maintenance tooling.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  commandError,
  json,
  maskSecrets,
  removeWorktree,
  run,
  toolchain,
  worktree,
} from "./maintenance.ts";
import { isRegressionTest } from "./regression-check.ts";

const list = "upstream-test-failures.json";
type Suite = {
  name: string;
  status: string;
  message?: string;
  assertionResults: Array<{ fullName: string; status: string; failureMessages: string[] }>;
};
type Report = { success: boolean; numFailedTests: number; testResults: Suite[] };
type Side = "upstream" | "candidate";

export const normalizeFailure = (message: string, repo: string) =>
  [...new Set([NodeFS.realpathSync(NodeOS.tmpdir()), NodeOS.tmpdir()])]
    .reduce(
      (text, folder) =>
        text
          .replace(
            new RegExp(
              `${RegExp.escape(folder)}/([^/\\s'"]*[-_.])[A-Za-z0-9]{6}(?=[/\\s'"]|$)`,
              "g",
            ),
            "<temp>/$1XXXXXX",
          )
          .replaceAll(folder, "<temp>"),
      message.replaceAll(repo, "<checkout>"),
    )
    .replace(/^\s+at .+$/gm, "")
    .trim();

function failures(repo: string, files: string[], reportPath: string, side: Side) {
  const { env } = toolchain(repo);
  const args = ["test", "run", ...files, "--reporter=json", "--outputFile", reportPath];
  const command = run(repo, "vp", args, env);
  if (!NodeFS.existsSync(reportPath) || (command.status !== 0 && command.status !== 1)) {
    throw new Error(`Vitest did not produce a baseline comparison report on the ${side} side.`, {
      cause: commandError(repo, "vp", args, command).cause,
    });
  }
  const report = json<Report>(reportPath);
  const failures = new Map<string, string[]>();
  let total = 0;
  for (const suite of report.testResults) {
    const file = NodePath.relative(repo, suite.name);
    if (!files.includes(file))
      throw new Error(
        `Vitest returned a test file outside the comparison list on the ${side} side.`,
      );
    const normalize = (message: string) => normalizeFailure(message, repo);
    const failed = suite.assertionResults
      .filter((test) => test.status === "failed")
      .map((test) => JSON.stringify([test.fullName, test.failureMessages.map(normalize)]));
    total += failed.length;
    // A suite error (an afterAll that throws, say) must match upstream too, or it is a new failure.
    if (suite.message) failed.push(JSON.stringify(["<suite>", [normalize(suite.message)]]));
    failures.set(file, failed.sort());
  }
  if (
    failures.size !== files.length ||
    total !== report.numFailedTests ||
    (command.status === 0) !== report.success ||
    (total === 0) !== report.success
  ) {
    throw comparisonError(side, repo, files, report, command.stderr ?? "");
  }
  return failures;
}

/** Names each compared file that failed or returned no results, for the catch-up log. */
export function comparisonError(
  side: Side,
  repo: string,
  files: string[],
  report: Report,
  stderr: string,
) {
  const clean = (text: string, limit: number) => {
    const plain = maskSecrets(
      text
        .replaceAll(repo, "<checkout>")
        .replace(/^\s+at .+$/gm, "")
        .replace(/\n{2,}/g, "\n")
        .trim(),
    );
    return plain.length > limit ? `${plain.slice(0, limit)}…` : plain;
  };
  const suites = new Map(
    report.testResults.map((suite) => [NodePath.relative(repo, suite.name), suite]),
  );
  const problems = files.flatMap((file) => {
    const suite = suites.get(file);
    if (!suite) return [{ file, what: "returned no results", detail: "" }];
    if (suite.status === "passed") return [];
    const failed = suite.assertionResults.filter((test) => test.status === "failed");
    return [
      {
        file,
        what:
          failed.length === 0
            ? `${suite.status} with no failing tests`
            : `${failed.length} failing tests`,
        detail: suite.message || failed[0]?.failureMessages.join("\n") || "",
      },
    ];
  });
  // Every file is named; only the first few carry error text, so the reason stays short.
  const shown = problems.map(
    ({ file, what, detail }, index) =>
      `${file} (${what}${detail && index < 3 ? `: ${clean(detail, 200)}` : ""})`,
  );
  // Vitest's JSON report leaves out unhandled runner errors (a browser that cannot launch, say).
  const runnerError = stderr.split("\n").find((line) => /error.*:/i.test(line));
  if (runnerError && (problems.length === 0 || problems.some(({ detail }) => !detail)))
    shown.push(`runner: ${clean(runnerError, 200)}`);
  const runner = clean(stderr.split("\n").slice(-60).join("\n"), 4000);
  return new Error(
    `Vitest reported a suite or runner failure without comparable assertions on the ${side} side: ${
      shown.length > 0 ? shown.join("; ") : "no file failed, so see the runner output in the log"
    }.`,
    {
      cause: {
        commandLog: [
          `Vitest comparison on the ${side} side:`,
          ...problems.map(
            ({ file, what, detail }) =>
              `${file}: ${what}${detail ? `\n${clean(detail, 2000)}` : ""}`,
          ),
          ...(runner ? ["stderr:", runner] : []),
        ].join("\n"),
      },
    },
  );
}

export function newFailureMessage(file: string, added: readonly string[]) {
  const names = added.map((entry) => maskSecrets(String((JSON.parse(entry) as [string])[0])));
  const shown = names.slice(0, 5).join("; ");
  return `New test failure in ${file}: ${shown}${names.length > 5 ? `; and ${names.length - 5} more` : ""}.`;
}

/**
 * The files the upstream-failure allowance may excuse: those the list names, and never a
 * regression test. A red regression test means the merge broke a fixed bug, whatever upstream does.
 */
export const excusableFiles = (files: Iterable<string>, listed: Readonly<Record<string, string>>) =>
  [...files].filter((file) => Object.hasOwn(listed, file) && !isRegressionTest(file));

export function verifyBaseline(
  repo: string,
  scratch: string,
  candidate: string,
  main: string,
  selected: ReadonlySet<string>,
  note: (text: string) => void,
) {
  const observed = json<Record<string, string>>(NodePath.join(import.meta.dirname, list));
  const files = excusableFiles(Object.keys(observed), observed).filter(
    (file) => selected.has(file) && NodeFS.existsSync(NodePath.join(candidate, file)),
  );
  if (files.length === 0) return [];
  const reference = worktree(repo, scratch, main);
  try {
    const comparable = files.filter((file) => NodeFS.existsSync(NodePath.join(reference, file)));
    if (comparable.length === 0) return [];
    toolchain(reference).vp(["i", "--frozen-lockfile"]);
    const upstream = failures(
      reference,
      comparable,
      NodePath.join(scratch, "upstream-tests.json"),
      "upstream",
    );
    const proposed = failures(
      candidate,
      comparable,
      NodePath.join(scratch, "candidate-tests.json"),
      "candidate",
    );
    const verified = comparable.filter((file) => {
      const failed = proposed.get(file) ?? [];
      const known = upstream.get(file) ?? [];
      if (failed.length === 0) return false;
      const added = failed.filter((test) => !known.includes(test));
      if (added.length > 0)
        throw new Error(newFailureMessage(file, added), {
          cause: {
            commandLog: maskSecrets(
              [`${file} on the candidate side:`, ...added, "On the upstream side:", ...known].join(
                "\n",
              ),
            ).slice(0, 8000),
          },
        });
      note(
        `Confirmed the same failure upstream at ${main} in ${file} (first listed at ${observed[file]}).`,
      );
      return true;
    });
    return verified;
  } finally {
    removeWorktree(repo, reference);
    // Reports contain raw subprocess diagnostics and may contain credentials; a failed comparison
    // leaves its masked summary in the log instead.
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
  const verified = new Set(excusableFiles(allowlist.split("\n"), known));
  return { ...tests, vitestTests: tests.vitestTests.filter((file) => !verified.has(file)) };
}
