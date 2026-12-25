// oxlint-disable effecttsgo/node-builtin-import -- asks the real test commands and runs the real Check script.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { splitTests } from "../check-changed.ts";
import { shardedTestFiles } from "../lib/sharded-tests.ts";
import { mergedFiles, SPLIT_TEST_JOBS, splitJobTests } from "./split-test-jobs.ts";

const root = NodePath.resolve(import.meta.dirname, "../..");
const workflow = (name: string) =>
  NodeFS.readFileSync(NodePath.join(root, ".github/workflows", name), "utf8");
const ci = workflow("ci.yml");
const job = (name: string) => {
  const [, body] = ci.split(`\n  ${name}:\n`);
  return body?.split(/\n {2}(?=\S)/)[0] ?? "";
};
const step = (name: string, holds: string) =>
  job(name)
    .split(/\n {6}- /)
    .find((text) => `${text}\n`.includes(holds)) ?? "";
const conditions = (text: string) => text.match(/^(?: {8})?if:.*$/gm) ?? [];
const everything = { test: true, test_packages: "", test_web: true, test_server: true };

const tracked = NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
})
  .split("\0")
  .filter((file) => /\.(?:test|spec|story)\.[cm]?[jt]sx?$/.test(file))
  .filter((file) => !file.startsWith(".repos/"));

const shardsOf = (name: string) => {
  const matrix = /\n {6}matrix:\n {8}shard: \[([\d, ]+)\].*\n {4}\S/.exec(job(name));
  return matrix?.[1]?.split(", ").map(Number) ?? [];
};
const split = await splitJobTests(everything, root);

describe("tests that lint leaves to the split jobs", () => {
  it("runs every test file in a split job or in lint", () => {
    const { vitestTests, nodeTests } = splitTests(tracked, "linux");
    const unowned = ["apps/docs/src/new.test.ts", "apps/web/test/new.test.ts"];
    const lint = [...vitestTests, ...unowned].filter((file) => !split.has(file));

    expect(lint).toEqual(expect.arrayContaining(unowned));
    expect(lint.length + split.size).toBe(vitestTests.length + unowned.length);
    expect(nodeTests.filter((file) => split.has(file))).toEqual([]);
  });

  it("lists the files that the server shards run", async () => {
    const shards = shardsOf("test_server");
    const server = new Set<string>();
    for (const shard of shards) {
      const files = await shardedTestFiles(
        NodePath.join(root, "apps/server"),
        `${shard}/${shards.length}`,
      );
      for (const file of files) {
        server.add(NodePath.relative(root, file).replaceAll("\\", "/"));
      }
    }
    expect([...split].filter((file) => file.startsWith("apps/server/")).sort()).toEqual(
      [...server].sort(),
    );
  });

  it("keeps the tests of a package that no split job runs for this change", async () => {
    const ssh = await splitJobTests(
      { test: true, test_packages: "@t3tools/ssh", test_web: false, test_server: false },
      root,
    );
    expect([...ssh].sort()).toEqual(
      tracked.filter((file) => file.startsWith("packages/ssh/")).sort(),
    );
  });

  it("asks for the packages that the split jobs test", () => {
    expect(job("test")).toContain(
      "filters=(--filter '!t3' --filter '!@t3tools/monorepo' --filter '!@t3tools/web')",
    );
    expect(job("test")).toMatch(/vp run --parallel .*"\$\{filters\[@\]\}" test /);
    const shard = "--shard ${{ matrix.shard }}/${{ strategy.job-total }}";
    expect(job("test_web")).toContain(`run: vp run --filter @t3tools/web test ${shard}\n`);
    expect(job("test_server")).toContain(`vp run test:cached -- ${shard} `);
    expect(job("test_server")).toMatch(/ --verify-hits 1 apps\/server\n/);
    for (const name of ["test_web", "test_server"]) {
      const shards = shardsOf(name);
      expect(shards.length).toBeGreaterThan(0);
      expect(shards).toEqual(shards.map((_, index) => index + 1));
    }
    expect(job("test")).toContain("set -o pipefail");
    expect(SPLIT_TEST_JOBS.map((name) => conditions(step(name, "name: Test\n")))).toEqual([
      [],
      [],
      ["        if: steps.changes.outputs.test_server != 'false'"],
    ]);
    for (const name of SPLIT_TEST_JOBS) expect(job(name)).not.toContain("continue-on-error");
  });

  it("leaves tests out only on the events that start the split jobs", () => {
    expect(ci).toMatch(/^on:\n {2}pull_request:\n {2}push:\n/m);
    const defaults = `contains(fromJSON('["opened","synchronize","reopened"]'), github.event.action)`;
    expect(workflow("nuko-ci.yml").match(/NUKO_SPLIT_TEST_JOBS: .*/g)).toEqual([
      `NUKO_SPLIT_TEST_JOBS: \${{ ${defaults} && '1' || '0' }}`,
    ]);
  });

  it("reads the change as ci.yml does, whatever happened to the base branch since", async () => {
    const action = NodePath.join(root, ".github/actions/ci-changes/action.yml");
    const detect = NodeFS.readFileSync(action, "utf8");
    expect(detect).toContain("base=HEAD^1\n          mode=()\n");
    expect(detect).toContain('git diff --name-only --no-renames -z "$base" HEAD');

    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "split-test-jobs-"));
    try {
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
          { cwd: repo },
        );
      const commit = (file: string) => {
        NodeFS.writeFileSync(NodePath.join(repo, file), file);
        git("add", ".");
        git("commit", "-qm", file);
      };
      git("init", "-qb", "main");
      commit("main.ts");
      expect(await mergedFiles(repo)).toBeUndefined();
      git("checkout", "-qb", "base");
      commit("web.ts");
      git("checkout", "-qb", "change");
      commit("ssh.ts");
      git("checkout", "-q", "--detach", "base");
      git("merge", "-q", "--no-ff", "-m", "merge", "change");
      git("branch", "-f", "base", "main");
      expect(await mergedFiles(repo)).toEqual(["ssh.ts"]);
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("fails Check when a split job did not pass", () => {
    const check = job("check");
    expect(check).toContain("name: Check\n    if: ${{ always() }}\n");
    expect(check).not.toContain("continue-on-error");
    const needs = /needs:\s*\[([^\]]*)\]/.exec(check)?.[1]?.match(/\w+/g) ?? [];
    expect(needs).toEqual(expect.arrayContaining([...SPLIT_TEST_JOBS]));

    const enforce = `${step("check", "RESULTS: ${{ toJSON(needs) }}\n")}\n`;
    expect(conditions(enforce)).toEqual([]);
    const script = /\n {8}run: \|\n((?: {10}.*\n)+)/.exec(enforce);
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
