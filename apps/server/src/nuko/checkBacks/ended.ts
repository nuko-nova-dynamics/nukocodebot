import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { parsePullRequestUrl } from "../pullRequests/github.ts";
import { nukoMergedPullRequestItself } from "../wakeNews.ts";
import type { CheckBackRecord } from "./store.ts";

const WANTS_MORE_AFTER_IT =
  /\b(?:after|once|when)\b[^.;,\n]{0,30}\b(?:merged|merges|merging|the merge)\b|\b(?:after|post)[- ]merge\b|\bmerge\b(?:[\s\S]*\bthen\b|[^.\n]*(?:\band\b|[&+]))/iu;
export const nukoWantsMoreAfterMerge = (note: string) => WANTS_MORE_AFTER_IT.test(note);

export const nukoCheckBackCanWait = Effect.fn("Nuko.checkBackCanWait")(function* (
  sql: SqlClient.SqlClient,
  row: CheckBackRecord,
): Effect.fn.Return<boolean> {
  if (row.until?.type !== "pr_checks_done" || nukoWantsMoreAfterMerge(row.note)) return false;
  const pullRequest = parsePullRequestUrl(row.until.pr);
  if (pullRequest === null) return false;
  return (
    row.untilEnded !== null ||
    (yield* nukoMergedPullRequestItself(
      sql,
      row.targetThreadId === null ? [row.botThreadId] : [row.botThreadId, row.targetThreadId],
      {
        repository: `${pullRequest.owner}/${pullRequest.repo}`,
        number: Number(pullRequest.number),
      },
      row.createdAt,
    ).pipe(Effect.orElseSucceed(() => false)))
  );
});
