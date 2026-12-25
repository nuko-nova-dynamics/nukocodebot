// oxlint-disable effecttsgo/node-builtin-import -- Tests of standalone maintenance tooling.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { checkState, newestPassed, reportRedCatchUp } from "./acceptance.ts";
import { git } from "./maintenance.ts";

const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-newest-passed-"));
afterAll(() => NodeFS.rmSync(repo, { recursive: true, force: true }));

const commit = (message: string) => {
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", message);
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  return git(repo, "rev-parse", "HEAD");
};
git(repo, "init", "-q");
NodeFS.mkdirSync(NodePath.join(repo, ".github"));
NodeFS.writeFileSync(
  NodePath.join(repo, ".github/nuko-merge.json"),
  JSON.stringify({ requiredStatuses: ["nuko/regression-suite", "Check"] }),
);
git(repo, "add", ".");
const installed = commit("97e1ff8099");
const green = commit("23045fbb53");
const red = commit("9a3fa200ba");
const running = commit("8cb4bf85c5");

const checks = (check: string | null, suite: string | null) => [
  { name: "Check", conclusion: check, startedAt: "2026-12-24T21:28:00Z" },
  { name: "nuko/regression-suite", conclusion: suite, startedAt: "2026-12-24T21:17:00Z" },
];
const today = new Map([
  [green, checks("SUCCESS", "SUCCESS")],
  [red, checks("FAILURE", "SUCCESS")],
  [running, checks(null, "SUCCESS")],
]);
const read = (_: string, commits: ReadonlyArray<string>) =>
  commits.map((sha) => today.get(sha) ?? []);

describe("the newest Nuko main whose checks passed", () => {
  it("skips a failed and a running commit, as on Dec 24 2026", () => {
    expect(newestPassed(repo, installed, read)).toEqual({
      commit: green,
      reason: `${running.slice(0, 10)}: Check waiting; ${red.slice(0, 10)}: Check failed`,
    });
  });

  it("never goes back to a commit without what a person installed by hand", () => {
    git(repo, "checkout", "-q", "-b", "merged-later", green);
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "x");
    const byHand = git(repo, "rev-parse", "HEAD");
    const merged = new Map([...today, [running, checks("SUCCESS", "SUCCESS")]]);
    const all = (_: string, commits: ReadonlyArray<string>) =>
      commits.map((sha) => merged.get(sha) ?? []);
    expect(newestPassed(repo, byHand, all).commit).toBeUndefined();
    expect(newestPassed(repo, green, all).commit).toBe(running);
  });

  it("installs nothing when nothing newer passed, or when GitHub can't be read", () => {
    expect(newestPassed(repo, green, read).commit).toBeUndefined();
    const unreadable = newestPassed(repo, installed, () => {
      throw new Error("API rate limit exceeded");
    });
    expect(unreadable).toEqual({
      reason: "GitHub's check results could not be read, so this waits for the next run.",
    });
  });

  it("counts the latest run of a check that ran twice", () => {
    const first = { name: "Check", conclusion: "FAILURE", startedAt: "2026-12-24T21:00:00Z" };
    const second = { name: "Check", conclusion: "SUCCESS", startedAt: "2026-12-24T21:30:00Z" };
    expect(checkState([second, first], "Check")).toBe("passed");
    expect(checkState([first, { ...second, conclusion: null }], "Check")).toBe("waiting");
  });
});

describe("GitHub's result for the published catch-up", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-red-catch-up-"));
  afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const queue = NodePath.join(root, "maintenance-failures");
  const publish = (sha: string) => {
    const upstream = { main: "c".repeat(40) };
    const record = { commit: sha, night: "2026-12-25", upstream };
    NodeFS.mkdirSync(NodePath.join(root, "catch-up"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "catch-up", "accepted.json"), JSON.stringify(record));
  };
  const notices = () =>
    NodeFS.existsSync(queue)
      ? NodeFS.readdirSync(queue).map((file) => {
          const notice = JSON.parse(NodeFS.readFileSync(NodePath.join(queue, file), "utf8")) as {
            commit: string;
            reason: string;
          };
          return [notice.commit, notice.reason];
        })
      : [];
  const results = new Map<string, string | null>();
  beforeEach(() => {
    results.clear();
    NodeFS.rmSync(root, { recursive: true, force: true });
  });
  const report = () =>
    reportRedCatchUp(
      root,
      repo,
      { at: "2026-12-25T06:40:00Z", logPath: "update.log" },
      (_, commits) =>
        commits.map((sha) => {
          const check = results.get(sha) ?? null;
          return [
            ...checks(check, "SUCCESS"),
            { name: "Test Web 2", conclusion: check, startedAt: "2026-12-25T06:30:00Z" },
            { name: "Rust", conclusion: "SKIPPED", startedAt: "2026-12-25T06:30:00Z" },
          ];
        }),
    );

  it("waits for the result, then names the failed jobs once", () => {
    report();
    expect(notices()).toEqual([]);
    publish(green);
    report();
    expect(notices()).toEqual([]);
    results.set(green, "FAILURE");
    report();
    report();
    expect(notices()).toEqual([[green, "Check, Test Web 2"]]);
  });

  it("still reports a commit whose result comes after the next one was published", () => {
    publish(red);
    report();
    publish(running);
    results.set(running, "SUCCESS");
    report();
    expect(notices()).toEqual([]);
    results.set(red, "FAILURE");
    report();
    report();
    expect(notices()).toEqual([[red, "Check, Test Web 2"]]);
  });
});
