// oxlint-disable effecttsgo/node-builtin-import -- Standalone maintenance tooling.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  atomicJson,
  commandError,
  commandLog,
  git,
  gitFetch,
  json,
  recordFailure,
  refspec,
  run,
} from "./maintenance.ts";
import { ancestor } from "./merge.ts";

export const firstAccepted = {
  main: "fa02e0d78135e4b06892ac35f62213f0e592aac7",
};
export type UpstreamTips = typeof firstAccepted;
export type Acceptance = { commit: string; upstream: UpstreamTips; night?: string };
export type Tested = { readonly on: string; readonly run?: string };
const nightPattern = /^\d{4}-\d{2}-\d{2}$/;

export function nightAlreadyAccepted(options: {
  readonly event: string | undefined;
  readonly night: string;
  readonly record: { readonly night?: string; readonly upstream?: UpstreamTips } | undefined;
}) {
  return options.event === "schedule" && options.record?.night === options.night;
}

export const acceptanceRef = "refs/heads/nuko-catch-up-accepted";
const trackingRef = "refs/remotes/origin/nuko-catch-up-accepted";
export const acceptanceRefspec = `+${acceptanceRef}*:${trackingRef}*`;
export const upstreamUrl = "https://github.com/pingdotgg/t3code.git";

export function fetchUpstream(repo: string, remote: string): UpstreamTips {
  const ref = "refs/remotes/upstream/main";
  gitFetch(repo, "--no-tags", remote, `+refs/heads/main:${ref}`);
  return { main: git(repo, "rev-parse", ref) };
}

function readTrackedAcceptance(repo: string) {
  const tracked = run(repo, "git", ["rev-parse", "--verify", trackingRef]);
  const ref = tracked.status === 0 ? tracked.stdout.trim() : undefined;
  const record: Acceptance | undefined = ref
    ? (JSON.parse(git(repo, "show", "-s", "--format=%B", ref)) as Acceptance)
    : undefined;
  if (record) {
    const sha = /^[a-f0-9]{40}$/;
    if (![record.commit, record.upstream?.main].every((value) => sha.test(value)))
      throw new Error("The upstream acceptance record is invalid.");
    if (record.night !== undefined && !nightPattern.test(record.night))
      throw new Error("The upstream acceptance record is invalid.");
    if (ref && git(repo, "rev-parse", `${ref}^1`) !== record.commit)
      throw new Error("The upstream acceptance record names a different commit.");
  }
  return {
    ref,
    record: record && {
      commit: record.commit,
      upstream: { main: record.upstream.main },
      ...(record.night === undefined ? {} : { night: record.night }),
    },
  };
}

export function readAcceptance(repo: string, root: string) {
  const tracked = readTrackedAcceptance(repo);
  if (tracked.ref) return tracked;
  const file = NodePath.join(root, "catch-up", "accepted.json");
  const record: Acceptance | undefined = NodeFS.existsSync(file)
    ? json<Acceptance>(file)
    : undefined;
  if (record) {
    const sha = /^[a-f0-9]{40}$/;
    if (![record.commit, record.upstream?.main].every((value) => sha.test(value)))
      throw new Error("The upstream acceptance record is invalid.");
    if (record.night !== undefined && !nightPattern.test(record.night))
      throw new Error("The upstream acceptance record is invalid.");
  }
  return {
    ref: undefined,
    record: record && {
      commit: record.commit,
      upstream: { main: record.upstream.main },
      ...(record.night === undefined ? {} : { night: record.night }),
    },
  };
}

/**
 * Pushes a verified catch-up merge and its acceptance record to Nuko main. Commits can land on
 * main while the merge verifies; each time, `absorb` merges the new main into the merge and
 * verifies again, and the push leases the main the merge now contains. It gives up after
 * `maxMoves` such merges. Returns the published merge, or the paths a merge left unresolved.
 */
export async function publishCatchUp(options: {
  cwd: string;
  commit: string;
  /** The Nuko main `commit` contains. */
  base: string;
  upstreamMain: string;
  night: string;
  /** The acceptance ref's current tip, if any. */
  acceptance: string | undefined;
  /** How many moves of main this catch-up already merged. */
  moves: number;
  maxMoves: number;
  tested?: () => Tested | undefined;
  beforePush: () => void;
  absorb: (
    main: string,
    moves: number,
  ) => Promise<{ commit: string } | { conflicts: readonly string[] }>;
  dryRun?: boolean;
}): Promise<
  | { commit: string; tree: string; base: string; push?: string[] }
  | { conflicts: readonly string[]; base: string }
