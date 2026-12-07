import { describe, expect, it } from "vite-plus/test";

import { failures } from "./remote-verify.ts";
import {
  hasUnhandledError,
  mergeReports,
  planShards,
  timedOutFiles,
  withRetry,
  type Report,
  type ShardResult,
  type Suite,
} from "./shard-tests.ts";

const suite = (name: string, statuses: string[], messages: string[] = []): Suite => ({
  name,
  status: statuses.includes("failed") ? "failed" : "passed",
  assertionResults: statuses.map((status, index) => ({
    fullName: `test ${index}`,
    status,
    failureMessages: status === "failed" ? messages : [],
  })),
});
const report = (suites: Suite[]): Report => ({
  success: suites.every((item) => item.status === "passed"),
  numTotalTestSuites: suites.length,
  numFailedTestSuites: suites.filter((item) => item.status === "failed").length,
  numPassedTestSuites: suites.filter((item) => item.status === "passed").length,
  numTotalTests: suites.flatMap((item) => item.assertionResults).length,
  numFailedTests: suites
    .flatMap((item) => item.assertionResults)
    .filter((test) => test.status === "failed").length,
  numPassedTests: suites
    .flatMap((item) => item.assertionResults)
    .filter((test) => test.status === "passed").length,
  testResults: suites,
});

