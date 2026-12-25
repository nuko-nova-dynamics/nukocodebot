import type { PullRequestCheck, PullRequestComment } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import { assert, describe, it } from "@effect/vitest";

import { evaluatePullRequestWatch } from "../orchestration-v2/pullRequestWatch.ts";
import coderabbitOutsideDiffReview from "./fixtures/coderabbitOutsideDiffReview.json" with { type: "json" };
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

  it("wakes for findings posted in a bot review body", () => {
    const outsideDiff = remark(coderabbitOutsideDiffReview.login, {
      id: "coderabbit-outside-diff",
      kind: "review",
      body: coderabbitOutsideDiffReview.body,
      reviewState: coderabbitOutsideDiffReview.state,
    });
    const codexFindings = remark(
      "chatgpt-codex-connector",
      {
        id: "codex-findings",
        kind: "review",
        reviewState: "COMMENTED",
        body: [
          "### 💡 Codex Review",
          "",
          "Some findings are outside the diff:",
          "",
          "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Keep the last page** in `src/pager.ts:42`",
          "",
          "**<sub><sub>![P2 Badge](https://img.shields.io/badge/P2-yellow?style=flat)</sub></sub>  Close the stream on error** in `src/stream.ts:7`",
        ].join("\n"),
      },
      true,
    );
    const counted = remark("coderabbitai[bot]", {
      id: "coderabbit-counted",
      kind: "review",
      reviewState: "COMMENTED",
      body: "**Actionable comments posted: 2**\n\n<details><summary>⚠️ Potential issue</summary></details>",
    });
    const numbered = remark("review-helper[bot]", {
      id: "numbered",
      body: "Findings:\n1. `src/index.ts:12` drops the last page.\n2. `src/io.ts:3` leaks a handle.",
    });
    assert.deepEqual(evaluate([outsideDiff, codexFindings, counted, numbered]), [
      { kind: "remarks", remarks: [outsideDiff, codexFindings, counted, numbered] },
    ]);
  });

  it("does not wake for bot review bodies that report no findings", () => {
    const bodies = [
      "**Actionable comments posted: 0**",
      "No actionable comments were generated in the recent review. 🎉",
      "No issues found.",
      "LGTM 👍",
      "Copilot reviewed 3 out of 3 changed files in this pull request and generated no comments.",
      "No potential issues found.",
      "Found 0 potential issues in this change.",
    ];
    const reviews = bodies.map((body, index) =>
      remark("coderabbitai[bot]", {
        id: `quiet-${index}`,
        kind: "review",
        reviewState: "COMMENTED",
        body,
      }),
    );
    assert.deepEqual(evaluate(reviews), []);
    const issueComment = remark("coderabbitai[bot]", {
      id: "quiet-issue-comment",
      body: "No potential issues found.",
    });
    assert.deepEqual(evaluate([issueComment]), []);
  });

  it("wakes for a bot review body it cannot classify", () => {
    const review = remark("new-reviewer[bot]", {
      kind: "review",
      reviewState: "COMMENTED",
      body: "The retry loop never ends when the server returns 429.",
    });
    assert.deepEqual(evaluate([review]), [{ kind: "remarks", remarks: [review] }]);
  });

  it("wakes for a person whose login is github-actions on a host without bots by that name", () => {
    const comment = remark("github-actions", { body: "Please rerun this." });
    assert.deepEqual(evaluate([comment]), [{ kind: "remarks", remarks: [comment] }]);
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
