import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NukoGh, NukoGhError } from "./github.ts";

export type MergeMethod = "merge" | "squash" | "rebase";

const PULL_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/;
const SHA = /^[0-9a-f]{40}$/i;
/** A rebase of more commits than this is not walked; the Bot asks Julio instead. */
const MAX_REBASE_COMMITS = 100;
const MAX_LANDED = 10;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * How many first parents back from the merge commit the base sits: a merge commit or a squash
 * commit sits right on it; a rebase puts each of the pull request's commits on top of it.
 */
const nukoMergedBaseDepth = (method: MergeMethod, commits: number) =>
  method === "rebase" ? commits : 1;

export interface MergeRecheck {
  readonly merged: boolean;
  readonly mergeCommit: string | null;
  /** True when other commits landed on the base between the check and the merge; null if unknown. */
  readonly baseMoved: boolean | null;
  readonly mergedOnto: string | null;
  readonly landedBetween: ReadonlyArray<{ readonly sha: string; readonly title: string }>;
  readonly landedCount: number;
}

/**
 * After a merge: whether the base branch is where the merge check saw it. GitHub's merge pins the
 * head commit, not the base, so a commit that landed in between merged with nobody reviewing the two
 * together.
 */
export const mergeRecheck = Effect.fn("Nuko.mergeRecheck")(function* (input: {
  readonly pullRequestUrl: string;
  readonly baseSha: string;
  readonly method: MergeMethod;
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
  if (pull.merged !== true || !SHA.test(mergeCommit)) {
    return {
      merged: false,
      mergeCommit: null,
      baseMoved: null,
      mergedOnto: null,
      landedBetween: [],
      landedCount: 0,
    } satisfies MergeRecheck;
  }
  const commits = typeof pull.commits === "number" ? pull.commits : 0;
  const depth = nukoMergedBaseDepth(input.method, commits);
  const unknown = {
    merged: true,
    mergeCommit,
    baseMoved: null,
    mergedOnto: null,
    landedBetween: [],
    landedCount: 0,
  } satisfies MergeRecheck;
  if (depth < 1 || depth > MAX_REBASE_COMMITS) return unknown;

  let at = mergeCommit;
  for (let step = 0; step < depth; step++) {
    const commit = yield* json(["api", `repos/${owner}/${repo}/commits/${at}`]);
    const parents = Array.isArray(commit.parents) ? commit.parents.map(record) : [];
    // A merge or squash GitHub made has the base as its first parent; a rebased commit has one.
    if (input.method === "merge" ? parents.length !== 2 : parents.length !== 1) return unknown;
    at = text(parents[0]!.sha);
    if (!SHA.test(at)) return unknown;
  }
  if (at.toLowerCase() === input.baseSha.toLowerCase()) {
    return { ...unknown, baseMoved: false, mergedOnto: at } satisfies MergeRecheck;
  }
  const compare = yield* json([
    "api",
    `repos/${owner}/${repo}/compare/${input.baseSha}...${at}`,
  ]).pipe(Effect.orElseSucceed(() => ({}) as Record<string, unknown>));
  const landed = (Array.isArray(compare.commits) ? compare.commits : []).map(record);
  return {
    ...unknown,
    baseMoved: true,
    mergedOnto: at,
    landedCount: typeof compare.ahead_by === "number" ? compare.ahead_by : landed.length,
    landedBetween: landed.slice(-MAX_LANDED).map((commit) => ({
      sha: text(commit.sha).slice(0, 12),
      title: text(record(commit.commit).message).split("\n")[0] ?? "",
    })),
  } satisfies MergeRecheck;
});
