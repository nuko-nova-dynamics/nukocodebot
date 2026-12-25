// oxlint-disable effecttsgo/node-builtin-import -- Runs the gh CLI the person is signed in to and hashes bounded PR comment/review windows.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { nukoLoginPath } from "../loginPath.ts";
import { recordKnownRepoVisibility } from "../constitution/preAction.ts";
import * as ReadOutcome from "../readOutcome.ts";
import { classifyConvexSchemaDiff, type ConvexSchemaSafety } from "./convexSchemaSafety.ts";
import {
  type LocalChecksPolicy,
  type MergeGateFile,
  type MergePolicy,
  nukoIsVisualProof,
  type MergeGateInput,
  PASSING,
  WAITING,
} from "./mergeGate.ts";
import { newestChecks, type ReportedCheck } from "./newestChecks.ts";

export class NukoGhError extends Schema.TaggedError<NukoGhError>()("NukoGhError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const RUN_TIMEOUT_MS = 60_000;

const execGh = (args: ReadonlyArray<string>, path: string) =>
  Effect.callback<string, NukoGhError>((resume) => {
    const child = NodeChildProcess.execFile(
      "gh",
      [...args],
      { timeout: RUN_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PATH: path } },
      (error, stdout, stderr) => {
        if (error === null) return resume(Effect.succeed(stdout));
        const detail = String(stderr).trim().split("\n").at(-1) ?? "";
        resume(Effect.fail(new NukoGhError({ message: `gh failed: ${detail || error.message}` })));
      },
    );
    // A caller that gives up (a timeout) stops gh too.
    return Effect.sync(() => {
      if (child.exitCode === null) child.kill();
    });
  });

const defaultNukoGh = {
  run: (args: ReadonlyArray<string>) =>
    nukoLoginPath().pipe(
      Effect.orElseSucceed(() => process.env.PATH ?? ""),
      Effect.flatMap((path) => execGh(args, path)),
    ),
};

/** Runs `gh` on the login PATH. Tests replace it. */
export const NukoGh = Context.Reference<{
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<string, NukoGhError>;
}>("t3/nuko/pullRequests/NukoGh", {
  defaultValue: () => defaultNukoGh,
});

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const GITHUB_SLUG_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/u;
const MAX_IMMUTABLE_BLOB_CACHE_ENTRIES = 512;

type CachedPolicyEntry =
  | { readonly kind: "policy"; readonly value: LocalChecksPolicy }
  | { readonly kind: "blob"; readonly value: string | null };

interface ImmutableBlobCacheState {
  readonly entries: Map<string, CachedPolicyEntry>;
  hits: number;
  misses: number;
}

const immutableBlobCaches = new WeakMap<object, ImmutableBlobCacheState>();

const getOrCreateBlobCache = (gh: object): ImmutableBlobCacheState => {
  let state = immutableBlobCaches.get(gh);
  if (state === undefined) {
    state = { entries: new Map(), hits: 0, misses: 0 };
    immutableBlobCaches.set(gh, state);
  }
  return state;
};

const immutableBlobCacheKey = (
  kind: "policy" | "blob",
  repoSlug: string,
  commitSha: string,
  path: string,
): string => `${kind}\0${repoSlug.toLowerCase()}\0${commitSha.toLowerCase()}\0${path}`;

const readImmutableBlobCache = (gh: object, key: string): CachedPolicyEntry | undefined => {
  const cache = getOrCreateBlobCache(gh);
  const existing = cache.entries.get(key);
  if (existing === undefined) {
    cache.misses += 1;
    return undefined;
  }
  cache.entries.delete(key);
  cache.entries.set(key, existing);
  cache.hits += 1;
  return existing;
};

const writeImmutableBlobCache = (
  gh: object,
  key: string,
  entry: CachedPolicyEntry,
  maxEntries = MAX_IMMUTABLE_BLOB_CACHE_ENTRIES,
): void => {
  const cache = getOrCreateBlobCache(gh);
  if (cache.entries.has(key)) {
    cache.entries.delete(key);
  }
  cache.entries.set(key, entry);
  while (cache.entries.size > maxEntries) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
};

/** Inspects bounded LRU cache counters for a NukoGh instance (primarily for tests and diagnostics). */
export const getImmutableBlobCacheStats = (
  gh: object = defaultNukoGh,
): { readonly size: number; readonly hits: number; readonly misses: number } => {
  const cache = immutableBlobCaches.get(gh);
  return cache === undefined
    ? { size: 0, hits: 0, misses: 0 }
    : { size: cache.entries.size, hits: cache.hits, misses: cache.misses };
};

/** Clears the immutable commit-SHA blob cache for a NukoGh instance (or the default instance). */
export const clearImmutableBlobCache = (gh: object = defaultNukoGh): void => {
  immutableBlobCaches.delete(gh);
};

/** Parses a GitHub git remote URL into canonical `owner/repo`, or null for non-GitHub remotes. */
export const parseGithubRepoSlug = (remoteUrl: string): string | null => {
  const trimmed = remoteUrl.trim();
  if (trimmed === "") return null;
  let candidate: string | null = null;
  const sshScp = /^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/iu.exec(trimmed);
  if (sshScp?.[1] !== undefined) {
    candidate = sshScp[1];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() === "github.com") {
        const cleaned = parsed.pathname
          .replace(/^\/+/u, "")
          .replace(/\/+$/u, "")
          .replace(/\.git$/iu, "");
        if (cleaned.split("/").length === 2) {
          candidate = cleaned;
        }
      }
    } catch {
      return null;
    }
  }
  return candidate !== null && GITHUB_SLUG_RE.test(candidate) ? candidate : null;
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export interface PullRequestFacts {
  readonly url: string;
  readonly title: string;
  readonly state: string;
  readonly openedAt?: string;
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly changedFiles: number;
  readonly files: ReadonlyArray<MergeGateFile>;
  readonly checks: MergeGateInput["checks"];
  readonly baseChangedAt?: string;
  readonly repositoryHasCi: boolean | null;
  readonly defaultBranch: string;
  readonly mergeQueue: boolean | null;
  /** Required local checks from the exact base commit, or the policy's read state. */
  readonly localChecksPolicy: LocalChecksPolicy;
  /** Verified screenshot/recording URLs extracted from the GitHub pull request body. */
  readonly bodyVisualProofs: ReadonlyArray<string>;
  /** Pinned base-vs-head classification when convex/schema.ts changed. */
  readonly convexSchemaSafety?: ConvexSchemaSafety | undefined;
}

const MERGE_POLICY_NAME = "nuko-merge.json";
// A regular file (git mode 100644); the policy is never read through a symlink.
const REGULAR_FILE_MODE = 0o100644;
const CHECKS_PAGE = 100;
const CHECK_FIELDS = `pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on CheckRun { name status conclusion completedAt checkSuite { createdAt workflowRun {
            runNumber runAttempt event workflow { databaseId }
          } } }
          ... on StatusContext { context state createdAt }
        }`;

