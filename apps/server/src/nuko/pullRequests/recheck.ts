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
  /** The branch it merged into, and whether that is still the repository's default branch. */
  readonly mergedInto: string | null;
  readonly intoDefaultBranch: boolean | null;
  /** True when other commits landed on the base between the check and the merge; null if unknown. */
  readonly baseMoved: boolean | null;
  readonly landedBetween: ReadonlyArray<{ readonly sha: string; readonly title: string }>;
  readonly landedCount: number;
}

/**
 * After a merge: whether the base branch is where the merge check saw it. GitHub's merge pins the
 * head commit, not the base, so a commit that landed in between merged with nobody reviewing the
 * two together. Only a merge commit or a squash commit sitting right on the checked commit counts as
 * clean; anything else (a rebase of several commits, a history that does not fit) is unknown.
 */
export const mergeRecheck = Effect.fn("Nuko.mergeRecheck")(function* (input: {
  readonly pullRequestUrl: string;
  readonly baseSha: string;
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
  if (pull.merged !== true || !SHA.test(mergeCommit)) {
    return {
      merged: false,
      mergeCommit: null,
      mergedInto,
      intoDefaultBranch: null,
      baseMoved: null,
      landedBetween: [],
      landedCount: 0,
    } satisfies MergeRecheck;
  }
  // Retargeted after the check: a branch other than the default is outside Julio's approval.
  const defaultBranch = text((yield* json(["api", `repos/${owner}/${repo}`])).default_branch);
  const intoDefaultBranch = defaultBranch === "" ? null : mergedInto === defaultBranch;
  const result = {
    merged: true,
    mergeCommit,
    mergedInto,
    intoDefaultBranch,
    baseMoved: null,
    landedBetween: [],
    landedCount: 0,
  } satisfies MergeRecheck;

  const commit = yield* json(["api", `repos/${owner}/${repo}/commits/${mergeCommit}`]);
  const parents = (Array.isArray(commit.parents) ? commit.parents : [])
    .map(record)
    .map((parent) => text(parent.sha));
  const onto = parents[0] ?? "";
  // A merge commit has two parents, a squash one; both sit on the base as it was at the merge.
  if ((parents.length !== 1 && parents.length !== 2) || !SHA.test(onto)) return result;
  if (onto.toLowerCase() === input.baseSha.toLowerCase()) {
    return { ...result, baseMoved: false } satisfies MergeRecheck;
  }
  // One parent that is not the checked commit: a squash onto a moved base, or a rebase of several
  // commits, which this cannot tell apart; a single-commit pull request has no such doubt.
  const commits = typeof pull.commits === "number" ? pull.commits : 0;
  const compare = yield* json([
    "api",
    `repos/${owner}/${repo}/compare/${input.baseSha}...${onto}`,
  ]).pipe(Effect.orElseSucceed(() => ({}) as Record<string, unknown>));
  const landed = (Array.isArray(compare.commits) ? compare.commits : []).map(record);
  return {
    ...result,
    baseMoved: parents.length === 1 && commits !== 1 ? null : true,
    landedCount: typeof compare.ahead_by === "number" ? compare.ahead_by : landed.length,
    landedBetween: landed.slice(-MAX_LANDED).map((entry) => ({
      sha: text(entry.sha).slice(0, 12),
      title: text(record(entry.commit).message).split("\n")[0] ?? "",
    })),
  } satisfies MergeRecheck;
});
