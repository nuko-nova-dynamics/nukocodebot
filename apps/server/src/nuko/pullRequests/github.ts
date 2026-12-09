// @effect-diagnostics nodeBuiltinImport:off -- Runs the gh CLI the person is signed in to.
import * as NodeChildProcess from "node:child_process";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { nukoLoginPath } from "../loginPath.ts";
import { recordKnownRepoVisibility } from "../constitution/preAction.ts";
import * as ReadOutcome from "../readOutcome.ts";
import { classifyConvexSchemaDiff, type ConvexSchemaSafety } from "./convexSchemaSafety.ts";
import { type LocalChecksPolicy, type MergeGateFile, nukoIsVisualProof } from "./mergeGate.ts";

export class NukoGhError extends Schema.TaggedError<NukoGhError>()("NukoGhError", {
  message: Schema.String,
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

/** Runs `gh` on the login PATH. Tests replace it. */
export const NukoGh = Context.Reference<{
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<string, NukoGhError>;
}>("t3/nuko/pullRequests/NukoGh", {
  defaultValue: () => ({
    run: (args) =>
      nukoLoginPath().pipe(
        Effect.orElseSucceed(() => process.env.PATH ?? ""),
        Effect.flatMap((path) => execGh(args, path)),
      ),
  }),
});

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
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly changedFiles: number;
  readonly files: ReadonlyArray<MergeGateFile>;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly outcome: string }>;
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
          ... on CheckRun { name status conclusion }
          ... on StatusContext { context state }
        }`;

/** `{ "localChecks": ["vp run check:changed"] }`; anything else is invalid. */
export const parseMergePolicy = (content: string): ReadonlyArray<string> | null => {
  try {
    const checks = record(JSON.parse(content) as unknown).localChecks;
    if (!Array.isArray(checks)) return null;
    // One malformed entry voids the policy, so a half-read file never authorizes a merge.
    if (checks.length === 0) return null;
    if (!checks.every((name) => typeof name === "string" && name.trim() !== "")) return null;
    return checks as ReadonlyArray<string>;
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
      url title body state isDraft mergeable headRefOid baseRefName changedFiles isMergeQueueEnabled
      baseRef { target { oid ... on Commit {
        checkSuites(first: 100) { nodes { checkRuns { totalCount } } }
        status { contexts { state } }
      } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: ${CHECKS_PAGE}) {
        ${CHECK_FIELDS}
      } } } } }
    }
  }
}`;

type CheckFact = { readonly name: string; readonly outcome: string };

/** A check run's conclusion once it completed, else its status; a commit status's state. */
const checkOutcome = (check: Record<string, unknown>) => {
  if (check.__typename === "StatusContext" || "context" in check)
    return text(check.state) || "pending";
  const status = text(check.status).toUpperCase();
  return status === "COMPLETED" ? text(check.conclusion) || "unknown" : status || "pending";
};

const list = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);

/** One page of a check rollup, and the cursor of the next page when there is one. */
const readChecks = (contexts: Record<string, unknown>) => {
  const page = record(contexts.pageInfo);
  return {
    checks: list(contexts.nodes).map((check) => ({
      name: text(check.name) || text(check.context) || "check",
      outcome: checkOutcome(check),
    })),
    checksAfter: page.hasNextPage === true ? text(page.endCursor) || null : null,
  };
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
    isDraft: pull.isDraft === true,
    mergeable: text(pull.mergeable) || "UNKNOWN",
    headSha: text(pull.headRefOid),
    baseRef: text(pull.baseRefName),
    baseSha,
    changedFiles: count(pull.changedFiles),
    checks,
    checksAfter,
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

/** Only a successful lookup can establish that the repository has no policy. */
export const parseMergePolicyTree = (stdout: string): LocalChecksPolicy => {
  const response = record(JSON.parse(stdout) as unknown);
  if (response.errors !== undefined) return ReadOutcome.unreadable();
  const tree = record(record(response.data).repository).object;
  if (tree === null) return ReadOutcome.absent;
  const entries = record(tree).entries;
  if (!Array.isArray(entries)) return ReadOutcome.unreadable();
  const matches = list(entries).filter((item) => item.name === MERGE_POLICY_NAME);
  if (matches.length === 0) {
    return entries.every((entry) => typeof record(entry).name === "string")
      ? ReadOutcome.absent
      : ReadOutcome.unreadable();
  }
  const entry = matches[0]!;
  if (matches.length !== 1 || entry.type !== "blob" || entry.mode !== REGULAR_FILE_MODE) {
    return ReadOutcome.unreadable();
  }
  const parsed = parseMergePolicy(text(record(entry.object).text));
  return parsed === null ? ReadOutcome.unreadable() : ReadOutcome.present(parsed);
};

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

const parseRegularBlobFromTree = (stdout: string, fileName: string): string | null => {
  const response = record(JSON.parse(stdout) as unknown);
  if (response.errors !== undefined) return null;
  const tree = record(record(response.data).repository).object;
  if (tree === null) return null;
  const entries = record(tree).entries;
  if (!Array.isArray(entries)) return null;
  const matches = list(entries).filter((item) => item.name === fileName);
  if (matches.length !== 1) return null;
  const entry = matches[0]!;
  if (entry.type !== "blob" || entry.mode !== REGULAR_FILE_MODE) return null;
  const blobObj = record(entry.object);
  return typeof blobObj.text === "string" ? blobObj.text : null;
};

const PULL_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)\/?$/;

const readFailed = (message: string) => () => new NukoGhError({ message });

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
  const localChecksPolicy = (baseSha: string): Effect.Effect<LocalChecksPolicy> =>
    baseSha === ""
      ? Effect.succeed(ReadOutcome.unreadable())
      : gh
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
                try: () => parseMergePolicyTree(stdout),
                catch: readFailed("gh returned a merge policy Nuko could not read."),
              }),
            ),
            Effect.orElseSucceed(() => ReadOutcome.unreadable()),
          );
  // Like `gh pr view`, read every page of checks; one GitHub could not list counts as not passed.
  const allChecks = Effect.fn("Nuko.pullRequestChecks")(function* (
    headSha: string,
    first: { readonly checks: ReadonlyArray<CheckFact>; readonly checksAfter: string | null },
  ) {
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
            `owner=${owner}`,
            "-f",
            `repo=${repo}`,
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
  const readRegularBlobAtCommit = (commitSha: string, filePath: string): Effect.Effect<string | null> => {
    const slashIdx = filePath.lastIndexOf("/");
    const dirExpr = slashIdx === -1 ? `${commitSha}:` : `${commitSha}:${filePath.slice(0, slashIdx)}`;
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
            try: () => parseRegularBlobFromTree(stdout, baseName),
            catch: readFailed("gh returned a schema tree Nuko could not read."),
          }),
        ),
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
      if (verdict === "unsafe") return "unsafe";
      if (verdict === "additive") overall = "additive";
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
          allChecks(facts.headSha, { checks: facts.checks, checksAfter }),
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
              checks,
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

const OPEN_PRS_QUERY = `query { search(query: "is:pr is:open author:@me archived:false sort:updated-desc", type: ISSUE, first: ${OPEN_PRS_LIMIT}) { issueCount nodes { ... on PullRequest { url title isDraft mergeable reviewDecision updatedAt repository { nameWithOwner isPrivate } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } } }`;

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
        checks: text(record(commit.statusCheckRollup).state),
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

/** Julio's open pull requests across his repositories, newest change first. */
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