/**
 * `{ "localChecks": ["vp run check:changed"], "requiredStatuses": ["nuko/regression-suite"] }`,
 * where `requiredStatuses` is optional; anything else is invalid.
 */
export const parseMergePolicy = (content: string): MergePolicy | null => {
  try {
    const policy = record(JSON.parse(content) as unknown);
    const checks = policy.localChecks;
    if (!Array.isArray(checks)) return null;
    // One malformed entry voids the policy, so a half-read file never authorizes a merge.
    if (checks.length === 0) return null;
    if (!checks.every((name) => typeof name === "string" && name.trim() !== "")) return null;
    const statuses = policy.requiredStatuses ?? [];
    // A status is matched by its exact name, so a padded or empty one can never match.
    if (
      !Array.isArray(statuses) ||
      !statuses.every((name) => typeof name === "string" && name !== "" && name.trim() === name)
    )
      return null;
    return {
      localChecks: checks as ReadonlyArray<string>,
      requiredStatuses: statuses as ReadonlyArray<string>,
    };
  } catch {
    return null;
  }
};

// One snapshot: the base branch's commit and its checks; the merge policy is read at that commit
// next, so anything that lands on the base after it, a new policy included, shows as a moved base.
const FACTS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    isPrivate
    defaultBranchRef { name }
    pullRequest(number: $number) {
      url title body state createdAt isDraft mergeable headRefOid baseRefName changedFiles isMergeQueueEnabled
      baseRef { target { oid ... on Commit {
        checkSuites(first: 100) { nodes { checkRuns { totalCount } } }
        status { contexts { state } }
      } } }
      timelineItems(last: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
        nodes {
          ... on BaseRefChangedEvent { createdAt }
          ... on AutomaticBaseChangeSucceededEvent { createdAt }
        }
      }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: ${CHECKS_PAGE}) {
        ${CHECK_FIELDS}
      } } } } }
    }
  }
}`;

/** A check run's conclusion once it completed, else its status; a commit status's state. */
const checkOutcome = (check: Record<string, unknown>) => {
  if (check.__typename === "StatusContext" || "context" in check)
    return text(check.state) || "pending";
  const status = text(check.status).toUpperCase();
  return status === "COMPLETED" ? text(check.conclusion) || "unknown" : status || "pending";
};

const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);

const readCheck = (check: Record<string, unknown>): ReportedCheck => {
  const suite = record(check.checkSuite);
  const run = record(suite.workflowRun);
  const workflow = count(record(run.workflow).databaseId);
  const createdAt = text(suite.createdAt) || text(check.createdAt);
  const completedAt = text(check.completedAt);
  return {
    name: text(check.name) || text(check.context) || "check",
    outcome: checkOutcome(check),
    ...(createdAt === "" ? {} : { createdAt }),
    ...(completedAt === "" ? {} : { completedAt }),
    ...(workflow === 0
      ? {}
      : {
          run: {
            workflow: String(workflow),
            event: text(run.event),
            number: count(run.runNumber),
            attempt: count(run.runAttempt),
          },
        }),
  };
};

/** One page of a check rollup, and the cursor of the next page when there is one. */
const readChecks = (contexts: Record<string, unknown>) => {
  const page = record(contexts.pageInfo);
  return {
    checks: list(contexts.nodes).map(readCheck),
    checksAfter: page.hasNextPage === true ? text(page.endCursor) || null : null,
  };
};

const newestRollupState = (rollup: Record<string, unknown>): string => {
  const contexts = record(rollup.contexts);
  const { checks } = readChecks(contexts);
  const newest = newestChecks(checks);
  if (newest.length === checks.length || record(contexts.pageInfo).hasNextPage !== false)
    return text(rollup.state);
  const unsettled = newest
    .map((check) => check.outcome.toLowerCase())
    .filter((outcome) => !PASSING.has(outcome));
  if (unsettled.length === 0) return "SUCCESS";
  return unsettled.every((outcome) => WAITING.has(outcome)) ? "PENDING" : "FAILURE";
};

// Later pages of the head commit's checks, pinned to that commit.
const CHECKS_PAGE_QUERY = `query($owner: String!, $repo: String!, $oid: GitObjectID!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    object(oid: $oid) { ... on Commit { statusCheckRollup { contexts(first: ${CHECKS_PAGE}, after: $after) {
      ${CHECK_FIELDS}
    } } } }
  }
}`;

/** A later page of checks, from CHECKS_PAGE_QUERY. */
const parseCheckPage = (stdout: string) =>
  readChecks(
    record(
      record(
        record(record(record(record(JSON.parse(stdout) as unknown).data).repository).object)
          .statusCheckRollup,
      ).contexts,
    ),
  );

const GITHUB_ATTACHMENT_URL_RE =
  /https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const MARKDOWN_MEDIA_URL_RE = /!\[[^\]]*\]\((https:\/\/[^)\s]+)\)/giu;
const HTML_MEDIA_SRC_RE = /<(?:img|video|source)\b[^>]*\bsrc=["'](https:\/\/[^"'\s]+)["']/giu;

/** Strips HTML comments (including unclosed ones) and fenced code blocks before proof extraction. */
const stripHiddenMarkdown = (body: string): string =>
  body
    .replace(/```[\s\S]*?(?:```|$)/gu, "")
    .replace(/~~~[\s\S]*?(?:~~~|$)/gu, "")
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, "");

/** Extracts verified screenshot/recording URLs from visible rendered PR body content only. */
export const extractBodyVisualProofs = (body: string): ReadonlyArray<string> => {
  const visible = stripHiddenMarkdown(body);
  if (visible.trim() === "") return [];
  const urls = new Set<string>();
  for (const match of visible.matchAll(GITHUB_ATTACHMENT_URL_RE)) {
    const candidate = match[0];
    if (nukoIsVisualProof(candidate)) urls.add(candidate);
  }
  for (const match of visible.matchAll(MARKDOWN_MEDIA_URL_RE)) {
    const candidate = match[1] ?? "";
    if (nukoIsVisualProof(candidate)) urls.add(candidate);
  }
  for (const match of visible.matchAll(HTML_MEDIA_SRC_RE)) {
    const candidate = match[1] ?? "";
    if (nukoIsVisualProof(candidate)) urls.add(candidate);
  }
  return [...urls];
};

/** Everything the facts need except the file list and Actions settings, from FACTS_QUERY. */
export const parsePullRequestQuery = (stdout: string) => {
  const repository = record(record(record(JSON.parse(stdout) as unknown).data).repository);
  const pull = record(repository.pullRequest);
  const target = record(record(pull.baseRef).target);
  const baseSha = /^[0-9a-f]{40}$/i.test(text(target.oid)) ? text(target.oid) : "";
  const rollup = record(
    record(record(list(record(pull.commits).nodes)[0]).commit).statusCheckRollup,
  );
  const { checks, checksAfter } = readChecks(record(rollup.contexts));
  const baseChangedAt = text(list(record(pull.timelineItems).nodes)[0]?.createdAt);
  // Check runs and commit statuses on the base commit: CI outside Actions reports as these.
  const baseReports =
    baseSha === ""
      ? null
      : list(record(target.checkSuites).nodes).reduce(
          (sum, suite) => sum + count(record(suite.checkRuns).totalCount),
          0,
        ) + list(record(target.status).contexts).length;
  return {
    url: text(pull.url),
    title: text(pull.title),
    bodyVisualProofs: extractBodyVisualProofs(text(pull.body)),
    state: text(pull.state) || "unknown",
    openedAt: text(pull.createdAt),
    isDraft: pull.isDraft === true,
    mergeable: text(pull.mergeable) || "UNKNOWN",
    headSha: text(pull.headRefOid),
    baseRef: text(pull.baseRefName),
    baseSha,
    changedFiles: count(pull.changedFiles),
    checks,
    checksAfter,
    ...(baseChangedAt === "" ? {} : { baseChangedAt }),
    defaultBranch: text(record(repository.defaultBranchRef).name),
    isPrivate: typeof repository.isPrivate === "boolean" ? repository.isPrivate : null,
    mergeQueue: typeof pull.isMergeQueueEnabled === "boolean" ? pull.isMergeQueueEnabled : null,
    baseReports,
  };
};

// `object` answers null for a missing path, where `Commit.file` fails the whole query.
const POLICY_QUERY = `query($owner: String!, $repo: String!, $expression: String!) {
  repository(owner: $owner, name: $repo) {
    object(expression: $expression) { ... on Tree { entries { name type mode object { ... on Blob { text } } } } }
  }
}`;

/**
 * Parses a `.github` tree query for `nuko-merge.json` and reports whether the lookup is safe to
 * cache: only an actual returned tree object (never a `null` commit/tree lookup or error) proves
 * absence or presence at an immutable commit SHA.
 */
const parseMergePolicyTreeWithCacheability = (
  stdout: string,
): { readonly outcome: LocalChecksPolicy; readonly cacheable: boolean } => {
  const response = record(JSON.parse(stdout) as unknown);
  if (response.errors !== undefined) return { outcome: ReadOutcome.unreadable(), cacheable: false };
  const tree = record(record(response.data).repository).object;
  if (tree === null) return { outcome: ReadOutcome.absent, cacheable: false };
  const entries = record(tree).entries;
  if (!Array.isArray(entries)) return { outcome: ReadOutcome.unreadable(), cacheable: false };
  const matches = list(entries).filter((item) => item.name === MERGE_POLICY_NAME);
  if (matches.length === 0) {
    return entries.every((entry) => typeof record(entry).name === "string")
      ? { outcome: ReadOutcome.absent, cacheable: true }
      : { outcome: ReadOutcome.unreadable(), cacheable: false };
  }
  const entry = matches[0]!;
  if (matches.length !== 1 || entry.type !== "blob" || entry.mode !== REGULAR_FILE_MODE) {
    return { outcome: ReadOutcome.unreadable(), cacheable: false };
  }
  const parsed = parseMergePolicy(text(record(entry.object).text));
  return parsed === null
    ? { outcome: ReadOutcome.unreadable(), cacheable: false }
    : { outcome: ReadOutcome.present(parsed), cacheable: true };
};

/** Only a successful lookup can establish that the repository has no policy. */
export const parseMergePolicyTree = (stdout: string): LocalChecksPolicy =>
  parseMergePolicyTreeWithCacheability(stdout).outcome;

const parsePullRequestFilePages = (stdout: string): ReadonlyArray<unknown> => {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    return (Array.isArray(parsed) ? parsed : []).flatMap((page) =>
      Array.isArray(page) ? page : [page],
    );
  } catch {
    // `gh api --paginate --jq '[...]'` emits one JSON array per line (one per page).
    const lines = stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    if (lines.length === 0) throw new SyntaxError("Empty pull request file list");
    return lines.flatMap((line) => {
      const page = JSON.parse(line) as unknown;
      return Array.isArray(page) ? page : [page];
    });
  }
};

/** The REST file list, paginated: it names where a renamed file came from without multi-MB patches. */
export const parsePullRequestFiles = (stdout: string): ReadonlyArray<MergeGateFile> => {
  const items = parsePullRequestFilePages(stdout);
  // Never attach unpinned patches from /pulls/{n}/files; workflow cost inspection pins patches to baseSha...headSha.
  return items.map(record).map((file) => ({
    path: text(file.filename),
    ...(text(file.previous_filename) === "" ? {} : { previousPath: text(file.previous_filename) }),
    additions: count(file.additions),
    deletions: count(file.deletions),
  }));
};

const FILE_REF_SHA_RE = /(?:[?&]ref=|\/raw\/)([0-9a-f]{40})(?:[/?#&]|$)/i;

const extractPullFileRefShas = (stdout: string): ReadonlyArray<string> => {
  const items = parsePullRequestFilePages(stdout);
  const refs: Array<string> = [];
  for (const raw of items) {
    const file = record(raw);
    // Deleted files point raw_url/contents_url at the parent commit where they last existed.
    if (text(file.status).toLowerCase() === "removed") continue;
    for (const candidate of [text(file.contents_url), text(file.raw_url)]) {
      const match = FILE_REF_SHA_RE.exec(candidate);
      if (match?.[1] !== undefined) refs.push(match[1].toLowerCase());
    }
  }
  return refs;
};

const CONVEX_SCHEMA_PATH_RE = /(^|\/)convex\/schema\.ts$/iu;

const parseRegularBlobOutcomeFromTree = (
  stdout: string,
  fileName: string,
):
  | { readonly readable: true; readonly text: string | null; readonly cacheable: boolean }
  | { readonly readable: false } => {
  const response = record(JSON.parse(stdout) as unknown);
  if (response.errors !== undefined) return { readable: false };
  const tree = record(record(response.data).repository).object;
  // Never cache absence when the commit/tree lookup itself returned null (e.g., unknown commit or missing parent dir).
  if (tree === null) return { readable: true, text: null, cacheable: false };
  const entries = record(tree).entries;
  if (!Array.isArray(entries)) return { readable: false };
  const matches = list(entries).filter((item) => item.name === fileName);
  if (matches.length === 0) {
    return entries.every((entry) => typeof record(entry).name === "string")
      ? { readable: true, text: null, cacheable: true }
      : { readable: false };
  }
  if (matches.length !== 1) return { readable: true, text: null, cacheable: true };
  const entry = matches[0]!;
  if (entry.type !== "blob" || entry.mode !== REGULAR_FILE_MODE) {
    return { readable: true, text: null, cacheable: true };
  }
  const blobObj = record(entry.object);
  return typeof blobObj.text === "string"
    ? { readable: true, text: blobObj.text, cacheable: true }
    : { readable: false };
};

const PULL_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/;

const readFailed = (message: string) => () => new NukoGhError({ message });

/** Owner, repository and number of a GitHub pull request URL, or null. */
export const parsePullRequestUrl = (url: string) => {
  const match = PULL_URL.exec(url.trim());
  return match === null ? null : { owner: match[1]!, repo: match[2]!, number: match[3]! };
};

const PROGRESS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
    state closedAt
    commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: ${CHECKS_PAGE}) {
      ${CHECK_FIELDS}
      checkRunCountsByState { state count }
      statusContextCountsByState { state count }
    } } } } }
  } }
}`;

export interface PullRequestProgress {
  /** OPEN, CLOSED or MERGED. */
  readonly state: string;
  /** The head commit's check rollup: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED, or null with no checks. */
  readonly checks: string | null;
  /** Every check on the head commit has finished, counted across all of them by state. */
  readonly checksDone: boolean;
  readonly cancelledAt: string | null;
  readonly endedAt: string | null;
}

const sameCheck = (left: ReportedCheck, right: ReportedCheck) =>
  left.name === right.name && left.run?.workflow === right.run?.workflow;

const isCancelled = ({ outcome }: ReportedCheck) => outcome.toLowerCase() === "cancelled";

const resultsOf = (checks: ReadonlyArray<ReportedCheck>) => {
  const counted = newestChecks(
    checks.filter(
      (check) =>
        !isCancelled(check) ||
        !checks.some((other) => sameCheck(other, check) && !isCancelled(other)),
    ),
  );
  const outcomes = counted
    .filter((check) => !isCancelled(check))
    .map(({ outcome }) => outcome.toLowerCase());
  const cancelled = counted.filter(isCancelled);
  const failed = outcomes.some((outcome) => !PASSING.has(outcome) && !WAITING.has(outcome));
  return {
    checksDone: counted.length > 0 && !outcomes.some((outcome) => WAITING.has(outcome)),
    checks: failed ? "FAILURE" : "SUCCESS",
    cancelledAt:
      failed || cancelled.length === 0
        ? null
        : cancelled.reduce(
            (latest, { completedAt = "" }) => (completedAt > latest ? completedAt : latest),
            "1970-01-01T00:00:00Z",
          ),
  };
};

// Check run and commit status states that still wait for a result.
const UNFINISHED_CHECK_STATES = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "PENDING",
  "EXPECTED",
]);

