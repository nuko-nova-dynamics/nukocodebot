// oxlint-disable effecttsgo/node-builtin-import -- asks the real test commands and runs the real Check script.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { splitTests } from "../check-changed.ts";
import { shardedTestFiles } from "../lib/sharded-tests.ts";
import { SPLIT_TEST_JOBS, splitJobTests } from "./split-test-jobs.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");
const workflow = (name: string) =>
  NodeFS.readFileSync(NodePath.join(root, ".github/workflows", name), "utf8");
const ci = workflow("ci.yml");
const job = (name: string) => {
  const [, body] = ci.split(`\n  ${name}:\n`);
  return body?.split(/\n {2}(?=\S)/)[0] ?? "";
};
const everything = { test: true, test_packages: "", test_web: true, test_server: true };

const tracked = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter((file) => /\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file))
  .filter((file) => !file.startsWith(".repos/"));

describe("tests that lint leaves to the split jobs", () => {
  it("runs every test file in a split job or in lint", { timeout: 120_000 }, async () => {
    const split = await splitJobTests(everything, root);
    const { vitestTests, nodeTests } = splitTests(tracked, "linux");
    const unowned = ["apps/docs/src/new.test.ts", "apps/web/test/new.test.ts"];
    const lint = [...vitestTests, ...unowned].filter((file) => !split.has(file));

    expect(lint).toEqual(expect.arrayContaining(unowned));
    expect(lint.length + split.size).toBe(vitestTests.length + unowned.length);
    expect(nodeTests.filter((file) => split.has(file))).toEqual([]);

    const shards = /shard: \[([\d, ]+)\]/.exec(job("test_server"))?.[1]?.split(", ") ?? [];
    const server = new Set<string>();
    for (const shard of shards) {
      const files = await shardedTestFiles(
        NodePath.join(root, "apps/server"),
        `${shard}/${shards.length}`,
      );
      for (const file of files) server.add(NodePath.relative(root, file));
    }
    expect([...split].filter((file) => file.startsWith("apps/server/")).sort()).toEqual(
      [...server].sort(),
    );
  });

  it("keeps the tests of a package that no split job runs for this change", async () => {
    const split = await splitJobTests(
      { test: true, test_packages: "@t3tools/ssh", test_web: false, test_server: false },
      root,
    );
    expect([...split].sort()).toEqual(
      tracked.filter((file) => file.startsWith("packages/ssh/")).sort(),
    );
  });

  it("asks for the packages that the split jobs test", () => {
    expect(job("test")).toContain(
      "filters=(--filter '!t3' --filter '!@t3tools/monorepo' --filter '!@t3tools/web')",
    );
    expect(job("test")).toMatch(/vp run --parallel .*"\$\{filters\[@\]\}" test /);
    expect(job("test_web")).toContain("vp run --filter @t3tools/web test --shard");
    expect(job("test_server")).toMatch(
      /vp run test:cached -- --shard [^\n]*\n[^#]* apps\/server\n/,
    );
    for (const name of SPLIT_TEST_JOBS) expect(job(name)).not.toContain("continue-on-error");
  });

  it("fails Check when a split job did not pass", () => {
    const check = job("check");
    expect(check).toContain("name: Check\n    if: ${{ always() }}\n");
    const needs = /needs:\s*\[([^\]]*)\]/.exec(check)?.[1]?.match(/\w+/g) ?? [];
    expect(needs).toEqual(expect.arrayContaining([...SPLIT_TEST_JOBS]));

    const script = /RESULTS: \$\{\{ toJSON\(needs\) \}\}\n {8}run: \|\n((?: {10}.*\n)+)/.exec(
      check,
    );
    const passes = (failed?: string, result = "success") => {
      const gates = Object.fromEntries(needs.map((name) => [name, "true"]));
      const results = needs.map((name) => [
        name,
        { result: name === failed ? result : "success", outputs: name === "changes" ? gates : {} },
      ]);
      const { status } = NodeChildProcess.spawnSync("bash", ["-e", "-c", script?.[1] ?? "exit 9"], {
        env: { ...process.env, RESULTS: JSON.stringify(Object.fromEntries(results)) },
      });
      return status === 0;
    };
    expect(passes()).toBe(true);
    for (const name of SPLIT_TEST_JOBS) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect([name, result, passes(name, result)]).toEqual([name, result, false]);
      }
    }
  });
});
