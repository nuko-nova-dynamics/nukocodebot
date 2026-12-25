// oxlint-disable effecttsgo/node-builtin-import -- Tests standalone maintenance tooling that runs with Node built-ins only.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { failures } from "./remote-verify.ts";
import {
  baseSetupScript,
  checkoutSetupScript,
  Boxes,
  credentialCheck,
  extractVitePlusPin,
  copySeed,
  formatBasePins,
  formatCheckoutPins,
  hasUnhandledError,
  makeCredentialCheck,
  makeSnapshotCleanupScript,
  mergeReports,
  planShards,
  prepareSeedForSnapshot,
  snapshotCleanupScript,
  snapshotKey,
  sweepDead,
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

  it("validates Vite+ and Node pins from plain, quoted, and YAML-escaped scalars and rejects crafted pins", () => {
    const makeCheckout = (node: unknown, vitePlusYaml: string) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pins-"));
      NodeFS.writeFileSync(
        NodePath.join(dir, "package.json"),
        JSON.stringify({ engines: { node }, packageManager: "pnpm@12.14.0" }),
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "pnpm-workspace.yaml"),
        `catalog:\n  vite-plus: ${vitePlusYaml}\n`,
      );
      NodeFS.writeFileSync(NodePath.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      return dir;
    };

    for (const [yamlValue, expected] of [
      ["1.8.0", "1.8.0"],
      ['"1.8.0"', "1.8.0"],
      ["'1.8.0'", "1.8.0"],
      ['"\\x31.8.0"', "1.8.0"],
      ['"\\u0031.8.0"', "1.8.0"],
      ['"\\U00000031.8.0"', "1.8.0"],
      ['"1.8.0-beta.1" # pinned', "1.8.0-beta.1"],
      ["1.8.0-beta.1 # pinned", "1.8.0-beta.1"],
    ] as const) {
      expect(extractVitePlusPin(`catalog:\n  vite-plus: ${yamlValue}\n`)).toBe(expected);
      const good = makeCheckout("26.13.1", yamlValue);
      try {
        expect(snapshotKey(good)).toMatchObject({ node: "26.13.1", vitePlus: expected });
      } finally {
        NodeFS.rmSync(good, { recursive: true, force: true });
      }
    }

    for (const bad of [
      "$(id)",
      '"$(id)"',
      '"\\x24(id)"',
      "'$(id)'",
      "1.8.0;id",
      "1.8.0; echo pwned",
      '"catalog:"',
      "1.8.0-..",
      "1.8.0\u00a0",
      "1.8.0\n    preview",
      "1.8.0\n\n    preview",
      "|\n    1.8.0",
    ]) {
      const dir = makeCheckout("26.13.1", bad);
      try {
        expect(() => snapshotKey(dir)).toThrow(/Unexpected vite-plus version/);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Reads vite-plus only from the top-level catalog mapping, even when overrides comes first,
    // and supports quoted or anchored catalog headers.
    for (const header of [
      '"catalog":',
      "'catalog':",
      "catalog: &cat",
      '"catalog" :',
      "'catalog' : &cat",
    ]) {
      expect(extractVitePlusPin(`${header}\n  vite-plus: 1.8.0\n`)).toBe("1.8.0");
    }
    const overridesFirst = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pins-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(overridesFirst, "package.json"),
        JSON.stringify({ engines: { node: "26.13.1" }, packageManager: "pnpm@12.14.0" }),
      );
      NodeFS.writeFileSync(
        NodePath.join(overridesFirst, "pnpm-workspace.yaml"),
        'overrides:\n  vite-plus: "catalog:"\ncatalog:\n  vite-plus: 1.8.0\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(overridesFirst, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n",
      );
      expect(snapshotKey(overridesFirst)).toMatchObject({ node: "26.13.1", vitePlus: "1.8.0" });
    } finally {
      NodeFS.rmSync(overridesFirst, { recursive: true, force: true });
    }

    for (const badNode of ["26.13.1;id", "$(id)", "26.13", ["26.13.1"]]) {
      const dir = makeCheckout(badNode, "1.8.0");
      try {
        expect(() => snapshotKey(dir)).toThrow(/Unexpected Node version/);
      } finally {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("passes base and checkout pins as data files rather than shell interpolation", () => {
    expect(formatBasePins("26.13.1", "1.8.0")).toBe("26.13.1\n1.8.0\n");
    expect(() => formatBasePins("26.13.1", "$(id)")).toThrow(/Unexpected vite-plus version/);
    expect(() => formatBasePins(["26.13.1"], "1.8.0")).toThrow(/Unexpected Node version/);
    expect(() => formatBasePins("26.13.1", ["1.8.0"])).toThrow(/Unexpected vite-plus version/);

    const sha = "a".repeat(40);
    expect(formatCheckoutPins("26.13.1", sha, "b".repeat(40))).toBe(
      `26.13.1\n${sha}\n${"b".repeat(40)}\n`,
    );
    expect(() => formatCheckoutPins("26.13.1", "HEAD", sha)).toThrow(/Unexpected commit/);

    expect(baseSetupScript).toContain("< /tmp/nuko-base-pins");
    expect(baseSetupScript).toContain('VP_VERSION="$VP_VERSION" bash');
    expect(baseSetupScript).toContain('vp env install "$NODE_VERSION"');
    expect(checkoutSetupScript).toContain("< /tmp/nuko-checkout-pins");
    expect(checkoutSetupScript).toContain('checkout -q --force --detach "$COMMIT"');
  });

  /** A fake instabox that logs each call; `fails` holds the names of boxes and saves it refuses. */
  const withFakeInstabox = async (
    fails: readonly string[],
    body: (calls: () => string[]) => Promise<void>,
  ) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-copy-"));
    const log = NodePath.join(dir, "calls.log");
    NodeFS.writeFileSync(
      NodePath.join(dir, "second-account"),
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] === "snapshot" && args[1] === "ls") {
  const day = 86_400_000;
  const copy = (name, age) => ({ name, createdAt: new Date(Date.now() - age * day).toISOString() });
  process.stdout.write(JSON.stringify([copy("nra-2612230345-61f6a3-seed-copy", 2), copy("nts-2612250345-0a1b2c-seed-copy", 0.1), copy("nra-backup-seed-copy", 9), copy("nuko-test-base-x", 9)]));
  process.exit(0);
}
if (args[0] === "ls") {
  process.stdout.write("[]");
  process.exit(0);
}
const name = args[1] === "rm" ? "rm " + args.at(-1) : flag("--name");
const from = args.includes("--snapshot") ? " from " + flag("--snapshot") : "";
const org = args.includes("--org") ? " in " + flag("--org") : "";
const failFast = args.includes("--fail-fast") ? " fail-fast" : "";
require("node:fs").appendFileSync(${JSON.stringify(log)}, args[0] + " " + name + from + org + failFast + "\\n");
if (${JSON.stringify(fails)}.includes(name)) {
  process.stderr.write("instabox: error no_capacity: no host has room right now\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ id: name + "-id", name }));
`,
      { mode: 0o755 },
    );
    vi.stubEnv("NUKO_TEST_SHARDS_CLI", NodePath.join(dir, "second-account"));
    try {
      await body(() => NodeFS.readFileSync(log, "utf8").trim().split("\n").sort());
    } finally {
      vi.unstubAllEnvs();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  };
  const copy = (boxes: InstanceType<typeof Boxes>, count: number, prefix = "run") =>
    copySeed(
      boxes,
      { id: "seed", name: "seed" },
      count,
      { NUKO_TEST_SHARDS_ORG: "tests" },
      "1h",
      prefix,
    );

  it("starts every box from one snapshot of the seed, never as a fork on its host", async () => {
    await withFakeInstabox([], async (calls) => {
      const boxes = new Boxes("run", () => {});
      expect((await copy(boxes, 7)).map((box) => box.name)).toHaveLength(7);
      expect((await copy(boxes, 1, "run-r1")).map((box) => box.name)).toEqual(["run-r1-1"]);
      expect(calls()).toEqual([
        ...[1, 2, 3, 4, 5, 6, 7].map(
          (index) => `create run-${index} from run-seed-copy in tests fail-fast`,
        ),
        "create run-r1-1 from run-seed-copy in tests fail-fast",
        "snapshot run-seed-copy",
      ]);
      expect(boxes.starts).toBe(8);
    });
  });

  it("starts no more boxes than the run's cap", async () => {
    await withFakeInstabox([], async (calls) => {
      const lines: string[] = [];
      expect(await copy(new Boxes("run", (line) => lines.push(line), 4), 5)).toHaveLength(4);
      expect(calls()).toHaveLength(5);
      expect(lines.join("\n")).toContain("box start cap 4 reached");
    });
  });

  it("keeps the boxes that started when a host has no room for another", async () => {
    await withFakeInstabox(["run-2"], async () => {
      const lines: string[] = [];
      const made = await copy(new Boxes("run", (line) => lines.push(line)), 3);
      expect(made.map((box) => box.name)).toEqual(["run-1", "run-3"]);
      expect(lines.join("\n")).toContain("no_capacity");
    });
  });

  it("deletes only the old seed copies a stopped run left", async () => {
    await withFakeInstabox([], async (calls) => {
      await sweepDead(() => {});
      expect(calls()).toEqual(["snapshot rm nra-2612230345-61f6a3-seed-copy"]);
    });
  });

  it("starts no box when the seed cannot be saved", async () => {
    await withFakeInstabox(["run-seed-copy"], async (calls) => {
      expect(await copy(new Boxes("run", () => {}), 3)).toEqual([]);
      expect(calls()).toEqual(["snapshot run-seed-copy"]);
    });
  });

  it("deletes .config/instabox before credentialCheck while keeping credentialCheck strict", () => {
    expect(credentialCheck).toContain(".config/instabox");
    expect(credentialCheck).toContain("ibk_");
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-cred-"));
    const home = NodePath.join(dir, "home");
    const repo = NodePath.join(home, "nuko");
    const tmp = NodePath.join(dir, "tmp");
    const instaboxDir = NodePath.join(home, ".config", "instabox");
    const credFile = NodePath.join(instaboxDir, "credentials.json");
    try {
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(tmp, { recursive: true });
      NodeFS.mkdirSync(instaboxDir, { recursive: true });
      const isolatedGitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const gitInit = NodeChildProcess.spawnSync("git", ["init", "-q", repo], {
        encoding: "utf8",
        env: isolatedGitEnv,
      });
      expect(gitInit.status).toBe(0);
      NodeFS.writeFileSync(credFile, '{"apiKey":"ibk_1234567890abcdef"}\n', { mode: 0o400 });
      NodeFS.chmodSync(instaboxDir, 0o500);

      const checkScript = makeCredentialCheck(home, repo, tmp);
      const cleanupScript = makeSnapshotCleanupScript(home);
      const runBash = (script: string) =>
        NodeChildProcess.spawnSync("bash", ["-s"], {
          input: script,
          encoding: "utf8",
          env: isolatedGitEnv,
        });

      const before = runBash(checkScript);
      expect(before.status).toBe(1);
      expect(before.stdout).toContain("credentials on disk:");
      expect(before.stdout).toContain(".config/instabox");

      const cleaned = runBash(cleanupScript);
      expect(cleaned.status).toBe(0);
      expect(NodeFS.existsSync(instaboxDir)).toBe(false);

      const after = runBash(checkScript);
      expect(after.status).toBe(0);

      NodeFS.writeFileSync(NodePath.join(home, ".netrc"), "machine example.com\n");
      NodeFS.writeFileSync(NodePath.join(home, "leaked.txt"), "ibk_abcdef1234567890\n");
      expect(runBash(cleanupScript).status).toBe(0);
      const stillStrict = runBash(checkScript);
      expect(stillStrict.status).toBe(1);
      expect(stillStrict.stdout).toContain(".netrc");
      expect(stillStrict.stdout).toContain("leaked.txt");
    } finally {
      if (NodeFS.existsSync(instaboxDir)) NodeFS.chmodSync(instaboxDir, 0o700);
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prepareSeedForSnapshot runs cleanup before credentialCheck and aborts when cleanup fails", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-seed-prep-"));
    const fake = NodePath.join(dir, "instabox");
    NodeFS.writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const script = fs.readFileSync(0, "utf8");
const count = fs.readdirSync(dir).filter((f) => f.startsWith("script-")).length + 1;
fs.writeFileSync(path.join(dir, "script-" + count + ".sh"), script);
if (count === 1 && fs.existsSync(path.join(dir, "fail-cleanup"))) {
  process.stderr.write("rm: permission denied\\n");
  process.exit(1);
}
process.exit(0);
`,
      { mode: 0o755 },
    );
    vi.stubEnv("NUKO_TEST_SHARDS_CLI", fake);
    try {
      const ok = await prepareSeedForSnapshot({ id: "seed-1", name: "seed-1" }, 10_000);
      expect(ok.code).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(dir, "script-1.sh"), "utf8")).toBe(
        snapshotCleanupScript,
      );
      expect(NodeFS.readFileSync(NodePath.join(dir, "script-2.sh"), "utf8")).toBe(credentialCheck);

      for (const name of NodeFS.readdirSync(dir).filter((f) => f.startsWith("script-")))
        NodeFS.rmSync(NodePath.join(dir, name));
      NodeFS.writeFileSync(NodePath.join(dir, "fail-cleanup"), "");
      const failed = await prepareSeedForSnapshot({ id: "seed-1", name: "seed-1" }, 10_000);
      expect(failed.code).toBe(1);
      expect(NodeFS.readdirSync(dir).filter((f) => f.startsWith("script-"))).toEqual([
        "script-1.sh",
      ]);
    } finally {
      vi.unstubAllEnvs();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
