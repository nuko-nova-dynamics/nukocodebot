// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral git fixtures for the regression guard.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { compareSnapshots, resolvePrBody, runGuard, type Snapshot } from "./regression-guard.ts";
import { extractTests, parseWaivers } from "./regression-tests.ts";

const FILE = "apps/server/src/nuko/regression/bots/relay.regression.test.ts";
const test = (title: string, modifier = "") => `
// Regression for ${title.split(" ")[0]}: https://github.com/nuko-nova-dynamics/nukocodebot/pull/1
it${modifier}("${title}", () => {
  expect(1).toBe(1);
});
`;
const snapshot = (files: Record<string, ReadonlyArray<string>>): Snapshot =>
  new Map(Object.entries(files).map(([file, tests]) => [file, tests.join("")]));
const base = snapshot({ [FILE]: [test("#563 keeps the card"), test("#570 relays the answer")] });
const noWaivers = new Map<string, string>();

describe("regression guard", () => {
  it("fails when a test is deleted", () => {
    const head = snapshot({ [FILE]: [test("#570 relays the answer")] });
    const result = compareSnapshots(base, head, noWaivers);
    expect(result.violations).toEqual([
      {
        kind: "removed",
        tag: "#563",
        file: FILE,
        title: "#563 keeps the card",
        fileDeleted: false,
      },
    ]);
  });

  it("passes the same deletion when the PR body waives its tag", () => {
    const head = snapshot({ [FILE]: [test("#570 relays the answer")] });
    const waivers = parseWaivers("Fixes a flake.\nRegression-waiver: #563 superseded by #600\n");
    const result = compareSnapshots(base, head, waivers);
    expect(result.violations).toEqual([]);
    expect(result.waived.map((violation) => violation.tag)).toEqual(["#563"]);
  });

  it("ignores a waiver line without a reason", () => {
    expect(parseWaivers("Regression-waiver: #563").size).toBe(0);
  });

  it("passes a renamed file and a reworded title under the same tag", () => {
    const head = snapshot({
      "apps/server/src/nuko/regression/bots/moved.regression.test.ts": [
        test("#563 still keeps the approval card"),
        test("#570 relays the answer"),
      ],
    });
    expect(compareSnapshots(base, head, noWaivers).violations).toEqual([]);
  });

  it("fails a test renamed away from its tag and marks a deleted file", () => {
    const head = snapshot({
      "other.regression.test.ts": [test("#570 relays the answer"), test("#999 keeps the card")],
    });
    const result = compareSnapshots(base, head, noWaivers);
    expect(result.violations).toEqual([
      { kind: "removed", tag: "#563", file: FILE, title: "#563 keeps the card", fileDeleted: true },
    ]);
  });

  it("fails a newly skipped test and a new suppression of the lint rule", () => {
    const head = snapshot({
      [FILE]: [
        test("#563 keeps the card", ".skip"),
        "// oxlint-disable-next-line t3code/regression-test-conventions -- #570 flaky\n",
        test("#570 relays the answer"),
      ],
    });
    const kinds = compareSnapshots(base, head, noWaivers).violations.map(
      (v) => `${v.kind} ${v.tag}`,
    );
    expect(kinds).toEqual(["disabled #563", "suppressed #570"]);
  });

  it("never waives a skip, since the suite fails on skipped tests", () => {
    const head = snapshot({
      [FILE]: [test("#563 keeps the card", ".skip"), test("#570 relays the answer")],
    });
    const waivers = parseWaivers("Regression-waiver: #563 flaky on the box");
    expect(compareSnapshots(base, head, waivers).violations.map((v) => v.kind)).toEqual([
      "disabled",
    ]);
  });

  it("reports an existing skip or suppression only on the change that adds it", () => {
    const skipped = snapshot({
      [FILE]: [
        test("#563 keeps the card", ".skip"),
        "// oxlint-disable-next-line t3code/regression-test-conventions -- #570 flaky\n",
        test("#570 relays the answer"),
      ],
    });
    expect(compareSnapshots(skipped, skipped, noWaivers).violations).toEqual([]);
  });

  it("fails a test that was commented out", () => {
    const head = snapshot({
      [FILE]: [
        test("#563 keeps the card").replaceAll("\n", "\n// "),
        test("#570 relays the answer"),
      ],
    });
    const kinds = compareSnapshots(base, head, noWaivers).violations.map(
      (v) => `${v.kind} ${v.tag}`,
    );
    expect(kinds).toEqual(["removed #563"]);
  });

  it("ignores tests commented out after a JSX closing tag or a non-null division", () => {
    const source = [
      'const el = <div>a</div>; // it("#1 after jsx", () => {});',
      'const half = value! / 2; // it("#3 after non-null", () => {});',
      'const url = "https://example.com"; const re = /it\\("#5 in a regex"/;',
      'it("#4 real", () => { expect(1).toBe(1); });',
    ].join("\n");
    expect(extractTests(source).map((t) => t.title)).toEqual(["#4 real"]);
  });

  it("matches a commit waiver by SHA prefix", () => {
    const sha = snapshot({ [FILE]: [test("a1b2c3d4 keeps the card")] });
    const waivers = parseWaivers("Regression-waiver: a1b2c3d4e5f6 reverted upstream");
    expect(compareSnapshots(sha, snapshot({}), waivers).violations).toEqual([]);
  });

  it("reads the PR body from the file, then NUKO_PR_BODY, then gh pr view", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-guard-body-"));
    const file = NodePath.join(dir, "body.md");
    NodeFS.writeFileSync(file, "from file");
    const gh = () => "from gh";
    expect(resolvePrBody({ bodyFile: file, env: { NUKO_PR_BODY: "env" }, ghPrView: gh }).body).toBe(
      "from file",
    );
    expect(
      resolvePrBody({ bodyFile: undefined, env: { NUKO_PR_BODY: "" }, ghPrView: gh }).body,
    ).toBe("");
    expect(resolvePrBody({ bodyFile: undefined, env: {}, ghPrView: gh }).body).toBe("from gh");
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
});

describe("regression guard on a git checkout", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-guard-")),
  );
  afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
        ),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });

  it("compares the merge base with the working tree, deletions and renames included", () => {
    git("init", "-q", "-b", "main");
    NodeFS.mkdirSync(NodePath.join(root, "a"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "a/one.regression.test.ts"),
      test("#563 keeps the card"),
    );
    NodeFS.writeFileSync(NodePath.join(root, "a/two.regression.test.ts"), test("#570 relays"));
    git("add", ".");
    git("commit", "-q", "-m", "base");
    git("switch", "-q", "-c", "feature");
    git("mv", "a/one.regression.test.ts", "a/renamed.regression.test.ts");
    git("rm", "-q", "a/two.regression.test.ts");

    const failed = runGuard(root, ["--base", "main"], { NUKO_PR_BODY: "" });
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain("#570 removed or renamed away from its tag");
    expect(failed.output).toContain("a/two.regression.test.ts, file deleted");
    expect(failed.output).toContain(
      "allowed by this PR body line: Regression-waiver: #570 <reason>",
    );
    expect(failed.output).not.toContain("#563 removed");

    const waived = runGuard(root, ["--base", "main"], {
      NUKO_PR_BODY: "Regression-waiver: #570 the relay moved to the bot server",
    });
    expect(waived.ok).toBe(true);
  });
});
