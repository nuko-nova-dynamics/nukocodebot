import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";

import { parsePullRequestUrl } from "../pullRequests/github.ts";
import { noticeFate, type NoticeFate, nukoMergedPullRequestItself } from "../wakeNews.ts";
import type { CheckBackRecord } from "./store.ts";

const WANTS_MORE_AFTER_IT =
  /\b(?:after|once|when)\b[^.;,\n]{0,30}\b(?:merged|merges|merging|the merge)\b|\b(?:after|post)[- ]merge\b|\bmerge\b[^.\n]*(?:\bthen\b|\band\b|[&+])/iu;
const ONLY_WANTS_THE_MERGE =
  /^\s*(?:(?:if|once|when)\b[^.;,\n]*,\s*)?merge\s+(?:it|this|#\d+|(?:the\s+)?(?:pr|pull request)(?:\s+#?\d+)?|https:\/\/github\.com\/\S+\/pull\/\d+)\s*\.?\s*$/iu;

export const nukoWantsMoreAfterMerge = (note: string) => WANTS_MORE_AFTER_IT.test(note);

export const nukoCheckBackFate = Effect.fn("Nuko.checkBackFate")(function* (
  sql: SqlClient,
  row: CheckBackRecord,
): Effect.fn.Return<NoticeFate> {
  if (row.until?.type !== "pr_checks_done" || nukoWantsMoreAfterMerge(row.note)) return "wake";
  const pullRequest = parsePullRequestUrl(row.until.pr);
  if (pullRequest === null) return "wake";
  const over =
    row.untilEnded !== null ||
    (yield* nukoMergedPullRequestItself(
      sql,
      row.targetThreadId === null ? [row.botThreadId] : [row.botThreadId, row.targetThreadId],
      {
        repository: `${pullRequest.owner}/${pullRequest.repo}`,
        number: Number(pullRequest.number),
      },
      row.createdAt,
    ).pipe(Effect.orElseSucceed(() => false)));
  if (!over) return "wake";
  return noticeFate({ known: ONLY_WANTS_THE_MERGE.test(row.note), canWait: true });
});
