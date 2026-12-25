import type { PullRequestMergeMethod } from "@t3tools/contracts/pullRequest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { recordOrEmpty } from "../records.ts";
import { NukoGh, NukoGhError } from "./github.ts";
import { nukoSensitiveArea } from "./mergeGate.ts";

const PULL_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/;
const SHA = /^[0-9a-f]{40}$/i;
const MAX_LANDED = 10;
const SHARED_MANIFEST_FILE =
  /(^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|package-lock\.json|tsconfig(?:\.[^/]+)?\.json)$/iu;

const extractFilePaths = (entries: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<string> =>
  entries.flatMap((entry) =>
    [text(entry.filename), text(entry.previous_filename)].filter((value) => value !== ""),
  );

const record = recordOrEmpty;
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
  /** True when baseMoved commits touched strictly disjoint non-sensitive files from the PR; null if unknown. */
  readonly baseMoveDisjoint: boolean | null;
}

/**
 * After a merge: whether the base branch is where the merge check saw it. GitHub's merge pins the
 * head commit, not the base, so a commit that landed in between merged with nobody reviewing the
 * two together. Only a merge commit or a squash commit sitting right on the checked commit counts as
 * clean; anything else (a rebase of several commits, a history that does not fit) is unknown.
 */
/** Bounded backoff delays when GitHub lags behind a confirmed merge (avoids an extra Bot turn). */
export const NukoMergeLagRetryDelaysMs = Context.Reference<ReadonlyArray<number>>(
  "t3/nuko/NukoMergeLagRetryDelaysMs",
  { defaultValue: () => [1_500, 3_000] },
);

export const mergeRecheck = Effect.fn("Nuko.mergeRecheck")(function* (input: {
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly baseRef: string;
  /** The method the Bot passed to pull_request_merge; a squash sits right on the base it met. */
  readonly method?: PullRequestMergeMethod | undefined;
  /** When true, pull_request_merge already confirmed the merge; retry briefly on eventual-consistency lag. */
  readonly expectMerged?: boolean | undefined;
  readonly retryDelaysMs?: ReadonlyArray<number> | undefined;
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
            (cause) =>
              new NukoGhError({ message: "gh returned an answer Nuko could not read.", cause }),
          ),
        ),
      ),
    );
  const configuredDelays = yield* NukoMergeLagRetryDelaysMs;
  const delays = input.expectMerged === true ? (input.retryDelaysMs ?? configuredDelays) : [];
  let pull = yield* json(["api", `repos/${owner}/${repo}/pulls/${number}`]);
  const isStrongEnough = (candidate: Record<string, unknown>): boolean => {
    if (candidate.merged !== true) return false;
    const into = text(record(candidate.base).ref) || null;
    const head = SHA.test(text(record(candidate.head).sha))
      ? text(record(candidate.head).sha)
      : null;
    if (into !== input.baseRef) return true;
    if (head !== null && head.toLowerCase() !== input.headSha.toLowerCase()) return true;
    return SHA.test(text(candidate.merge_commit_sha));
  };
  for (const delayMs of delays) {
    if (isStrongEnough(pull)) break;
    if (delayMs > 0) yield* Effect.sleep(Duration.millis(delayMs));
    const retry = yield* json(["api", `repos/${owner}/${repo}/pulls/${number}`]).pipe(
      Effect.option,
    );
    if (retry._tag === "None") continue;
    const next = retry.value;
    // Never replace a confirmed merged payload with a weaker unmerged payload.
    if (pull.merged === true && next.merged !== true) continue;
    pull = next;
  }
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
      baseMoveDisjoint: null,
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
    baseMoveDisjoint: null,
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
  const landedCount =
    typeof compare.value.ahead_by === "number" ? compare.value.ahead_by : landed.length;
  const compareFiles = Array.isArray(compare.value.files) ? compare.value.files.map(record) : null;
  let baseMoveDisjoint: boolean | null = null;
  if (
    compareFiles !== null &&
    compareFiles.length > 0 &&
    compareFiles.length < 300 &&
    landedCount <= MAX_LANDED &&
    landed.length === landedCount
  ) {
    // Inspect each landed commit's own files (not just the net compare diff) so a touch-and-revert
    // commit between the check and merge still counts as overlapping.
    const landedPathSet = new Set<string>(extractFilePaths(compareFiles));
    let allCommitFilesComplete = true;
    for (const entry of landed) {
      const sha = text(entry.sha);
      if (!SHA.test(sha)) {
        allCommitFilesComplete = false;
        break;
      }
      const detail = yield* json(["api", `repos/${owner}/${repo}/commits/${sha}`]).pipe(
        Effect.option,
      );
      if (detail._tag === "None" || !Array.isArray(detail.value.files)) {
        allCommitFilesComplete = false;
        break;
      }
      const commitFiles = detail.value.files.map(record);
      if (commitFiles.length === 0 || commitFiles.length >= 300) {
        allCommitFilesComplete = false;
        break;
      }
      for (const path of extractFilePaths(commitFiles)) landedPathSet.add(path);
    }
    const landedPaths = [...landedPathSet];
    if (!allCommitFilesComplete) {
      baseMoveDisjoint = null;
    } else if (
      landedPaths.some(
        (path) => nukoSensitiveArea(path) !== null || SHARED_MANIFEST_FILE.test(path),
      )
    ) {
      baseMoveDisjoint = false;
    } else if (landedPaths.length > 0) {
      const prFilesRaw = yield* gh
        .run(["api", `repos/${owner}/${repo}/pulls/${number}/files?per_page=100`])
        .pipe(
          Effect.flatMap((stdout) => decodeJson(stdout)),
          Effect.option,
        );
      if (prFilesRaw._tag === "Some" && Array.isArray(prFilesRaw.value)) {
        const prFiles = prFilesRaw.value.map(record);
        const expectedChanged = typeof pull.changed_files === "number" ? pull.changed_files : null;
        const prFilesComplete =
          expectedChanged !== null
            ? expectedChanged > 0 && prFiles.length === expectedChanged
            : prFiles.length < 100;
        if (prFiles.length > 0 && prFilesComplete) {
          const prPaths = extractFilePaths(prFiles);
          baseMoveDisjoint =
            prPaths.length > 0 &&
            !prPaths.some((path) => landedPathSet.has(path) || SHARED_MANIFEST_FILE.test(path));
        }
      }
    }
  }
  return {
    ...result,
    baseMoved: true,
    landedCount,
    baseMoveDisjoint,
    landedBetween: landed.slice(-MAX_LANDED).map((entry) => ({
      sha: text(entry.sha).slice(0, 12),
      title: text(record(entry.commit).message).split("\n")[0] ?? "",
    })),
  } satisfies MergeRecheck;
});
