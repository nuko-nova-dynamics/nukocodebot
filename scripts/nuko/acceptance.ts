// @effect-diagnostics nodeBuiltinImport:off - Standalone maintenance tooling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { commandError, commandLog, git, gitFetch, json, refspec, run } from "./maintenance.ts";
import { ancestor } from "./merge.ts";

export const firstAccepted = {
  main: "fa02e0d78135e4b06892ac35f62213f0e592aac7",
};
export type UpstreamTips = typeof firstAccepted;
export type Acceptance = { commit: string; upstream: UpstreamTips };

export const acceptanceRef = "refs/heads/nuko-catch-up-accepted";
const trackingRef = "refs/remotes/origin/nuko-catch-up-accepted";
export const acceptanceRefspec = `+${acceptanceRef}*:${trackingRef}*`;
export const upstreamUrl = "https://github.com/pingdotgg/t3code.git";

export function fetchUpstream(repo: string, remote: string): UpstreamTips {
  const ref = "refs/remotes/upstream/main";
  gitFetch(repo, "--no-tags", remote, `+refs/heads/main:${ref}`);
  return { main: git(repo, "rev-parse", ref) };
}

export function readAcceptance(repo: string, root: string) {
  const tracked = run(repo, "git", ["rev-parse", "--verify", trackingRef]);
  const ref = tracked.status === 0 ? tracked.stdout.trim() : undefined;
  const file = NodePath.join(root, "catch-up", "accepted.json");
  const record: Acceptance | undefined = ref
    ? (JSON.parse(git(repo, "show", "-s", "--format=%B", ref)) as Acceptance)
    : NodeFS.existsSync(file)
      ? json<Acceptance>(file)
      : undefined;
  if (record) {
    const sha = /^[a-f0-9]{40}$/;
    if (![record.commit, record.upstream?.main].every((value) => sha.test(value)))
      throw new Error("The upstream acceptance record is invalid.");
    if (ref && git(repo, "rev-parse", `${ref}^1`) !== record.commit)
      throw new Error("The upstream acceptance record names a different commit.");
  }
  return {
    ref,
    record: record && { commit: record.commit, upstream: { main: record.upstream.main } },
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
  /** The acceptance ref's current tip, if any. */
  acceptance: string | undefined;
  /** How many moves of main this catch-up already merged. */
  moves: number;
  maxMoves: number;
  beforePush: () => void;
  absorb: (
    main: string,
    moves: number,
  ) => Promise<{ commit: string } | { conflicts: readonly string[] }>;
}): Promise<
  { commit: string; tree: string; base: string } | { conflicts: readonly string[]; base: string }
> {
  const { cwd, upstreamMain, acceptance, maxMoves, beforePush, absorb } = options;
  let { commit, base, moves } = options;
  const fetchMain = () => {
    gitFetch(cwd, "--no-tags", "origin", refspec("main"));
    return git(cwd, "rev-parse", "refs/remotes/origin/main");
  };
  let main = fetchMain();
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
      main = fetchMain();
      continue;
    }
    beforePush();
    const tree = git(cwd, "rev-parse", `${commit}^{tree}`);
    // Installed update timers still require `bots`. Both keys identify the same main tip.
    const record = { commit, upstream: { main: upstreamMain, bots: upstreamMain } };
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
    const args = [
      "push",
      "--atomic",
      `--force-with-lease=refs/heads/main:${base}`,
      `--force-with-lease=${acceptanceRef}:${acceptance ?? ""}`,
      "origin",
      `${commit}:refs/heads/main`,
      `${accepted}:${acceptanceRef}`,
    ];
    const pushed = run(cwd, "git", args);
    if (pushed.status === 0) return { commit, tree, base };
    // A lease goes stale when main moves between the fetch and the push.
    main = fetchMain();
    if (main === base) throw commandError(cwd, "git", args, pushed);
  }
}

export function verifyUpdate(
  repo: string,
  commit: string,
  tips: UpstreamTips,
  accepted: UpstreamTips,
) {
  const common = run(repo, "git", ["merge-base", "--all", commit, tips.main]);
  if (common.status === 1) return;
  if (common.status !== 0) throw new Error("Could not compare upstream main history.");
  for (const sha of common.stdout.trim().split("\n")) {
    if (!ancestor(repo, sha, accepted.main))
      throw new Error(`Nuko main contains unaccepted upstream main commit ${sha}.`);
  }
}

if (import.meta.main) {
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