> {
  const { cwd, upstreamMain, maxMoves, beforePush, absorb } = options;
  let { commit, base, moves, acceptance } = options;
  const fetchRefs = () => {
    gitFetch(cwd, "--no-tags", "--prune", "origin", refspec("main"), acceptanceRefspec);
    return {
      main: git(cwd, "rev-parse", "refs/remotes/origin/main"),
      tracked: readTrackedAcceptance(cwd),
    };
  };
  let { main, tracked } = fetchRefs();
  for (;;) {
    if (main !== base) {
      if (!ancestor(cwd, base, main))
        throw new Error(`Nuko main no longer contains ${base}, the main this catch-up merged.`);
      if (moves >= maxMoves)
        throw new Error(
          `Nuko main moved ${moves + 1} times while this catch-up verified, so it stopped after merging ${moves} of them. Main keeps its own commits; the next night's catch-up starts over.`,
        );
      moves += 1;
      const absorbed = await absorb(main, moves);
      if ("conflicts" in absorbed) return { conflicts: absorbed.conflicts, base: main };
      if (![main, upstreamMain].every((parent) => ancestor(cwd, parent, absorbed.commit)))
        throw new Error("The verified commit does not contain Nuko main and upstream main.");
      commit = absorbed.commit;
      base = main;
      ({ main, tracked } = fetchRefs());
      continue;
    }
    if (tracked.ref !== acceptance) {
      if (acceptance && !tracked.ref)
        throw new Error("The upstream acceptance ref disappeared from origin.");
      if (tracked.record) {
        if (!ancestor(cwd, tracked.record.commit, commit))
          throw new Error(
            `The upstream acceptance record moved to ${tracked.record.commit}, which is not in Nuko main ${base}.`,
          );
        if (!ancestor(cwd, tracked.record.upstream.main, upstreamMain))
          throw new Error(
            `A newer upstream main commit (${tracked.record.upstream.main}) was already accepted.`,
          );
      }
      acceptance = tracked.ref;
    }
    beforePush();
    const { tree, accepted } = acceptanceCommit(
      cwd,
      commit,
      upstreamMain,
      acceptance,
      options.night,
      options.tested?.(),
    );
    const args = [
      "push",
      "--no-follow-tags",
      "--atomic",
      `--force-with-lease=refs/heads/main:${base}`,
      `--force-with-lease=${acceptanceRef}:${acceptance ?? ""}`,
      "origin",
      `${commit}:refs/heads/main`,
      `${accepted}:${acceptanceRef}`,
    ];
    if (options.dryRun) return { commit, tree, base, push: args };
    const pushed = run(cwd, "git", args);
    if (pushed.status === 0) return { commit, tree, base };
    // A lease goes stale when main or the acceptance ref moves between the fetch and the push.
    const next = fetchRefs();
    if (next.main === base && next.tracked.ref === acceptance)
      throw commandError(cwd, "git", args, pushed);
    ({ main, tracked } = next);
  }
}

function acceptanceCommit(
  cwd: string,
  commit: string,
  upstreamMain: string,
  acceptance: string | undefined,
  night: string,
  tested: Tested | undefined,
) {
  if (!nightPattern.test(night)) throw new Error("The acceptance night must be YYYY-MM-DD.");
  const tree = git(cwd, "rev-parse", `${commit}^{tree}`);
  // Installed update timers still require `bots`. Both keys identify the same main tip.
  const record = {
    commit,
    upstream: { main: upstreamMain, bots: upstreamMain },
    night,
    ...(tested === undefined ? {} : { tested }),
  };
  const accepted = git(
    cwd,
    "commit-tree",
    tree,
    "-p",
    commit,
    ...(acceptance ? ["-p", acceptance] : []),
    "-m",
    JSON.stringify(record),
  );
  return { tree, accepted };
}

/** Publishes the acceptance record for `commit`, already on Nuko main, without moving main. */
export function publishAcceptance(
  cwd: string,
  commit: string,
  upstreamMain: string,
  acceptance: string | undefined,
  night: string,
  tested?: Tested,
) {
  const { accepted } = acceptanceCommit(cwd, commit, upstreamMain, acceptance, night, tested);
  const args = [
    "push",
    "--no-follow-tags",
    `--force-with-lease=${acceptanceRef}:${acceptance ?? ""}`,
    "origin",
    `${accepted}:${acceptanceRef}`,
  ];
  const pushed = run(cwd, "git", args);
  if (pushed.status !== 0) throw commandError(cwd, "git", args, pushed);
}

