import { describe, expect, it } from "vite-plus/test";

import {
  decide,
  failureLines,
  isOldRef,
  judge,
  partsOf,
  wasCutOff,
  type PartResult,
  type Plan,
  requestFrom,
  testWorkflow,
} from "./github-verify.ts";
import { formatSummary, summarize } from "./regression-suite.ts";

const id = (digit: string) => digit.repeat(40);
const server = "apps/server/src/a.test.ts";
const web = "apps/web/src/b.test.ts";
const bot = "apps/server/src/nuko/c.test.ts";
const regression = "apps/server/src/nuko/d.regression.test.ts";
const plan: Plan = {
  tests: [[server, bot, regression], [web]],
  bots: [[bot, regression]],
  t3Tests: [server, bot, regression],
  selected: [],
};
const results = (changes: Record<string, Partial<PartResult> | null> = {}) =>
  partsOf(plan).flatMap((part): PartResult[] => {
    const change = changes[part];
    if (change === null) return [];
    const usual: PartResult = { part, outcome: "passed", seconds: 60, detail: "passed" };
    if (part === "checks") usual.asked = [server, web];
    if (part === "baseline") usual.allowance = [];
    return [{ ...usual, ...change }];
  });
const failedIn = (...failed: string[]) => ({ outcome: "failed" as const, detail: "× it", failed });

