import type {
  PullRequestCheck,
  PullRequestComment,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { evaluatePullRequestWatch } from "../orchestration-v2/pullRequestWatch.ts";
import { withoutOutdatedBotFindings } from "./pullRequestWatchRemarks.ts";

const STARTED = "2026-12-16T12:00:00.000Z";
const AT = "2026-12-16T12:05:00.000Z";
const HEAD = "bbbbbbbbbb";

const watch: ThreadPullRequestWatch = {
  startedAt: STARTED,
  headSha: HEAD,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  checksPending: true,
};

const check = (status: PullRequestCheck["status"]): PullRequestCheck => ({
  name: "test",
  status,
  description: null,
  url: "https://github.com/o/r/actions/runs/1/job/2",
  required: true,
});

const evaluate = (
  remarks: ReadonlyArray<PullRequestComment>,
  checks: ReadonlyArray<PullRequestCheck> = [check("pending")],
) =>
  evaluatePullRequestWatch(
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
      headSha: HEAD,
      checks,
      mergeability: "mergeable",
      viewer: "agent-user",
      author: { login: "agent-user", name: null, avatarUrl: null },
    },
    remarks,
    Date.parse(AT),
  ).changes;

const remark = (
  login: string,
  overrides: Partial<PullRequestComment> = {},
  isBot = login.endsWith("[bot]"),
): PullRequestComment => ({
  id: `${login}-${overrides.kind ?? "issue-comment"}`,
  kind: "issue-comment",
  author: { login, name: null, avatarUrl: null, ...(isBot && { isBot: true }) },
  body: "Tests: 4,210 passed.",
  createdAt: AT,
  url: null,
  path: null,
  reviewState: null,
  ...overrides,
});

describe("pull request watch wakes", () => {
  it("does not wake for github-actions comments", () => {
    assert.deepEqual(evaluate([remark("github-actions[bot]")]), []);
    assert.deepEqual(evaluate([remark("github-actions", {}, true)]), []);
  });

  it("does not wake for a bot review summary with no findings", () => {
    const summary = remark(
      "chatgpt-codex-connector",
      {
        body: "<!-- codex-pull-request-review-summary -->\nCodex Review Summary: ✅ Completed",
      },
      true,
    );
    const review = remark(
      "chatgpt-codex-connector",
      {
        kind: "review",
        body: "Codex Review: Didn't find any major issues. Delightful!",
        reviewState: "COMMENTED",
      },
      true,
    );
    const approval = remark("coderabbitai[bot]", { kind: "review", reviewState: "APPROVED" });
    assert.deepEqual(evaluate([summary, review, approval]), []);
  });

  it("wakes for a bot review's inline finding or requested changes", () => {
    const finding = remark(
      "chatgpt-codex-connector",
      {
        kind: "review-comment",
        path: "src/index.ts",
        body: "P1: this drops the last page.",
      },
      true,
    );
    const changes = remark("coderabbitai[bot]", {
      kind: "review",
      reviewState: "CHANGES_REQUESTED",
    });
    assert.deepEqual(evaluate([finding, changes]), [
      { kind: "remarks", remarks: [finding, changes] },
    ]);
  });

  it("wakes for a human comment", () => {
    const comment = remark("judiazm", { body: "Looks good." });
    assert.deepEqual(evaluate([comment]), [{ kind: "remarks", remarks: [comment] }]);
  });

  it("wakes for a check failing on the current head", () => {
    const failed = check("failure");
    assert.deepEqual(evaluate([remark("github-actions[bot]")], [failed]), [
      { kind: "checks-failed", failed: [failed] },
    ]);
  });

  it("drops bot findings in outdated threads and keeps human replies there", () => {
    const finding = remark("chatgpt-codex-connector", { kind: "review-comment" }, true);
    const reply = remark("judiazm", { kind: "review-comment" });
    const current = remark("coderabbitai[bot]", { id: "current", kind: "review-comment" });
    const thread = (id: string, isOutdated: boolean, ids: ReadonlyArray<string>) => ({
      id,
      isOutdated,
      comments: ids.map((comment) => ({ ...finding, id: comment })),
    });
    assert.deepEqual(
      withoutOutdatedBotFindings(
        [finding, reply, current],
        [thread("old", true, [finding.id]), thread("new", false, ["current"])],
        new Map([["old", { comments: [{ id: reply.id }] }]]),
      ),
      [reply, current],
    );
  });
});