function mergeBases(repo: string, commit: string, upstreamMain: string) {
  const common = run(repo, "git", ["merge-base", "--all", commit, upstreamMain]);
  if (common.status === 1) return [];
  if (common.status !== 0) throw new Error("Could not compare upstream main history.");
  return common.stdout.trim().split("\n").filter(Boolean);
}

export function hasUnacceptedUpstream(
  repo: string,
  commit: string,
  upstreamMain: string,
  accepted: string,
) {
  return mergeBases(repo, commit, upstreamMain).some((sha) => !ancestor(repo, sha, accepted));
}

/**
 * The upstream main commit to accept for Nuko main `commit`: the newest upstream main history it
 * contains. Undefined when `accepted` already includes that history.
 */
export function containedUpstream(
  repo: string,
  commit: string,
  upstreamMain: string,
  accepted: string,
) {
  const bases = mergeBases(repo, commit, upstreamMain);
  if (bases.every((sha) => ancestor(repo, sha, accepted))) return undefined;
  if (bases.length !== 1)
    throw new Error(
      `Nuko main contains upstream main history with ${bases.length} merge bases. Let the nightly catch-up merge upstream main.`,
    );
  const newest = bases[0]!;
  if (!ancestor(repo, accepted, newest))
    throw new Error(
      `Upstream main ${newest} in Nuko main does not include the last accepted commit ${accepted}.`,
    );
  return newest;
}

export const acceptCommand = "~/.nuko/maintenance/nightly.sh accept";

export function verifyUpdate(
  repo: string,
  commit: string,
  tips: UpstreamTips,
  accepted: UpstreamTips,
) {
  for (const sha of mergeBases(repo, commit, tips.main)) {
    if (!ancestor(repo, sha, accepted.main))
      throw new Error(
        `Nuko main contains unaccepted upstream main commit ${sha}. Run \`${acceptCommand}\` on a Nuko host to verify and accept it now; otherwise the nightly catch-up accepts it.`,
      );
  }
}

export type CheckState = "passed" | "failed" | "waiting";
type Contexts = ReadonlyArray<{
  readonly name?: string;
  readonly conclusion?: string | null;
  readonly startedAt?: string | null;
  readonly context?: string;
  readonly state?: string;
  readonly createdAt?: string;
}>;

function latest(contexts: Contexts, name: string) {
  const runs = contexts
    .filter((entry) => (entry.name ?? entry.context) === name)
    .toSorted((a, b) =>
      (a.startedAt ?? a.createdAt ?? "").localeCompare(b.startedAt ?? b.createdAt ?? ""),
    );
  return runs.at(-1)?.conclusion ?? runs.at(-1)?.state;
}

export function checkState(contexts: Contexts, required: string): CheckState {
  const outcome = latest(contexts, required);
  if (outcome === "SUCCESS") return "passed";
  return outcome === undefined || outcome === "PENDING" || outcome === "EXPECTED"
    ? "waiting"
    : "failed";
}

export function readChecks(repo: string, commits: ReadonlyArray<string>) {
  const origin = git(repo, "remote", "get-url", "origin");
  const [, owner, name] = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(origin) ?? [];
  if (!owner || !name) throw new Error("Nuko's origin is not a GitHub repository.");
  const fields =
    "...on Commit{statusCheckRollup{contexts(first:100){nodes{...on CheckRun{name conclusion startedAt} ...on StatusContext{context state createdAt}}}}}";
  const query = `query{repository(owner:"${owner}",name:"${name}"){${commits
    .map((sha, index) => `c${index}:object(oid:"${sha}"){${fields}}`)
    .join(" ")}}}`;
  const answer = run(repo, "gh", ["api", "graphql", "-f", `query=${query}`], process.env, 30_000);
  if (answer.status !== 0) throw commandError(repo, "gh", ["api", "graphql"], answer);
  const { repository } = (
    JSON.parse(answer.stdout) as {
      data: {
        repository: Record<
          string,
          { statusCheckRollup?: { contexts: { nodes: Contexts } } | null } | null
        >;
      };
    }
  ).data;
  return commits.map(
    (_, index) => repository[`c${index}`]?.statusCheckRollup?.contexts.nodes ?? [],
  );
}