describe("shard-tests", () => {
  it("gives every file to exactly one shard and balances by earlier durations", () => {
    const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"];
    const durations = Object.fromEntries(files.map((file) => [file, 1_000]));
    const shards = planShards(files, 2, { ...durations, "a.test.ts": 9_000 });
    expect(shards.flat().sort()).toEqual(files);
    expect(shards.find((shard) => shard.includes("a.test.ts"))).toEqual(["a.test.ts"]);
    expect(planShards(["only.test.ts"], 16, {})).toEqual([["only.test.ts"]]);
  });

  it("merges shard reports with paths on this host and fails when any shard failed", () => {
    const results: ShardResult[] = [
      {
        shard: { index: 0, files: ["a.test.ts"] },
        code: 0,
        report: report([suite("/data/home/nuko/a.test.ts", ["passed", "passed"])]),
        seconds: 1,
        where: "box-1",
      },
      {
        shard: { index: 1, files: ["b.test.ts"] },
        code: 1,
        report: report([suite("/data/home/nuko/b.test.ts", ["passed", "failed"], ["boom"])]),
        seconds: 1,
        where: "box-2",
      },
    ];
    const merged = mergeReports(results, "/data/home/nuko", "/repo");
    expect(merged.testResults.map((item) => item.name)).toEqual([
      "/repo/a.test.ts",
      "/repo/b.test.ts",
    ]);
    expect(merged.numTotalTests).toBe(4);
    expect(merged.numFailedTests).toBe(1);
    expect(merged.success).toBe(false);
  });

  it("retries only files whose failures are all timeouts, and keeps a second failure", () => {
    const timedOut = report([
      suite("/data/home/nuko/a.browser.test.tsx", ["failed"], ["Error: Timed out in waitFor!"]),
      suite("/data/home/nuko/b.test.ts", ["passed"]),
    ]);
    expect(timedOutFiles(timedOut, "/data/home/nuko")).toEqual(["a.browser.test.tsx"]);
    const mixed = report([
      suite(
        "/data/home/nuko/a.test.ts",
        ["failed"],
        ["TestTimeoutError: Test timed out in 15000ms."],
      ),
      suite("/data/home/nuko/c.test.ts", ["failed"], ["AssertionError: expected 1 to be 2"]),
    ]);
    // A polled browser matcher that gave up, as Vitest's JSON reports it (with its colors).
    const focus = report([
      suite(
        "/data/home/nuko/b.browser.test.tsx",
        ["failed"],
        [
          "\u001b[31m\u001b[1mError\u001b[22m\u001b[39m: \u001b[2mexpect(\u001b[22m\u001b[31melement\u001b[39m\u001b[2m).toHaveFocus()\u001b[22m\n\nExpected element with focus",
        ],
      ),
    ]);
    expect(timedOutFiles(focus, "/data/home/nuko")).toEqual(["b.browser.test.tsx"]);
    // A browser file reruns only when the console shows its failure ran out of time.
    const browser = report([
      suite(
        "/data/home/nuko/apps/web/src/d.browser.test.tsx",
        ["failed"],
        ["Error: STACK_TRACE_ERROR"],
      ),
    ]);
    const timeoutLog = [
      " FAIL  @t3tools/web (browser) (chromium)  src/d.browser.test.tsx > opens",
      "TimeoutError: locator.click: Timeout 540ms exceeded.",
      "⎯⎯⎯⎯⎯⎯[1/1]⎯",
    ].join("\n");
    const assertionLog = [
      " FAIL  @t3tools/web (browser) (chromium)  src/d.browser.test.tsx > opens",
      "AssertionError: expected 'a' to be 'b'",
      "⎯⎯⎯⎯⎯⎯[1/1]⎯",
    ].join("\n");
    expect(timedOutFiles(browser, "/data/home/nuko", timeoutLog)).toEqual([
      "apps/web/src/d.browser.test.tsx",
    ]);
    expect(timedOutFiles(browser, "/data/home/nuko", assertionLog)).toBeUndefined();
    expect(timedOutFiles(browser, "/data/home/nuko")).toBeUndefined();
    // Only the timed-out file reruns; the assertion failure stands.
    expect(timedOutFiles(mixed, "/data/home/nuko")).toEqual(["a.test.ts"]);
    expect(
      timedOutFiles(
        report([suite("/data/home/nuko/c.test.ts", ["failed"], ["AssertionError"])]),
        "/data/home/nuko",
      ),
    ).toBeUndefined();

    const passed = withRetry(
      timedOut,
      report([suite("/data/home/nuko/a.browser.test.tsx", ["passed"])]),
    );
    expect(passed.success).toBe(true);
    expect([passed.numFailedTests, passed.numPassedTests, passed.numTotalTests]).toEqual([0, 2, 2]);
    const again = withRetry(
      timedOut,
      report([suite("/data/home/nuko/a.browser.test.tsx", ["failed"], ["Timed out in waitFor!"])]),
    );
    expect(again.success).toBe(false);
    expect(again.numFailedTests).toBe(1);
  });

  it("names failed files by their repo path, and counts a failed shard without a failed file", () => {
    const results: ShardResult[] = [
      {
        shard: { index: 0, files: ["a.test.ts"] },
        code: 1,
        report: report([suite("/data/home/nuko/apps/web/a.test.ts", ["failed"], ["boom"])]),
        seconds: 1,
        where: "box-1",
      },
      {
        shard: { index: 1, files: ["b.test.ts"] },
        code: 1,
        report: report([suite("/data/home/nuko/b.test.ts", ["passed"])]),
        seconds: 1,
        where: "box-2",
      },
    ];
    const found = failures(results, "/home/me/checkout");
    expect([...found.files]).toEqual(["apps/web/a.test.ts"]);
    expect(found.unattributed).toBe(true);
  });

  it("counts an error outside any test even when every failed file is otherwise excused", () => {
    const log = "Vitest caught 1 unhandled error during the test run.";
    expect(hasUnhandledError(log)).toBe(true);
    expect(hasUnhandledError("Test Files  2 passed (2)")).toBe(false);
    const found = failures(
      [
        {
          shard: { index: 0, files: ["a.test.ts"] },
          code: 1,
          report: report([suite("/data/home/nuko/a.test.ts", ["failed"], ["known upstream"])]),
          log,
          seconds: 1,
          where: "box-1",
        },
      ],
      "/repo",
    );
    expect(found.unattributed).toBe(true);
  });

  it("counts a failed shard whose log could not be read, even with an excused file", () => {
    const found = failures(
      [
        {
          shard: { index: 0, files: ["a.test.ts"] },
          code: 1,
          report: report([suite("/data/home/nuko/a.test.ts", ["failed"], ["known upstream"])]),
          seconds: 1,
          where: "box-1",
        },
      ],
      "/repo",
    );
    expect(found.unattributed).toBe(true);
  });
});
