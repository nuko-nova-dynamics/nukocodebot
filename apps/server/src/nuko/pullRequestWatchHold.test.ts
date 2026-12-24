import type { PullRequestCheck, PullRequestComment } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import { assert, describe, it } from "@effect/vitest";

import { evaluatePullRequestWatch } from "../orchestration-v2/pullRequestWatch.ts";
import { holdPassUntilAllFinished, isPullRequestPassHoldDue } from "./pullRequestWatchHold.ts";

const STARTED = "2026-10-02T12:00:00.000Z";
const HEAD = "a".repeat(40);
const minute = (count: number) => Date.parse(STARTED) + count * 60_000;

const required = (status: PullRequestCheck["status"]): PullRequestCheck => ({
  name: "lint",
  status,
  description: null,
  url: null,
  required: true,
});
const optional = (status: PullRequestCheck["status"]): PullRequestCheck => ({
  name: "server tests",
  status,
  description: null,
  url: null,
});

const codexReview = (status: "running" | "completed", commit = HEAD): PullRequestComment => ({
  id: "codex-summary",
  kind: "issue-comment",
  author: { login: "chatgpt-codex-connector[bot]", name: null, avatarUrl: null },
  body: `<!-- codex-pull-request-review-summary -->
<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${commit}","has_any_findings":${status === "completed" ? "false" : "null"},"has_unresolved_findings":null,"status":"${status}"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->

<summary><strong>Codex Review Summary</strong>: ${status === "running" ? "🔄 Running" : "✅ Completed"}</summary>`,
  createdAt: "2026-10-02T12:00:30.000Z",
  url: "https://github.com/o/r/pull/1#codex",
  path: null,
  reviewState: null,
});
const finding: PullRequestComment = {
  ...codexReview("completed"),
  id: "codex-finding",
  kind: "review-comment",
  body: "![P1 Badge] This loses a message.",
  createdAt: "2026-10-02T12:05:00.000Z",
  path: "src/index.ts",
};

const watching = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  ...overrides,
});

const watcher = (initial = watching()) => {
  let watch = initial;
  return {
    read: (
      at: number,
      checks: ReadonlyArray<PullRequestCheck>,
      remarks: ReadonlyArray<PullRequestComment> | null = null,
      headSha = HEAD,
    ) => {
      const evaluated = evaluatePullRequestWatch(
        watch,
        {
          capabilities: {
            diff: true,
            comment: true,
            actions: [],
            mergeMethods: [],
            search: false,
            review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
            reviewers: { request: false, listCandidates: false },
            checksAlwaysReport: true,
          },
          headSha,
          checks,
          mergeability: "mergeable",
          viewer: "agent-user",
          author: { login: "agent-user", name: null, avatarUrl: null },
        },
        remarks,
        minute(at),
      );
      const report = holdPassUntilAllFinished(watch, evaluated, checks, remarks, minute(at));
      watch = report.next;
      return report.changes.map((change) => change.kind);
    },
    waits: () => watch.checksPending === true,
    isDue: (at: number) => isPullRequestPassHoldDue(watch, minute(at)),
  };
};

