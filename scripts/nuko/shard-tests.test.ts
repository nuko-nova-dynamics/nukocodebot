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
    const mixed = report([
      suite(
        "/data/home/nuko/a.test.ts",
        ["failed"],
        ["TestTimeoutError: Test timed out in 15000ms.\n    at file.ts:1:1"],
      ),
      suite("/data/home/nuko/c.test.ts", ["failed"], ["AssertionError: expected 1 to be 2"]),
      // The words of a timeout further down an assertion's message are not a timeout.
      suite(
        "/data/home/nuko/e.test.ts",
        ["failed"],
        ["AssertionError: expected 'Test timed out in 5ms' to be 'ok'\nTimed out in waitFor!"],
      ),
    ]);
    // Only the timed-out file reruns; the assertion failures stand.
    expect(timedOutFiles(mixed, "/data/home/nuko")).toEqual(["a.test.ts"]);

    // A browser file is judged by the errors the console prints, as these shards printed them.
    const file = "/data/home/nuko/apps/web/src/d.browser.test.tsx";
    const fail = (name: string) =>
      ` \u001b[41m FAIL \u001b[49m  @t3tools/web (browser) (chromium)  src/d.browser.test.tsx > ${name}`;
    const end = (index: string) => `⎯⎯⎯⎯⎯⎯[${index}]⎯`;
    const browser = (...statuses: string[]) =>
      report([suite(file, statuses, ["Error: STACK_TRACE_ERROR"])]);
    const rerun = ["apps/web/src/d.browser.test.tsx"];
    const locatorTimeout = [
      fail("opens"),
      "TimeoutError: locator.click: Timeout 540ms exceeded.",
      "Call log:",
      " ❯ src/d.browser.test.tsx:88:16",
      "     88|   await search.click();",
      end("1/1"),
    ].join("\n");
    expect(timedOutFiles(browser("failed"), "/data/home/nuko", locatorTimeout)).toEqual(rerun);
    const polledMatcher = [
      fail("focuses"),
      "Error: expect(element).toHaveFocus()",
      "",
      "Expected element with focus:",
      "  <button>",
      " ❯ src/d.browser.test.tsx:80:34",
      "     80|     await expect.element(button).toHaveFocus();",
      "",
      "Caused by: Error: Matcher did not succeed in time.",
      end("1/1"),
    ].join("\n");
    expect(timedOutFiles(browser("failed"), "/data/home/nuko", polledMatcher)).toEqual(rerun);
    // Two tests that timed out the same way share one block.
    const shared = [
      fail("one"),
      fail("two"),
      "TestTimeoutError: Test timed out in 15000ms while waiting for click.",
      end("1/1"),
    ].join("\n");
    expect(timedOutFiles(browser("failed", "failed"), "/data/home/nuko", shared)).toEqual(rerun);
    // A Playwright timeout printed once for two tests may hide the second test's other error.
    const sharedAction = shared.replace(
      /TestTimeoutError.*/,
      "TimeoutError: locator.click: Timeout 540ms exceeded.",
    );
    expect(
      timedOutFiles(browser("failed", "failed"), "/data/home/nuko", sharedAction),
    ).toBeUndefined();
    // A title that runs over two lines hides its error's line, so its file stands.
    expect(
      timedOutFiles(
        browser("failed", "failed"),
        "/data/home/nuko",
        sharedAction.replace("> one", "> one\nand more"),
      ),
    ).toBeUndefined();

    // An assertion that failed at once stands, though the code frame under it shows a polled
    // matcher and a wait that passed, and the page quotes a timeout.
    const assertion = [
      fail("layers"),
      "AssertionError: expected 3 to be greater than 4",
      "  <p>Timeout 500ms exceeded</p>",
      " ❯ src/d.browser.test.tsx:37:59",
      "     35|   await expect.element(find).toBeVisible();",
      "     36|   await vi.waitFor(() => find.element());",
      "     37|   expect(Number(layer && getComputedStyle(layer).zIndex)).toBeGreaterThan(z);",
      end("1/1"),
    ].join("\n");
    expect(timedOutFiles(browser("failed"), "/data/home/nuko", assertion)).toBeUndefined();
    // So does a matcher that did not poll, which prints as a polled one does, less its cause.
    const immediate = polledMatcher.replace(
      "Caused by: Error: Matcher did not succeed in time.",
      "",
    );
    expect(timedOutFiles(browser("failed"), "/data/home/nuko", immediate)).toBeUndefined();
    // And a file with one failure of each kind, or one whose failure the console does not show.
    expect(
      timedOutFiles(
        browser("failed", "failed"),
        "/data/home/nuko",
        `${locatorTimeout}\n${assertion}`,
      ),
    ).toBeUndefined();
    expect(
      timedOutFiles(browser("failed", "failed"), "/data/home/nuko", locatorTimeout),
    ).toBeUndefined();
    expect(timedOutFiles(timedOut, "/data/home/nuko")).toBeUndefined();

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