/** Reads PROGRESS_QUERY's answer; throws on a shape without the pull request's state. */
const parsePullRequestProgress = (
  stdout: string,
): {
  readonly progress: PullRequestProgress;
  readonly listed?: ReturnType<typeof readChecks> & { readonly headSha: string };
} => {
  const pull = record(
    record(record(record(JSON.parse(stdout) as unknown).data).repository).pullRequest,
  );
  const state = text(pull.state);
  if (state === "") throw new Error("missing state");
  const commit = record(record(list(record(pull.commits).nodes)[0]).commit);
  const rollup = commit.statusCheckRollup;
  const endedAt = text(pull.closedAt) || null;
  const none = { state, checks: null, checksDone: false, cancelledAt: null, endedAt };
  if (rollup == null) return { progress: none };
  const page = record(record(rollup).contexts);
  const listed = readChecks(page);
  if (record(page.pageInfo).hasNextPage === false && listed.checks.length > 0)
    return { progress: { ...none, ...resultsOf(listed.checks) } };
  const checks = newestRollupState(record(rollup)) || null;
  // A failure sets the rollup while other checks still run, so count unfinished checks too.
  const contexts = record(record(rollup).contexts);
  const counts = [
    ...list(contexts.checkRunCountsByState),
    ...list(contexts.statusContextCountsByState),
  ];
  const total = counts.reduce((sum, entry) => sum + count(entry.count), 0);
  const unfinished = counts
    .filter((entry) => UNFINISHED_CHECK_STATES.has(text(entry.state)))
    .reduce((sum, entry) => sum + count(entry.count), 0);
  const checksDone = total > 0 && unfinished === 0;
  return {
    progress: { ...none, checks, checksDone },
    ...(checksDone && checks !== "SUCCESS" && listed.checksAfter !== null
      ? { listed: { ...listed, headSha: text(commit.oid) } }
      : {}),
  };
};

