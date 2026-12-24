import type { PullRequestDetail, ThreadPullRequestWatch, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

import type {
  PullRequestWatchChange,
  PullRequestWatchReport,
} from "../orchestration-v2/pullRequestWatch.ts";
import {
  forgetLaterNotice,
  noticeFate,
  noticeForLater,
  nukoEndedPullRequestItself,
  nukoIsLedByBot,
} from "./wakeNews.ts";

interface Watched {
  readonly threadId: ThreadId;
  readonly number: number;
  readonly url: string;
  readonly watch: ThreadPullRequestWatch;
}

const isBaseNews = (change: PullRequestWatchChange) =>
  change.kind === "conflicting" || change.kind === "needs-rebase";

const baseSubject = ({ url }: Watched) => `pull-request-base:${url}`;

export const makePullRequestWatchNews = (sql: SqlClient) => ({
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
        canWait: baseMoved && (yield* nukoIsLedByBot(sql, watched.threadId)),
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
  endedItself: Effect.fn("Nuko.pullRequestEndedItself")(function* (
    watched: Watched,
    detail: Pick<PullRequestDetail, "state"> &
      Partial<Pick<PullRequestDetail, "mergedBy" | "viewer">>,
  ) {
    yield* forgetLaterNotice(sql, watched.threadId, baseSubject(watched));
    const account = detail.viewer?.toLowerCase();
    const known =
      (detail.state === "merged" &&
        account !== undefined &&
        detail.mergedBy?.login.toLowerCase() === account &&
        (yield* nukoIsLedByBot(sql, watched.threadId))) ||
      (yield* nukoEndedPullRequestItself(
        sql,
        watched.threadId,
        watched.number,
        watched.watch.startedAt,
      ));
    return noticeFate({ known }) === "never";
  }),
});
