import type { PullRequestComment, PullRequestReviewThread } from "@t3tools/contracts";

const loginOf = (remark: PullRequestComment) =>
  remark.author?.login.toLowerCase().replace(/\[bot\]$/u, "");

const isBotRemark = (remark: PullRequestComment) =>
  remark.author?.isBot === true || remark.author?.login.toLowerCase().endsWith("[bot]") === true;

export function isActionablePullRequestRemark(remark: PullRequestComment): boolean {
  if (loginOf(remark) === "github-actions") return false;
  if (!isBotRemark(remark)) return true;
  return (
    remark.kind === "review-comment" || remark.reviewState?.toUpperCase() === "CHANGES_REQUESTED"
  );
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