// Like `gh pr view`, read every page of checks; one GitHub could not list counts as not passed.
const readEveryCheck = Effect.fn("Nuko.pullRequestChecks")(function* (
  repository: { readonly owner: string; readonly repo: string },
  headSha: string,
  first: { readonly checks: ReadonlyArray<ReportedCheck>; readonly checksAfter: string | null },
) {
  const gh = yield* NukoGh;
  const checks = [...first.checks];
  let after = first.checksAfter;
  if (headSha !== "") {
    while (after !== null) {
      const next = yield* gh
        .run([
          "api",
          "graphql",
          "-f",
          `query=${CHECKS_PAGE_QUERY}`,
          "-f",
          `owner=${repository.owner}`,
          "-f",
          `repo=${repository.repo}`,
          "-f",
          `oid=${headSha}`,
          "-f",
          `after=${after}`,
        ])
        .pipe(
          Effect.flatMap((stdout) =>
            Effect.try({
              try: () => parseCheckPage(stdout),
              catch: readFailed("gh returned checks Nuko could not read."),
            }),
          ),
        );
      checks.push(...next.checks);
      // A cursor that does not move would loop for ever: stop, and count the rest as unlisted.
      if (next.checksAfter === after) break;
      after = next.checksAfter;
    }
  }
  if (after !== null) checks.push({ name: "checks GitHub did not list", outcome: "unlisted" });
  return checks;
});

/** A pull request's state and check rollup in one small query, for conditions polled often. */
export const pullRequestProgress = Effect.fn("Nuko.pullRequestProgress")(function* (url: string) {
  const parsed = parsePullRequestUrl(url);
  if (parsed === null) {
    return yield* new NukoGhError({
      message: "Give the pull request as https://github.com/owner/repo/pull/N.",
    });
  }
  const gh = yield* NukoGh;
  const stdout = yield* gh.run([
    "api",
    "graphql",
    "-f",
    `query=${PROGRESS_QUERY}`,
    "-f",
    `owner=${parsed.owner}`,
    "-f",
    `repo=${parsed.repo}`,
    "-F",
    `number=${parsed.number}`,
  ]);
  const { progress, listed } = yield* Effect.try({
    try: () => parsePullRequestProgress(stdout),
    catch: readFailed("gh returned a pull request Nuko could not read."),
  });
  return listed === undefined
    ? progress
    : { ...progress, ...resultsOf(yield* readEveryCheck(parsed, listed.headSha, listed)) };
});