describe("a catch-up's verdict from GitHub", () => {
  it("passes when every job passed, and says what ran", () => {
    const { outcome, detail } = decide(plan, results(), {});
    expect(outcome).toBe("passed");
    expect(detail).toContain("the build with database upgrade and rollback");
  });

  it.each([
    ["a missing job", { "tests-2": null }],
    ["a job that was cut off", { build: { outcome: "undecided" as const, detail: "no result" } }],
    ["a failed test and no baseline", { "tests-1": failedIn(server), baseline: null }],
  ])("is undecided with %s", (_, changes) => {
    expect(decide(plan, results(changes), {}).outcome).toBe("undecided");
  });

  it.each([
    ["the build", { build: { outcome: "failed" as const, detail: "no rollback" } }, "no rollback"],
    ["a changed-file test", { "tests-2": failedIn(web) }, web],
    [
      "a test nobody excused, with another job missing",
      { "tests-1": failedIn(server), build: null },
      server,
    ],
    [
      "an error outside any test",
      { "tests-1": { ...failedIn(), unattributed: true } },
      "outside any",
    ],
    ["a test that no job ran", { checks: { asked: [server, "x.test.ts"] } }, "not run: x.test.ts"],
  ])("fails with %s", (_, changes, named) => {
    const { outcome, detail } = decide(plan, results(changes), {});
    expect(outcome).toBe("failed");
    expect(detail).toContain(named);
  });

  it("excuses a failure upstream shares, but never a regression test", () => {
    const shared = { baseline: { allowance: [server, regression] } };
    const listed = { [server]: "since then" };
    const excused = results({ ...shared, "tests-1": failedIn(server) });
    expect(decide(plan, excused, listed).outcome).toBe("passed");
    expect(decide(plan, excused, {}).outcome).toBe("failed");
    const broken = results({ ...shared, "tests-1": failedIn(regression) });
    expect(decide(plan, broken, { [regression]: "since then" }).outcome).toBe("failed");
  });

  it("knows a check that was cut off from one that failed", () => {
    const summary = "check:changed summary\n  pass  format  1s\n  TIMEOUT  type check  3600s\n";
    expect(wasCutOff(1, summary)).toBe(true);
    expect(wasCutOff(1, `${summary}  FAIL  knip  2s\n`)).toBe(false);
    expect(wasCutOff(1, "  pass  format  1s\n")).toBe(false);
    expect(wasCutOff(137, "")).toBe(true);
    expect(wasCutOff(1, "Killed\n  CUTOFF  check:changed\n")).toBe(true);
    expect(wasCutOff(1, "  CUTOFF  check:changed\n  FAIL  i18n:check\n")).toBe(false);
    expect(wasCutOff(1, "Vitest did not produce a baseline comparison report.")).toBe(true);
    expect(wasCutOff(1, "Error: vp failed (SIGKILL).")).toBe(true);
    expect(wasCutOff(1, "Error: vp failed (1): the old build could not open it")).toBe(false);
  });

  it("knows a regression suite that lost a killed file from one with a red test", () => {
    const suite = (exitCode: number | null, tests: readonly string[]) => {
      const assertionResults = tests.map((status) => ({ status, title: "it", fullName: "it" }));
      const testResults = tests.length
        ? [{ name: `/repo/${regression}`, status: tests[0]!, assertionResults }]
        : [];
      return formatSummary(summarize({ testResults }, { root: "/repo", files: 1, exitCode }));
    };
    expect(wasCutOff(1, suite(null, []))).toBe(true);
    expect(wasCutOff(1, suite(137, ["passed"]))).toBe(true);
    expect(wasCutOff(1, suite(1, ["passed"]))).toBe(false);
    expect(wasCutOff(1, suite(null, ["failed"]))).toBe(false);
  });

  it("counts only for the commit, tree and workflow that were asked for", () => {
    const asked = { commit: id("a"), tree: id("b"), url: "run" };
    const seen = { conclusion: "success", path: `.github/workflows/${testWorkflow}@main` };
    const verdict = { commit: id("a"), tree: id("b"), outcome: "passed" as const, detail: "" };
    expect(judge(asked, seen, verdict).state).toBe("passed");
    expect(judge(asked, seen, { ...verdict, commit: id("c") }).state).toBe("undecided");
    expect(judge(asked, seen, { ...verdict, tree: id("c") }).state).toBe("undecided");
    expect(judge(asked, { ...seen, conclusion: "cancelled" }, verdict).state).toBe("undecided");
    const red = { ...verdict, outcome: "failed" as const };
    expect(judge(asked, { ...seen, conclusion: "failure" }, red).state).toBe("failed");
    expect(judge(asked, { ...seen, conclusion: "cancelled" }, red).state).toBe("undecided");
    expect(judge(asked, { ...seen, path: ".github/workflows/ci.yml" }, verdict).state).toBe(
      "undecided",
    );
  });

  it("sweeps a ref by the time in its name, whatever the age of its commit", () => {
    const now = 1_798_182_000_000;
    const madeAt = (time: number) => `refs/nuko-catch-up/night/${id("a")}-${time}abcd`;
    expect(isOldRef(madeAt(now - 60_000), now)).toBe(false);
    expect(isOldRef(madeAt(now - 25 * 3_600_000), now)).toBe(true);
  });

  it("takes only full commit IDs and the merge's own ref", () => {
    const env = {
      COMMIT: id("a"),
      TREE: id("b"),
      REF: `refs/nuko-catch-up/night/${id("a")}-1798182000000abcd`,
      BASE: id("c"),
      ROLLBACK: "",
      UPSTREAM: id("d"),
      NUKO_MAIN: id("e"),
    };
    expect(requestFrom(env)).toMatchObject({ commit: id("a"), rollback: null });
    expect(() => requestFrom({ ...env, BASE: "main; id" })).toThrow("BASE");
    expect(() => requestFrom({ ...env, REF: "refs/heads/main" })).toThrow("REF");
  });

  it("names each failed test with the first line of its error", () => {
    const suite = {
      name: `/repo/${web}`,
      status: "failed",
      assertionResults: [
        { fullName: "shows it", status: "failed", failureMessages: ["Expected 1\n at x"] },
        { fullName: "hides it", status: "passed", failureMessages: [] },
      ],
    };
    expect(failureLines({ success: false, testResults: [suite] }, "/repo")).toEqual([
      `FAIL ${web}`,
      "  × shows it: Expected 1",
    ]);
  });
});
