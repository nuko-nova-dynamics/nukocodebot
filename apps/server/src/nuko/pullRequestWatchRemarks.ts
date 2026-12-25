import type { PullRequestComment, PullRequestReviewThread } from "@t3tools/contracts/pullRequest";

const loginOf = (remark: PullRequestComment) =>
  remark.author?.login.toLowerCase().replace(/\[bot\]$/u, "");

const isBotRemark = (remark: PullRequestComment) =>
  remark.author?.isBot === true || remark.author?.login.toLowerCase().endsWith("[bot]") === true;

const FINDING_MARKERS: ReadonlyArray<RegExp> = [
  /!\[P[0-3] Badge\]/u,
  /coderabbit_public_assets\/review-(?:comment-icons|finding-badges)-v1\//u,
  /<!-- (?:severity:|cr-comment:v1:|actionable-inline:)/u,
  /Outside diff range (?:and nitpick )?comments/iu,
  /Actionable comments posted:\D{0,8}[1-9]/iu,
  /(?<!\b(?:no|0|zero)\s+)Potential issue/iu,
  /^\s*\d+[.)]\s.*?[\w-]+\.[a-z][\w]*(?::\d+|#L\d+)/mu,
];

const NO_FINDING_MARKERS: ReadonlyArray<RegExp> = [
  /^<!-- codex-pull-request-review-summary -->/u,
  /Didn't find any major issues/iu,
  /\bNo (?:issues|problems|findings) (?:were )?(?:found|detected)/iu,
  /\b(?:no|0|zero)\s+potential issues?\b/iu,
  /No actionable comments/iu,
  /Actionable comments posted:\D{0,8}0\b/iu,
  /generated no (?:new )?comments/iu,
  /^\W*LGTM\b/iu,
];

export function isActionablePullRequestRemark(remark: PullRequestComment): boolean {
  if (!isBotRemark(remark)) return true;
  if (loginOf(remark) === "github-actions") return false;
  if (
    remark.kind === "review-comment" ||
    remark.reviewState?.toUpperCase() === "CHANGES_REQUESTED"
  ) {
    return true;
  }
  const body = remark.body.trim();
  if (FINDING_MARKERS.some((marker) => marker.test(body))) return true;
  if (remark.kind !== "review" || body === "" || remark.reviewState?.toUpperCase() === "APPROVED") {
    return false;
  }
  return !NO_FINDING_MARKERS.some((marker) => marker.test(body));
}

export function withoutOutdatedBotFindings(
  remarks: ReadonlyArray<PullRequestComment>,
  reviewThreads: ReadonlyArray<Pick<PullRequestReviewThread, "id" | "isOutdated" | "comments">>,
  tails: ReadonlyMap<string, { readonly comments: ReadonlyArray<{ readonly id: string }> }>,
): Array<PullRequestComment> {
  const outdated = new Set(
    reviewThreads
      .flatMap((thread) =>
        thread.isOutdated ? [...thread.comments, ...(tails.get(thread.id)?.comments ?? [])] : [],
      )
      .map((comment) => comment.id),
  );
  return remarks.filter((remark) => !(isBotRemark(remark) && outdated.has(remark.id)));
}