export const pullRequestFacts = Effect.fn("Nuko.pullRequestFacts")(function* (url: string) {
  const match = PULL_URL.exec(url.trim());
  if (match === null) {
    return yield* new NukoGhError({
      message: "Give the pull request as https://github.com/owner/repo/pull/N.",
    });
  }
  const [, owner, repo, number] = match;
  const gh = yield* NukoGh;
  const query = gh
    .run([
      "api",
      "graphql",
      "-f",
      `query=${FACTS_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${repo}`,
      "-F",
      `number=${number}`,
    ])
    .pipe(
      Effect.flatMap((stdout) =>
        Effect.try({
          try: () => parsePullRequestQuery(stdout),
          catch: readFailed("gh returned a pull request Nuko could not read."),
        }),
      ),
    );
  // Read from the base commit's tree, so the pull request under review cannot write its own
  // policy, and as a regular file, never through a symlink pointing outside .github/.
  const repoSlug = `${owner}/${repo}`;
  const localChecksPolicy = (baseSha: string): Effect.Effect<LocalChecksPolicy> => {
    if (!COMMIT_SHA_RE.test(baseSha)) return Effect.succeed(ReadOutcome.unreadable());
    const cacheKey = immutableBlobCacheKey(
      "policy",
      repoSlug,
      baseSha,
      `.github/${MERGE_POLICY_NAME}`,
    );
    const cached = readImmutableBlobCache(gh, cacheKey);
    if (cached?.kind === "policy") {
      return Effect.succeed(cached.value);
    }
    return gh
      .run([
        "api",
        "graphql",
        "-f",
        `query=${POLICY_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `repo=${repo}`,
        "-f",
        `expression=${baseSha}:.github`,
      ])
      .pipe(
        Effect.flatMap((stdout) =>
          Effect.try({
            try: () => parseMergePolicyTreeWithCacheability(stdout),
            catch: readFailed("gh returned a merge policy Nuko could not read."),
          }),
        ),
        Effect.map(({ outcome, cacheable }) => {
          if (cacheable && outcome._tag !== "unreadable") {
            writeImmutableBlobCache(gh, cacheKey, { kind: "policy", value: outcome });
          }
          return outcome;
        }),
        Effect.orElseSucceed(() => ReadOutcome.unreadable()),
      );
  };
  const files = gh
    .run([
      "api",
      "--paginate",
      `repos/${owner}/${repo}/pulls/${number}/files?per_page=100`,
      "--jq",
      "[.[] | {filename, previous_filename, additions, deletions, status, contents_url, raw_url}]",
    ])
    .pipe(
      Effect.flatMap((stdout) =>
        Effect.try({
          try: () => ({
            parsed: parsePullRequestFiles(stdout),
            refShas: extractPullFileRefShas(stdout),
          }),
          catch: readFailed("gh returned a file list Nuko could not read."),
        }),
      ),
    );
  const readRegularBlobAtCommit = (
    commitSha: string,
    filePath: string,
  ): Effect.Effect<string | null> => {
    const cacheable = COMMIT_SHA_RE.test(commitSha);
    const cacheKey = cacheable
      ? immutableBlobCacheKey("blob", repoSlug, commitSha, filePath)
      : null;
    if (cacheKey !== null) {
      const cached = readImmutableBlobCache(gh, cacheKey);
      if (cached?.kind === "blob") {
        return Effect.succeed(cached.value);
      }
    }
    const slashIdx = filePath.lastIndexOf("/");
    const dirExpr =
      slashIdx === -1 ? `${commitSha}:` : `${commitSha}:${filePath.slice(0, slashIdx)}`;
    const baseName = slashIdx === -1 ? filePath : filePath.slice(slashIdx + 1);
    return gh
      .run([
        "api",
        "graphql",
        "-f",
        `query=${POLICY_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `repo=${repo}`,
        "-f",
        `expression=${dirExpr}`,
      ])
      .pipe(
        Effect.flatMap((stdout) =>
          Effect.try({
            try: () => parseRegularBlobOutcomeFromTree(stdout, baseName),
            catch: readFailed("gh returned a schema tree Nuko could not read."),
          }),
        ),
        Effect.map((outcome) => {
          if (outcome.readable && outcome.cacheable && cacheKey !== null) {
            writeImmutableBlobCache(gh, cacheKey, { kind: "blob", value: outcome.text });
          }
          return outcome.readable ? outcome.text : null;
        }),
        Effect.orElseSucceed(() => null),
      );
  };
  const inspectConvexSchemaSafety = Effect.fn("Nuko.inspectConvexSchemaSafety")(function* (
    baseSha: string,
    headSha: string,
    changedFiles: ReadonlyArray<MergeGateFile>,
  ): Effect.fn.Return<ConvexSchemaSafety | undefined> {
    const schemaFiles = changedFiles.filter(
      (file) =>
        CONVEX_SCHEMA_PATH_RE.test(file.path) ||
        (file.previousPath !== undefined && CONVEX_SCHEMA_PATH_RE.test(file.previousPath)),
    );
    if (schemaFiles.length === 0) return undefined;
    if (!/^[0-9a-f]{40}$/i.test(baseSha) || !/^[0-9a-f]{40}$/i.test(headSha)) return "unsafe";
    let overall: ConvexSchemaSafety = "comment_only";
    for (const file of schemaFiles) {
      if (file.previousPath !== undefined) return "unsafe";
      const [baseText, headText] = yield* Effect.all(
        [readRegularBlobAtCommit(baseSha, file.path), readRegularBlobAtCommit(headSha, file.path)],
        { concurrency: "unbounded" },
      );
      if (baseText === null || headText === null) return "unsafe";
      const verdict = classifyConvexSchemaDiff(baseText, headText);
      if (verdict === "unsafe") {
        if (classifyConvexSchemaDiff(baseText, headText, true) !== "additive") return "unsafe";
        overall = "additive_money";
      }
      if (verdict === "additive" && overall === "comment_only") overall = "additive";
    }
    return overall;
  });
  // The file list is read after the base, as before: a pull request retargeted in between then
  // shows the new base with its files, or the old base, which the gate refuses.
  const withPolicy = query.pipe(
    Effect.flatMap(({ checksAfter, ...facts }) =>
      Effect.all(
        [
          localChecksPolicy(facts.baseSha),
          readEveryCheck({ owner: owner!, repo: repo! }, facts.headSha, {
            checks: facts.checks,
            checksAfter,
          }).pipe(Effect.provideService(NukoGh, gh)),
          files,
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.flatMap(([policy, checks, fileRead]) =>
          Effect.gen(function* () {
            const changed = fileRead.parsed;
            const expectedHead = facts.headSha.toLowerCase();
            if (expectedHead !== "" && fileRead.refShas.some((refSha) => refSha !== expectedHead)) {
              return yield* new NukoGhError({
                message: "Pull request head changed while reading its file list.",
              });
            }
            const convexSchemaSafety = yield* inspectConvexSchemaSafety(
              facts.baseSha,
              facts.headSha,
              changed,
            );
            return {
              ...facts,
              checks: newestChecks(checks),
              files: changed,
              localChecksPolicy: policy,
              ...(convexSchemaSafety === undefined ? {} : { convexSchemaSafety }),
            };
          }),
        ),
      ),
    ),
  );
  // A repository with Actions turned off has workflow files that never run (Nuko's own repository).
  const activeWorkflows = gh
    .run(["api", `repos/${owner}/${repo}/actions/permissions`, "--jq", ".enabled"])
    .pipe(
      Effect.flatMap((enabled) =>
        enabled.trim() === "true"
          ? gh.run([
              "api",
              `repos/${owner}/${repo}/actions/workflows?per_page=100`,
              "--jq",
              '[.workflows[] | select(.state == "active")] | length',
            ])
          : Effect.succeed("0"),
      ),
      Effect.map((stdout) => Number(stdout.trim())),
      Effect.orElseSucceed(() => Number.NaN),
    );
  const [facts, workflows] = yield* Effect.all([withPolicy, activeWorkflows], {
    concurrency: "unbounded",
  });
  const { baseReports, isPrivate, ...view } = facts;
  if (isPrivate !== null) {
    yield* recordKnownRepoVisibility(
      `${owner}/${repo}`,
      isPrivate ? "private" : "public",
      "github",
    );
  }
  // A base branch with no check or status has never had CI outside Actions.
  const repositoryHasCi =
    baseReports === null || !Number.isFinite(workflows) ? null : workflows > 0 || baseReports > 0;
  return { ...view, repositoryHasCi } satisfies PullRequestFacts;
});

export type OpenPullRequestState = "working" | "ready" | "blocked";

export interface OpenPullRequest {
  readonly url: string;
  readonly title: string;
  readonly repo: string;
  readonly state: OpenPullRequestState;
  readonly why: string;
  readonly updatedAt: string;
}

const OPEN_PRS_LIMIT = 50;

const OPEN_PRS_QUERY = `query { search(query: "is:pr is:open author:@me archived:false sort:updated-desc", type: ISSUE, first: ${OPEN_PRS_LIMIT}) { issueCount nodes { ... on PullRequest { url title isDraft mergeable reviewDecision updatedAt repository { nameWithOwner isPrivate } commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: ${CHECKS_PAGE}) { ${CHECK_FIELDS} } } } } } } } } }`;

/** Blocked needs a person or a fix; working is still moving; ready waits only for review or merge. */
export const classifyOpenPullRequest = (input: {
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly reviewDecision: string;
  readonly checks: string;
}): { readonly state: OpenPullRequestState; readonly why: string } => {
  const checks = input.checks.toUpperCase();
  if (input.mergeable.toUpperCase() === "CONFLICTING")
    return { state: "blocked", why: "merge conflicts" };
  if (checks === "FAILURE" || checks === "ERROR")
    return { state: "blocked", why: "checks failing" };
  if (input.reviewDecision.toUpperCase() === "CHANGES_REQUESTED") {
    return { state: "blocked", why: "changes requested" };
  }
  if (input.isDraft) return { state: "working", why: "draft" };
  if (checks === "PENDING" || checks === "EXPECTED")
    return { state: "working", why: "checks running" };
  return { state: "ready", why: checks === "SUCCESS" ? "checks passed" : "no checks" };
};

export const parseOpenPullRequests = (stdout: string) => {
  const search = record(record(record(JSON.parse(stdout) as unknown).data).search);
  const nodes = Array.isArray(search.nodes) ? search.nodes.map(record) : [];
  const pullRequests = nodes
    .filter((node) => text(node.url) !== "")
    .map((node): OpenPullRequest => {
      const commit = record(
        record(
          (Array.isArray(record(node.commits).nodes)
            ? (record(node.commits).nodes as unknown[])
            : []
          )[0],
        ).commit,
      );
      const { state, why } = classifyOpenPullRequest({
        isDraft: node.isDraft === true,
        mergeable: text(node.mergeable),
        reviewDecision: text(node.reviewDecision),
        checks: newestRollupState(record(commit.statusCheckRollup)),
      });
      return {
        url: text(node.url),
        title: text(node.title),
        repo: text(record(node.repository).nameWithOwner),
        state,
        why,
        updatedAt: text(node.updatedAt),
      };
    });
  return { pullRequests, total: count(search.issueCount) };
};

const parseOpenPullRequestVisibilities = (
  stdout: string,
): ReadonlyArray<{ readonly repo: string; readonly isPrivate: boolean }> => {
  const search = record(record(record(JSON.parse(stdout) as unknown).data).search);
  const nodes = Array.isArray(search.nodes) ? search.nodes.map(record) : [];
  const visibilities: Array<{ readonly repo: string; readonly isPrivate: boolean }> = [];
  for (const node of nodes) {
    const repo = record(node.repository);
    const slug = text(repo.nameWithOwner);
    if (slug !== "" && typeof repo.isPrivate === "boolean") {
      visibilities.push({ repo: slug, isPrivate: repo.isPrivate });
    }
  }
  return visibilities;
};

/** the owner's open pull requests across his repositories, newest change first. */
export const openPullRequests = Effect.gen(function* () {
  const gh = yield* NukoGh;
  const stdout = yield* gh.run(["api", "graphql", "-f", `query=${OPEN_PRS_QUERY}`]);
  const parsed = yield* Effect.try({
    try: () => ({
      result: parseOpenPullRequests(stdout),
      visibilities: parseOpenPullRequestVisibilities(stdout),
    }),
    catch: () =>
      new NukoGhError({ message: "gh returned a pull request list Nuko could not read." }),
  });
  for (const entry of parsed.visibilities) {
    yield* recordKnownRepoVisibility(entry.repo, entry.isPrivate ? "private" : "public", "github");
  }
  return parsed.result;
});

export interface ProjectPullRequestCheckSummary {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string;
}

export interface ProjectOpenPullRequest {
  readonly url: string;
  readonly title: string;
  readonly repo: string;
  readonly number: number;
  readonly author: string;
  readonly state: OpenPullRequestState;
  readonly why: string;
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly reviewDecision: string;
  readonly checksState: string;
  readonly headSha: string;
  readonly commentCount: number;
  readonly reviewCount: number;
  readonly reviewRequests?: ReadonlyArray<string> | undefined;
  readonly checkContexts?: ReadonlyArray<ProjectPullRequestCheckSummary> | undefined;
  readonly latestCommentUpdatedAt?: string | null | undefined;
  readonly latestReviewUpdatedAt?: string | null | undefined;
  readonly commentsDigest?: string | null | undefined;
  readonly reviewsDigest?: string | null | undefined;
  readonly updatedAt: string;
}

const PROJECT_OPEN_PRS_PER_REPO = 50;
const PROJECT_OPEN_PRS_TIMEOUT_MS = 10_000;
const PROJECT_PR_REVIEW_REQUESTS_LIMIT = 20;
const PROJECT_PR_COMMENTS_LIMIT = 50;
const PROJECT_PR_REVIEWS_LIMIT = 50;

const buildProjectOpenPullRequestsQuery = (repos: ReadonlyArray<string>): string => {
  const fields = repos.map((slug, index) => {
    const [owner, name] = slug.split("/");
    return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      nameWithOwner
      isPrivate
      pullRequests(states: [OPEN], first: ${PROJECT_OPEN_PRS_PER_REPO}, orderBy: { field: UPDATED_AT, direction: DESC }) {
        totalCount
        pageInfo { hasNextPage }
        nodes {
          url
          number
          title
          isDraft
          mergeable
          reviewDecision
          updatedAt
          headRefOid
          author { login }
          reviewRequests(first: ${PROJECT_PR_REVIEW_REQUESTS_LIMIT}) {
            totalCount
            pageInfo { hasNextPage }
            nodes {
              requestedReviewer {
                __typename
                ... on User { login }
                ... on Team { combinedSlug slug name }
                ... on EnterpriseTeam { slug name }
                ... on Bot { login }
                ... on Mannequin { login }
              }
            }
          }
          comments(first: ${PROJECT_PR_COMMENTS_LIMIT}) {
            totalCount
            pageInfo { hasNextPage }
            nodes { id updatedAt }
          }
          reviews(first: ${PROJECT_PR_REVIEWS_LIMIT}) {
            totalCount
            pageInfo { hasNextPage }
            nodes { id updatedAt state }
          }
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup {
                  state
                  contexts(first: ${CHECKS_PAGE}) { ${CHECK_FIELDS} }
                }
              }
            }
          }
        }
      }
    }`;
  });
  return `query {\n${fields.join("\n")}\n}`;
};

const parseRequestedReviewerLabel = (reviewer: Record<string, unknown>): string => {
  const typename = text(reviewer.__typename);
  const login = text(reviewer.login);
  if (login !== "") return login;
  if (typename === "EnterpriseTeam") {
    const slug = text(reviewer.slug);
    if (slug !== "") return `enterprise-team:${slug}`;
    const name = text(reviewer.name);
    if (name !== "") return `enterprise-team:${name}`;
    return "";
  }
  const combined = text(reviewer.combinedSlug);
  if (combined !== "") return `team:${combined}`;
  const slug = text(reviewer.slug);
  if (slug !== "") return `team:${slug}`;
  const name = text(reviewer.name);
  if (name !== "") return `team:${name}`;
  return "";
};

const parseProjectCheckContext = (ctx: Record<string, unknown>): ProjectPullRequestCheckSummary => {
  if (ctx.__typename === "StatusContext" || "context" in ctx) {
    return {
      name: text(ctx.context) || "status",
      status: "STATUS",
      conclusion: text(ctx.state).toUpperCase(),
    };
  }
  return {
    name: text(ctx.name) || "check",
    status: text(ctx.status).toUpperCase(),
    conclusion: text(ctx.conclusion).toUpperCase(),
  };
};

const compareCheckSummary = (
  a: ProjectPullRequestCheckSummary,
  b: ProjectPullRequestCheckSummary,
): number =>
  a.name.localeCompare(b.name) ||
  a.status.localeCompare(b.status) ||
  a.conclusion.localeCompare(b.conclusion);

const parseProjectOpenPullRequests = (
  stdout: string,
  repos: ReadonlyArray<string>,
): {
  readonly pullRequests: ReadonlyArray<ProjectOpenPullRequest>;
  readonly total: number;
  readonly complete: boolean;
  readonly visibilities: ReadonlyArray<{ readonly repo: string; readonly isPrivate: boolean }>;
} => {
  const response = record(JSON.parse(stdout) as unknown);
  if (response.errors !== undefined) {
    throw new Error("GraphQL query returned errors.");
  }
  const data = record(response.data);
  const pullRequests: Array<ProjectOpenPullRequest> = [];
  const visibilities: Array<{ readonly repo: string; readonly isPrivate: boolean }> = [];
  let total = 0;
  let complete = true;

  for (let index = 0; index < repos.length; index += 1) {
    const repoNode = data[`r${index}`];
    if (repoNode === null || repoNode === undefined || typeof repoNode !== "object") {
      complete = false;
      continue;
    }
    const repoObj = record(repoNode);
    const repoName = text(repoObj.nameWithOwner) || repos[index]!;
    if (typeof repoObj.isPrivate === "boolean") {
      visibilities.push({ repo: repoName, isPrivate: repoObj.isPrivate });
    }
    const prConn = record(repoObj.pullRequests);
    const hasValidTotal =
      typeof prConn.totalCount === "number" && Number.isFinite(prConn.totalCount);
    const hasValidNodes = Array.isArray(prConn.nodes);
    const repoTotal = hasValidTotal ? (prConn.totalCount as number) : 0;
    const rawNodes = hasValidNodes ? (prConn.nodes as ReadonlyArray<unknown>) : [];
    total += repoTotal;
    if (
      !hasValidTotal ||
      !hasValidNodes ||
      record(prConn.pageInfo).hasNextPage === true ||
      repoTotal > PROJECT_OPEN_PRS_PER_REPO
    ) {
      complete = false;
    }
    let validNodeCount = 0;
    for (const rawNode of rawNodes) {
      if (rawNode === null || typeof rawNode !== "object" || Array.isArray(rawNode)) {
        complete = false;
        continue;
      }
      const node = record(rawNode);
      const url = text(node.url);
      if (url === "") {
        complete = false;
        continue;
      }
      validNodeCount += 1;
      const commit = record(
        record(
          (Array.isArray(record(node.commits).nodes)
            ? (record(node.commits).nodes as unknown[])
            : []
          )[0],
        ).commit,
      );
      const rollup = record(commit.statusCheckRollup);
      const checksState = newestRollupState(rollup).toUpperCase();
      const contextsConn = record(rollup.contexts);
      if (record(contextsConn.pageInfo).hasNextPage === true) {
        complete = false;
      }
      const checkContexts = Array.isArray(contextsConn.nodes)
        ? newestChecks(
            contextsConn.nodes
              .filter(
                (ctx): ctx is Record<string, unknown> =>
                  ctx !== null && typeof ctx === "object" && !Array.isArray(ctx),
              )
              .map((ctx) => ({ ...readCheck(ctx), ctx })),
          )
            .map(({ ctx }) => parseProjectCheckContext(ctx))
            .sort(compareCheckSummary)
        : [];
      const reviewRequestsConn = record(node.reviewRequests);
      const hasValidReviewRequestsTotal =
        typeof reviewRequestsConn.totalCount === "number" &&
        Number.isFinite(reviewRequestsConn.totalCount);
      const rawReviewRequestNodes = Array.isArray(reviewRequestsConn.nodes)
        ? reviewRequestsConn.nodes
        : null;
      const reviewRequestsTotal = hasValidReviewRequestsTotal
        ? (reviewRequestsConn.totalCount as number)
        : 0;
      if (
        !hasValidReviewRequestsTotal ||
        rawReviewRequestNodes === null ||
        record(reviewRequestsConn.pageInfo).hasNextPage === true ||
        reviewRequestsTotal > rawReviewRequestNodes.length
      ) {
        complete = false;
      }
      const reviewRequests: Array<string> = [];
      for (const req of rawReviewRequestNodes ?? []) {
        if (req === null || typeof req !== "object" || Array.isArray(req)) {
          complete = false;
          continue;
        }
        const reviewerRaw = record(req).requestedReviewer;
        if (reviewerRaw === null || typeof reviewerRaw !== "object" || Array.isArray(reviewerRaw)) {
          complete = false;
          continue;
        }
        const label = parseRequestedReviewerLabel(record(reviewerRaw));
        if (label === "") {
          complete = false;
          continue;
        }
        reviewRequests.push(label);
      }
      reviewRequests.sort();

      const commentsConn = record(node.comments);
      const hasValidCommentTotal =
        typeof commentsConn.totalCount === "number" && Number.isFinite(commentsConn.totalCount);
      const commentCount = hasValidCommentTotal ? (commentsConn.totalCount as number) : 0;
      const commentNodes = Array.isArray(commentsConn.nodes) ? commentsConn.nodes : null;
      if (
        !hasValidCommentTotal ||
        commentNodes === null ||
        record(commentsConn.pageInfo).hasNextPage === true ||
        record(commentsConn.pageInfo).hasPreviousPage === true ||
        commentNodes.length < commentCount
      ) {
        complete = false;
      }
      const commentEntries: Array<string> = [];
      let latestCommentUpdatedAt: string | null = null;
      for (const rawComment of commentNodes ?? []) {
        if (rawComment === null || typeof rawComment !== "object" || Array.isArray(rawComment)) {
          complete = false;
          continue;
        }
        const commentObj = record(rawComment);
        const id = text(commentObj.id);
        const updatedAt = text(commentObj.updatedAt);
        if (id === "" || updatedAt === "") {
          complete = false;
        }
        commentEntries.push(`${id}|${updatedAt}`);
        if (
          updatedAt !== "" &&
          (latestCommentUpdatedAt === null || updatedAt > latestCommentUpdatedAt)
        ) {
          latestCommentUpdatedAt = updatedAt;
        }
      }
      commentEntries.sort();
      const commentsDigest =
        commentEntries.length === 0
          ? null
          : NodeCrypto.createHash("sha256").update(JSON.stringify(commentEntries)).digest("hex");

      const reviewsConn = record(node.reviews);
      const hasValidReviewTotal =
        typeof reviewsConn.totalCount === "number" && Number.isFinite(reviewsConn.totalCount);
      const reviewCount = hasValidReviewTotal ? (reviewsConn.totalCount as number) : 0;
      const reviewNodes = Array.isArray(reviewsConn.nodes) ? reviewsConn.nodes : null;
      if (
        !hasValidReviewTotal ||
        reviewNodes === null ||
        record(reviewsConn.pageInfo).hasNextPage === true ||
        record(reviewsConn.pageInfo).hasPreviousPage === true ||
        reviewNodes.length < reviewCount
      ) {
        complete = false;
      }
      const reviewEntries: Array<string> = [];
      let latestReviewUpdatedAt: string | null = null;
      for (const rawReview of reviewNodes ?? []) {
        if (rawReview === null || typeof rawReview !== "object" || Array.isArray(rawReview)) {
          complete = false;
          continue;
        }
        const reviewObj = record(rawReview);
        const id = text(reviewObj.id);
        const updatedAt = text(reviewObj.updatedAt);
        const state = text(reviewObj.state).toUpperCase();
        if (id === "" || updatedAt === "") {
          complete = false;
        }
        reviewEntries.push(`${id}|${updatedAt}|${state}`);
        if (
          updatedAt !== "" &&
          (latestReviewUpdatedAt === null || updatedAt > latestReviewUpdatedAt)
        ) {
          latestReviewUpdatedAt = updatedAt;
        }
      }
      reviewEntries.sort();
      const reviewsDigest =
        reviewEntries.length === 0
          ? null
          : NodeCrypto.createHash("sha256").update(JSON.stringify(reviewEntries)).digest("hex");

      const mergeable = text(node.mergeable).toUpperCase() || "UNKNOWN";
      const reviewDecision = text(node.reviewDecision).toUpperCase();
      const isDraft = node.isDraft === true;
      const { state, why } = classifyOpenPullRequest({
        isDraft,
        mergeable,
        reviewDecision,
        checks: checksState,
      });
      pullRequests.push({
        url,
        title: text(node.title),
        repo: repoName,
        number: count(node.number),
        author: text(record(node.author).login),
        state,
        why,
        isDraft,
        mergeable,
        reviewDecision,
        checksState,
        headSha: text(node.headRefOid),
        commentCount,
        reviewCount,
        reviewRequests,
        checkContexts,
        latestCommentUpdatedAt,
        latestReviewUpdatedAt,
        commentsDigest,
        reviewsDigest,
        updatedAt: text(node.updatedAt),
      });
    }
    if (repoTotal > validNodeCount || validNodeCount !== rawNodes.length) {
      complete = false;
    }
  }
  return { pullRequests, total, complete, visibilities };
};

/**
 * Batches open pull request lookups across a Bot's assigned GitHub repositories in one GraphQL
 * call so project-owning Bots can fingerprint PR check, review, comment, draft, and merge state.
 */
export const projectOpenPullRequests = Effect.fn("Nuko.projectOpenPullRequests")(function* (
  repos: ReadonlyArray<string>,
) {
  const seen = new Map<string, string>();
  for (const raw of repos) {
    const slug = raw.trim();
    if (!GITHUB_SLUG_RE.test(slug)) continue;
    const lower = slug.toLowerCase();
    if (!seen.has(lower)) seen.set(lower, slug);
  }
  const unique = [...seen.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  if (unique.length === 0) {
    return {
      open: [] as ReadonlyArray<ProjectOpenPullRequest>,
      total: 0,
      complete: true,
    };
  }
  const gh = yield* NukoGh;
  const query = buildProjectOpenPullRequestsQuery(unique);
  const stdout = yield* gh.run(["api", "graphql", "-f", `query=${query}`]).pipe(
    Effect.timeoutOrElse({
      duration: PROJECT_OPEN_PRS_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new NukoGhError({
            message: `GitHub did not answer within ${PROJECT_OPEN_PRS_TIMEOUT_MS / 1000} seconds.`,
          }),
        ),
    }),
  );
  const parsed = yield* Effect.try({
    try: () => parseProjectOpenPullRequests(stdout, unique),
    catch: () =>
      new NukoGhError({ message: "gh returned a project pull request list Nuko could not read." }),
  });
  for (const entry of parsed.visibilities) {
    yield* recordKnownRepoVisibility(entry.repo, entry.isPrivate ? "private" : "public", "github");
  }
  return {
    open: parsed.pullRequests,
    total: parsed.total,
    complete: parsed.complete,
  };
});
