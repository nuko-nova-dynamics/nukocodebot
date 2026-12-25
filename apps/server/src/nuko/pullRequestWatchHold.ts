import type { PullRequestCheck, PullRequestComment } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type {
  PullRequestWatchChange,
  PullRequestWatchReport,
} from "../orchestration-v2/pullRequestWatch.ts";

const PULL_REQUEST_PASS_HOLD_LIMIT_MS = 15 * 60_000;

type PassNews = Extract<PullRequestWatchChange, { readonly kind: "checks-passed" }>;

const Review = Schema.Struct({
  commit_sha: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
});
const decodeReviewState = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code_review: Schema.optional(Schema.NullOr(Review)),
      security_review: Schema.optional(Schema.NullOr(Review)),
    }),
  ),
);
const REVIEW_STATE =
  /^<!-- codex-pull-request-review-summary -->\s*<!-- codex-review-state:v1 ([^\r\n]+) -->/u;

const reviewRunningOn = (
  remarks: ReadonlyArray<PullRequestComment> | null,
  before: string | null,
  headSha: string | null,
): string | null => {
  const summary = remarks?.findLast(
    (remark) =>
      remark.author?.login.toLowerCase().replace(/\[bot\]$/u, "") === "chatgpt-codex-connector" &&
      REVIEW_STATE.test(remark.body),
  );
  if (summary === undefined) return before;
  const state = Option.getOrUndefined(
    decodeReviewState(REVIEW_STATE.exec(summary.body)?.[1] ?? ""),
  );
  const running = [state?.code_review, state?.security_review].flatMap((review) =>
    review?.status === "running" && review.commit_sha !== null ? [review.commit_sha] : [],
  );
  return running.find((commit) => commit === headSha) ?? running[0] ?? null;
};

const isPassNews = (change: PullRequestWatchChange): change is PassNews =>
  change.kind === "checks-passed";

export const isPullRequestPassHoldDue = (watch: ThreadPullRequestWatch, now: number) =>
  watch.nukoHeldPass != null &&
  now - Date.parse(watch.nukoHeldPass.since) >= PULL_REQUEST_PASS_HOLD_LIMIT_MS;

export const holdPassUntilAllFinished = (
  watch: ThreadPullRequestWatch,
  report: PullRequestWatchReport,
  checks: ReadonlyArray<PullRequestCheck>,
  remarks: ReadonlyArray<PullRequestComment> | null,
  now: number,
): PullRequestWatchReport => {
  const { headSha } = report.next;
  const reviewedSha = reviewRunningOn(remarks, watch.nukoReviewRunningOn ?? null, headSha);
  const reviewRuns = reviewedSha !== null && reviewedSha === headSha;
  const othersRun = reviewRuns || checks.some((check) => check.status === "pending");

  const next = { ...report.next, nukoReviewRunningOn: reviewedSha, nukoHeldPass: null };
  const sameHead = watch.headSha === null || watch.headSha === headSha;
  const heldBefore = sameHead ? (watch.nukoHeldPass ?? undefined) : undefined;
  if (heldBefore !== undefined && !report.next.passed)
    return { ...report, next: { ...next, passedChecks: [] } };

  const reviewJustSeen = reviewRuns && watch.nukoReviewRunningOn !== headSha;
  const startedWhileOthersRun = watch.awaitingBaseline !== undefined && othersRun;
  const requiredCount = checks.filter((check) => check.required === true).length;
  const passedUntold =
    report.next.passed && (reviewJustSeen || startedWhileOthersRun)
      ? { count: requiredCount || checks.length, required: requiredCount > 0 }
      : undefined;
  const freshPass = report.changes.find(isPassNews);
  const pass = freshPass ?? heldBefore ?? passedUntold;
  if (pass === undefined) return { ...report, next };

  const since = heldBefore?.since ?? DateTime.formatIso(DateTime.makeUnsafe(now));
  const { count, required } = pass;
  if (othersRun && now - Date.parse(since) < PULL_REQUEST_PASS_HOLD_LIMIT_MS)
    return {
      ...report,
      changes: report.changes.filter((change) => !isPassNews(change)),
      next: { ...next, checksPending: true, nukoHeldPass: { since, count, required } },
    };
  return {
    ...report,
    exhausted: false,
    changes:
      freshPass === undefined
        ? [...report.changes, { kind: "checks-passed", count, required }]
        : report.changes,
    next: { ...next, wakes: 0 },
  };
};
