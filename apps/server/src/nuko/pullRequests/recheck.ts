import type { PullRequestMergeMethod } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NukoGh, NukoGhError } from "./github.ts";

const PULL_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/;
const SHA = /^[0-9a-f]{40}$/i;
const MAX_LANDED = 10;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface MergeRecheck {
  readonly merged: boolean;
  readonly mergeCommit: string | null;
  /** The branch it merged into, and whether that is the branch the check allowed. */
  readonly mergedInto: string | null;
  readonly intoCheckedBranch: boolean | null;
  /** True when other commits landed on the base between the check and the merge; null if unknown. */
  readonly baseMoved: boolean | null;
  /** The pull request's head when it merged, and whether it is the head the check approved. */
  readonly mergedHead: string | null;
  readonly headIsApproved: boolean | null;
  readonly landedBetween: ReadonlyArray<{ readonly sha: string; readonly title: string }>;
  /** Null when the base moved but GitHub could not list what landed. */
  readonly landedCount: number | null;
  /** The base was force-pushed since the check: the checked commit is no longer under it. */
  readonly baseRewritten: boolean;
}

/**
 * After a merge: whether the base branch is where the merge check saw it. GitHub's merge pins the
 * head commit, not the base, so a commit that landed in between merged with nobody reviewing the
 * two together. Only a merge commit or a squash commit sitting right on the checked commit counts as
 * clean; anything else (a rebase of several commits, a history that does not fit) is unknown.
 */
export const mergeRecheck = Effect.fn("Nuko.mergeRecheck")(function* (input: {
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseRef: string;
  /** The method the Bot passed to pull_request_merge; a squash sits right on the base it met. */
  readonly method?: PullRequestMergeMethod | undefined;
}) {
  const match = PULL_URL.exec(input.pullRequestUrl.trim());
  if (match === null) {
    return yield* new NukoGhError({
      message: "Give the pull request as https://github.com/owner/repo/pull/N.",
    });
  }
  const [, owner, repo, number] = match;
  const gh = yield* NukoGh;
  const json = (args: ReadonlyArray<string>) =>
    gh.run(args).pipe(
      Effect.flatMap((stdout) =>
        decodeJson(stdout).pipe(
          Effect.map(record),
          Effect.mapError(
            () => new NukoGhError({ message: "gh returned an answer Nuko could not read." }),
          ),
        ),
      ),
    );
  const pull = yield* json(["api", `repos/${owner}/${repo}/pulls/${number}`]);
  const mergeCommit = text(pull.merge_commit_sha);
  const mergedInto = text(record(pull.base).ref) || null;
  const mergedHead = SHA.test(text(record(pull.head).sha)) ? text(record(pull.head).sha) : null;
  if (pull.merged !== true) {
    return {
      merged: false,
      mergeCommit: null,
      mergedInto,
      intoCheckedBranch: null,
      baseMoved: null,
      mergedHead: null,
      headIsApproved: null,
      landedBetween: [],
      landedCount: 0,
      baseRewritten: false,
    } satisfies MergeRecheck;
  }
  // Retargeted after the check, even to a branch since made the default: outside the approval.
  const result = {
    merged: true,
    mergeCommit: SHA.test(mergeCommit) ? mergeCommit : null,
    mergedInto,
    intoCheckedBranch: mergedInto === input.baseRef,
    baseMoved: null,
    // A deferred merge (queue or auto-merge) merges whatever the head is when it runs.
    mergedHead,
    headIsApproved:
      mergedHead === null ? null : mergedHead.toLowerCase() === input.headSha.toLowerCase(),
    landedBetween: [],
    landedCount: 0,
    baseRewritten: false,
  } satisfies MergeRecheck;

  // GitHub can report a merge before it names the merge commit: merged, base unknown.
  if (result.mergeCommit === null) return result;
  // The merge and its head are confirmed; a failed read here leaves only the base unknown.
  const commit = yield* json(["api", `repos/${owner}/${repo}/commits/${mergeCommit}`]).pipe(
    Effect.option,
  );
  if (commit._tag === "None") return result;
  const parents = (Array.isArray(commit.value.parents) ? commit.value.parents : [])
    .map(record)
    .map((parent) => text(parent.sha));
  const onto = parents[0] ?? "";
  // A merge commit has two parents, a squash one; both sit on the base as it was at the merge.
  if ((parents.length !== 1 && parents.length !== 2) || !SHA.test(onto)) return result;
  if (onto.toLowerCase() === input.baseSha.toLowerCase()) {
    return { ...result, baseMoved: false } satisfies MergeRecheck;
  }
  // One parent that is not the checked commit: a squash onto a moved base, or a rebase of several
  // commits, which the history alone cannot tell apart. A single-commit pull request, or one the
  // Bot squash-merged, has no such doubt.
  const commits = typeof pull.commits === "number" ? pull.commits : 0;
  // Unknown has no list: the commits under it may be the pull request's own, rebased.
  if (parents.length === 1 && commits !== 1 && input.method !== "squash") return result;
  const compare = yield* json([
    "api",
    `repos/${owner}/${repo}/compare/${input.baseSha}...${onto}`,
  ]).pipe(Effect.option);
  // The first parent alone proves the base moved; a failed compare only loses the list.
  if (compare._tag === "None" || !Array.isArray(compare.value.commits)) {
    return { ...result, baseMoved: true, landedCount: null } satisfies MergeRecheck;
  }
  // "behind" or "diverged": the base was rewound or rewritten, so nothing simply landed on it.
  if (compare.value.status === "behind" || compare.value.status === "diverged") {
    return {
      ...result,
      baseMoved: true,
      landedCount: null,
      baseRewritten: true,
    } satisfies MergeRecheck;
  }
  const landed = compare.value.commits.map(record);
  return {
    ...result,
    baseMoved: true,
    landedCount:
      typeof compare.value.ahead_by === "number" ? compare.value.ahead_by : landed.length,
    landedBetween: landed.slice(-MAX_LANDED).map((entry) => ({
      sha: text(entry.sha).slice(0, 12),
      title: text(record(entry.commit).message).split("\n")[0] ?? "",
    })),
  } satisfies MergeRecheck;
});
