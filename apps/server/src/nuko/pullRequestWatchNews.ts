import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type {
  PullRequestWatchChange,
  PullRequestWatchReport,
} from "../orchestration-v2/pullRequestWatch.ts";
import {
  forgetLaterNotice,
  noticeFate,
  noticeForLater,
  nukoMergedPullRequestItself,
  nukoLeadOf,
} from "./wakeNews.ts";

interface Watched {
  readonly threadId: ThreadId;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly watch: ThreadPullRequestWatch;
}

const isBaseNews = (change: PullRequestWatchChange) =>
  change.kind === "conflicting" || change.kind === "needs-rebase";

const baseSubject = ({ url }: Watched) => `pull-request-base:${url}`;

export const makePullRequestWatchNews = (sql: SqlClient.SqlClient) => ({
  sort: Effect.fn("Nuko.sortPullRequestNews")(function* (
    watched: Watched,
    report: PullRequestWatchReport,
    baseBranch: string,
  ) {
    const { watch } = watched;
    const { next } = report;
    if (next.conflicting !== true && next.rebaseRequired !== true) {
      if (watch.conflicting || watch.rebaseRequired === true)
        yield* forgetLaterNotice(sql, watched.threadId, baseSubject(watched));
      return report;
    }
    const baseMoved = watch.headSha !== null && watch.headSha === next.headSha;
    const found = report.changes.filter(isBaseNews);
    if (
      found.length === 0 ||
      noticeFate({
        known: false,
        canWait: baseMoved && (yield* nukoLeadOf(sql, watched.threadId)).led,
      }) === "wake"
    )
      return report;
    yield* noticeForLater(
      sql,
      watched.threadId,
      baseSubject(watched),
      `Pull request #${watched.number} (${watched.url}) ${found.some(({ kind }) => kind === "conflicting") ? "now conflicts with" : "now needs a rebase onto"} ${baseBranch}, because ${baseBranch} moved. Your branch did not change.`,
    );
    return { ...report, changes: report.changes.filter((change) => !isBaseNews(change)) };
  }),
  endsQuietly: Effect.fn("Nuko.pullRequestEndsQuietly")(function* (
    watched: Watched,
    detail: Pick<PullRequestDetail, "state"> &
      Partial<Pick<PullRequestDetail, "mergedBy" | "viewer">>,
  ) {
    yield* forgetLaterNotice(sql, watched.threadId, baseSubject(watched));
    const lead = yield* nukoLeadOf(sql, watched.threadId);
    const account = detail.viewer?.toLowerCase();
    const fate = noticeFate({
      known: yield* nukoMergedPullRequestItself(
        sql,
        lead.here === undefined ? [watched.threadId] : [watched.threadId, lead.here],
        watched,
        watched.watch.startedAt,
      ),
      canWait:
        lead.led &&
        detail.state === "merged" &&
        account !== undefined &&
        detail.mergedBy?.login.toLowerCase() === account,
    });
    if (fate === "later")
      yield* noticeForLater(
        sql,
        watched.threadId,
        `pull-request-merged:${watched.url}`,
        `Pull request #${watched.number} (${watched.url}) was merged, so T3 Code stopped watching it.`,
      );
    return fate !== "wake";
  }),
});