describe("one wake for a watched pull request", () => {
  it("waits for the other checks after the required ones passed", () => {
    const pullRequest = watcher();
    assert.deepEqual(pullRequest.read(1, [required("success"), optional("pending")]), []);
    assert.isTrue(pullRequest.waits());
    assert.deepEqual(pullRequest.read(3, [required("success"), optional("pending")]), []);
    assert.deepEqual(pullRequest.read(6, [required("success"), optional("success")]), [
      "checks-passed",
    ]);
    assert.isFalse(pullRequest.waits());
    assert.deepEqual(pullRequest.read(8, [required("success"), optional("success")]), []);
  });

  it("waits for a Codex review that runs on the same commit", () => {
    const pullRequest = watcher();
    const green = [required("success"), optional("success")];
    assert.deepEqual(pullRequest.read(1, green, [codexReview("running")]), []);
    assert.isTrue(pullRequest.waits());
    assert.deepEqual(pullRequest.read(3, green), []);
    assert.deepEqual(pullRequest.read(6, green, [codexReview("completed")]), ["checks-passed"]);
    assert.isFalse(pullRequest.waits());
  });

  it("tells a worker that starts to watch a green pull request when its review ends", () => {
    const pullRequest = watcher(watching({ awaitingBaseline: "all" }));
    const green = [required("success"), optional("success")];
    assert.deepEqual(pullRequest.read(1, green, [codexReview("running")]), []);
    assert.deepEqual(pullRequest.read(6, green, [codexReview("completed")]), ["checks-passed"]);
  });

  it("does not wait for a review of an older commit", () => {
    const pullRequest = watcher();
    const old = codexReview("running", "b".repeat(40));
    assert.deepEqual(pullRequest.read(1, [required("success")], [old]), ["checks-passed"]);
  });

  it("reports a failure and a review with findings at once", () => {
    const failing = watcher();
    failing.read(1, [required("success"), optional("pending")], [codexReview("running")]);
    assert.deepEqual(failing.read(2, [required("success"), optional("failure")]), [
      "checks-failed",
    ]);

    const reviewed = watcher();
    reviewed.read(1, [required("success"), optional("pending")], [codexReview("running")]);
    assert.deepEqual(
      reviewed.read(
        5,
        [required("success"), optional("pending")],
        [codexReview("completed"), finding],
      ),
      ["remarks"],
    );
    assert.deepEqual(reviewed.read(6, [required("success"), optional("success")]), [
      "checks-passed",
    ]);
  });

  it("stops waiting for a review or a check that never ends", () => {
    const pullRequest = watcher();
    const checks = [required("success"), optional("pending")];
    assert.deepEqual(pullRequest.read(1, checks, [codexReview("running")]), []);
    assert.isFalse(pullRequest.isDue(15));
    assert.deepEqual(pullRequest.read(15, checks), []);
    assert.isTrue(pullRequest.isDue(16));
    assert.deepEqual(pullRequest.read(16, checks), ["checks-passed"]);
    assert.deepEqual(pullRequest.read(18, checks), []);
    const finished = [required("success"), optional("success")];
    assert.deepEqual(pullRequest.read(40, finished, [codexReview("completed")]), ["checks-passed"]);
  });

  it("also stops waiting when the watch began while an optional check already ran", () => {
    const pullRequest = watcher(watching({ awaitingBaseline: "all" }));
    const checks = [required("success"), optional("pending")];
    assert.deepEqual(pullRequest.read(1, checks), []);
    assert.deepEqual(pullRequest.read(16, checks), ["checks-passed"]);
  });

  it("waits for a review that a failed comments read hid at first", () => {
    const pullRequest = watcher(watching({ awaitingBaseline: "all" }));
    const green = [required("success"), optional("success")];
    assert.deepEqual(pullRequest.read(1, green, null), []);
    assert.deepEqual(pullRequest.read(3, green, [codexReview("running")]), []);
    assert.deepEqual(pullRequest.read(6, green, [codexReview("completed")]), ["checks-passed"]);
  });

  it("does not report a held pass while a required check runs again", () => {
    const pullRequest = watcher();
    pullRequest.read(1, [required("success"), optional("pending")]);
    assert.deepEqual(pullRequest.read(3, [required("pending"), optional("pending")]), []);
    assert.deepEqual(pullRequest.read(30, [required("pending"), optional("success")]), []);
    assert.deepEqual(pullRequest.read(32, [required("success"), optional("success")]), [
      "checks-passed",
    ]);
  });

  it("still reports the end of all checks after a held required check failed", () => {
    const pullRequest = watcher();
    pullRequest.read(1, [required("success"), optional("pending")]);
    assert.deepEqual(pullRequest.read(3, [required("failure"), optional("pending")]), [
      "checks-failed",
    ]);
    assert.deepEqual(pullRequest.read(6, [required("failure"), optional("success")]), [
      "checks-finished",
    ]);
  });

  it("tells a worker that asked for a review after the pass when that review ends", () => {
    const pullRequest = watcher();
    const green = [required("success")];
    assert.deepEqual(pullRequest.read(1, green, []), ["checks-passed"]);
    assert.deepEqual(pullRequest.read(5, green, [codexReview("running")]), []);
    assert.isTrue(pullRequest.waits());
    assert.deepEqual(pullRequest.read(9, green, [codexReview("completed")]), ["checks-passed"]);
    assert.deepEqual(pullRequest.read(11, green, [codexReview("completed")]), []);
  });

  it("forgets the held pass when a push replaces the commit", () => {
    const pullRequest = watcher();
    pullRequest.read(1, [required("success"), optional("pending")]);
    const pushed = "c".repeat(40);
    assert.deepEqual(pullRequest.read(3, [required("pending")], null, pushed), []);
    assert.deepEqual(pullRequest.read(5, [required("success")], null, pushed), ["checks-passed"]);
  });
});