const requiredChecks = (repo: string) =>
  (
    JSON.parse(git(repo, "show", "origin/main:.github/nuko-merge.json")) as {
      requiredStatuses?: unknown;
    }
  ).requiredStatuses;

const redConclusions = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"];

export function reportRedCatchUp(
  root: string,
  repo: string,
  { at, logPath }: { at: string; logPath: string },
  read = readChecks,
) {
  type Published = { commit: string; night: string; upstream: { main: string } };
  const folder = NodePath.join(root, "catch-up");
  const accepted = NodePath.join(folder, "accepted.json");
  const file = NodePath.join(folder, "github-results.json");
  if (!NodeFS.existsSync(accepted)) return;
  const published = json<Published>(accepted);
  const saved = NodeFS.existsSync(file)
    ? json<{ last: string; open: Published[] }>(file)
    : { last: "", open: [] };
  const open = saved.last === published.commit ? saved.open : [...saved.open, published].slice(-5);
  if (open.length === 0) return;
  const save = (left: Published[]) => atomicJson(file, { last: published.commit, open: left });
  save(open);
  const required = requiredChecks(repo);
  if (!Array.isArray(required)) return;
  const results = read(
    repo,
    open.map(({ commit }) => commit),
  );
  const waiting = open.filter(({ commit, night, upstream }, index) => {
    const checks = results[index] ?? [];
    const states = required.map((name) => checkState(checks, String(name)));
    if (states.includes("waiting")) return true;
    if (!states.includes("failed")) return false;
    const names = new Set(checks.flatMap((entry) => entry.name ?? entry.context ?? []));
    const red = [...names].filter((name) => redConclusions.includes(latest(checks, name) ?? ""));
    recordFailure(root, "github-checks", {
      id: NodeCrypto.randomUUID(),
      night,
      at,
      status: "failed",
      step: null,
      reason: red.join(", "),
      logPath,
      commit,
      upstream: { main: upstream.main },
    });
    return false;
  });
  save(waiting);
}

export function newestPassed(repo: string, installed: string | undefined, read = readChecks) {
  const list = (...args: Array<string>) =>
    git(repo, "rev-list", ...args, installed ? `${installed}..origin/main` : "origin/main")
      .split("\n")
      .filter(Boolean);
  const descendants = installed ? new Set(list("--ancestry-path")) : undefined;
  const commits = list("--first-parent", "--max-count=200").filter(
    (sha) => descendants?.has(sha) ?? true,
  );
  if (commits.length === 0) return { reason: "Nuko main has nothing newer." };
  let required: unknown;
  let checks: ReadonlyArray<Contexts>;
  try {
    required = requiredChecks(repo);
    checks = read(repo, commits);
  } catch {
    return { reason: "GitHub's check results could not be read, so this waits for the next run." };
  }
  if (!Array.isArray(required) || required.length === 0)
    return { reason: ".github/nuko-merge.json on Nuko main names no required checks." };
  const names = required.map(String);
  const reasons: Array<string> = [];
  for (const [index, commit] of commits.entries()) {
    const open = names
      .map((name) => ({ name, state: checkState(checks[index] ?? [], name) }))
      .filter(({ state }) => state !== "passed");
    if (open.length === 0) return { commit, reason: reasons.join("; ") };
    reasons.push(
      `${commit.slice(0, 10)}: ${open.map(({ name, state }) => `${name} ${state}`).join(", ")}`,
    );
  }
  return {
    reason: `No newer commit on Nuko main has passed its checks. ${reasons.slice(0, 5).join("; ")}`,
  };
}

if (import.meta.main && process.argv[2] === "newest-passed") {
  const [repo, installed] = process.argv.slice(3);
  if (!repo) throw new Error("Supply the checkout.");
  const { commit, reason } = newestPassed(repo, installed || undefined);
  if (reason) process.stderr.write(`${reason}\n`);
  if (commit) process.stdout.write(`${commit}\n`);
  else process.exitCode = 3;
} else if (import.meta.main) {
  const [repo, commit, root] = process.argv.slice(2);
  if (!repo || !commit || !root) throw new Error("Supply the checkout, commit and Nuko data path.");

  try {
    gitFetch(repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
    const tips = fetchUpstream(repo, upstreamUrl);
    verifyUpdate(repo, commit, tips, readAcceptance(repo, root).record?.upstream ?? firstAccepted);
  } catch (error) {
    const details = commandLog(error);
    if (details) process.stderr.write(`${details}\n`);
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
