// oxlint-disable effecttsgo/node-builtin-import -- Creates an ephemeral git fixture for the status check.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  emptySummary,
  formatSummary,
  parseArgs,
  parsePrView,
  postStatusMismatch,
  waiverBody,
  statusArgs,
  summarize,
  type VitestReport,
} from "./regression-suite.ts";
import { reportProblem } from "./regression-check.ts";

const root = "/repo";
const report = (
  tests: ReadonlyArray<{ title: string; status: string }>,
  suite: { status?: string; message?: string } = {},
): VitestReport => ({
  testResults: [
    {
      name: `${root}/apps/server/src/nuko/regression/bots/relay.regression.test.ts`,
      status: suite.status ?? (tests.some((t) => t.status === "failed") ? "failed" : "passed"),
      ...(suite.message ? { message: suite.message } : {}),
      assertionResults: tests.map((test) => ({ ...test, fullName: `relay ${test.title}` })),
    },
  ],
});

describe("regression suite runner", () => {
  it("counts passed tests and names known failures", () => {
    const summary = summarize(
      report([
        { title: "#563 keeps the card", status: "passed" },
        { title: "#580 known failure: drops the message", status: "passed" },
      ]),
      { root, files: 1, exitCode: 0 },
    );
    expect(summary).toMatchObject({ ok: true, passed: 1, failed: 0, knownFailures: 1 });
    expect(formatSummary(summary)).toContain(
      "apps/server/src/nuko/regression/bots/relay.regression.test.ts > relay #580 known failure: drops the message",
    );
  });

  it("fails on a failed test, including a known failure whose bug was fixed", () => {
    const summary = summarize(
      report([{ title: "#580 known failure: drops the message", status: "failed" }]),
      { root, files: 1, exitCode: 1 },
    );
    expect(summary).toMatchObject({ ok: false, failed: 1, knownFailures: 0 });
  });

  it("fails on skipped tests and on a file that errors outside a test", () => {
    expect(
      summarize(report([{ title: "#1 x", status: "skipped" }]), { root, files: 1, exitCode: 0 }).ok,
    ).toBe(false);
    const broken = summarize(report([], { status: "failed", message: "Cannot find module x" }), {
      root,
      files: 1,
      exitCode: 1,
    });
    expect(broken.fileErrors).toEqual([
      "apps/server/src/nuko/regression/bots/relay.regression.test.ts: Cannot find module x",
    ]);
  });

  it("fails when Vitest reports fewer files than were found", () => {
    expect(
      summarize(report([{ title: "#1 x", status: "passed" }]), { root, files: 2, exitCode: 0 })
        .reason,
    ).toBe("Vitest reported 1 of 2 regression files");
  });

  it("treats an empty suite as a failure status", () => {
    const args = statusArgs(
      "68732591b7",
      emptySummary("No tracked *.regression.test.ts files"),
      "nuko-nova-dynamics/nukocodebot",
    );
    expect(args).toContain("state=failure");
    expect(args).toContain("context=nuko/regression-suite");
    expect(args).toContain("repos/nuko-nova-dynamics/nukocodebot/statuses/68732591b7");
    expect(() => statusArgs("main; rm -rf /", emptySummary("x"), "a/b")).toThrow(/commit SHA/);
  });

  it("writes a report the catch-up accepts when every file ran and passed", () => {
    const summary = summarize(report([{ title: "#570 relays", status: "passed" }]), {
      root,
      files: 1,
      exitCode: 0,
    });
    const file = "apps/server/src/nuko/regression/bots/relay.regression.test.ts";
    expect(reportProblem(JSON.parse(JSON.stringify(summary)), [file])).toBeUndefined();
    expect(reportProblem(summary, [file, "other.regression.test.ts"])).toMatch(/did not run/);
  });

  it("takes waivers only from the PR in this repository whose head is the commit", () => {
    const sha = "a".repeat(40);
    const pr = (url: string, head = sha) => ({
      url,
      headRefOid: head,
      body: "Regression-waiver: #1 x",
    });
    const ours = "https://github.com/nuko-nova-dynamics/nukocodebot/pull/7";
    const fork = "https://github.com/someone/nuko/pull/7";
    const repository = "nuko-nova-dynamics/nukocodebot";
    const check = (view: ReturnType<typeof pr> | undefined, explicit: boolean) =>
      waiverBody({ view, repository, sha, explicit });
    expect(check(pr(ours), true)).toEqual({ body: "Regression-waiver: #1 x" });
    expect(check(pr(fork), true)).toMatchObject({ refuse: expect.stringMatching(/not a PR in/) });
    expect(check(pr(fork), false)).toEqual({ body: "" });
    expect(check(pr(ours, "b".repeat(40)), true)).toMatchObject({
      refuse: expect.stringMatching(/is at b+, not a+/),
    });
    expect(check(pr(ours, "b".repeat(40)), false)).toEqual({ body: "" });
    expect(check(undefined, true)).toEqual({ refuse: "the PR could not be read" });
    expect(check(undefined, false)).toEqual({ body: "" });
  });

  it("posts to the named repository on github.com, takes only PR numbers or URLs, and needs every field", () => {
    const args = statusArgs("a".repeat(40), emptySummary("x"), "nuko-nova-dynamics/nukocodebot");
    expect(args.slice(0, 6)).toEqual([
      "api",
      "--hostname",
      "github.com",
      "--method",
      "POST",
      `repos/nuko-nova-dynamics/nukocodebot/statuses/${"a".repeat(40)}`,
    ]);
    expect(() => parseArgs(["--pr", "--jq=keys"])).toThrow(/PR number or a github.com PR URL/);
    expect(parseArgs(["--pr", "https://github.com/nuko-nova-dynamics/nukocodebot/pull/7"]).pr).toBe(
      "https://github.com/nuko-nova-dynamics/nukocodebot/pull/7",
    );
    expect(parsePrView("{}")).toBeUndefined();
    expect(parsePrView("not json")).toBeUndefined();
    expect(parsePrView('{"url":"u","headRefOid":"h","body":"b"}')).toEqual({
      url: "u",
      headRefOid: "h",
      body: "b",
    });
  });

  it("posts a status only from a clean checkout of exactly that commit", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-regression-status-"));
    try {
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
      git("init", "-q");
      NodeFS.writeFileSync(NodePath.join(dir, "a.txt"), "a");
      git("add", "a.txt");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
      const head = git("rev-parse", "HEAD");
      expect(postStatusMismatch(dir, head)).toBeUndefined();
      expect(postStatusMismatch(dir, head.slice(0, 12))).toMatch(/full 40-character/);
      expect(postStatusMismatch(dir, "0".repeat(40))).toMatch(/not 0{40}/);
      NodeFS.writeFileSync(NodePath.join(dir, "b.txt"), "untracked");
      expect(postStatusMismatch(dir, head)).toMatch(/uncommitted or untracked/);
      git("config", "status.showUntrackedFiles", "no");
      expect(postStatusMismatch(dir, head)).toMatch(/uncommitted or untracked/);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
