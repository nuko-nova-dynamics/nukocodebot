// @effect-diagnostics nodeBuiltinImport:off - Standalone maintenance tooling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { git, json, run } from "./maintenance.ts";
import { ancestor } from "./merge.ts";

export const firstAccepted = {
  bots: "9463416ae27924b34435809a684c5ed2666f2c01",
  main: "fa02e0d78135e4b06892ac35f62213f0e592aac7",
};
export type UpstreamTips = typeof firstAccepted;
export type Acceptance = { commit: string; upstream: UpstreamTips };

export const acceptanceRef = "refs/heads/nuko-catch-up-accepted";
const trackingRef = "refs/remotes/origin/nuko-catch-up-accepted";
export const acceptanceRefspec = `+${acceptanceRef}*:${trackingRef}*`;
export const upstreamRefs = {
  bots: "feat/coordinators-v2",
  main: "main",
};
export const upstreamNames = ["bots", "main"] as const;
export const upstreamUrl = "https://github.com/pingdotgg/t3code.git";

export function fetchUpstream(repo: string, remote: string): UpstreamTips {
  const ref = (name: string) => `refs/remotes/upstream/${name}`;
  const fetch = (name: string) =>
    git(repo, "fetch", "--no-tags", remote, `+refs/heads/${name}:${ref(name)}`);
  fetch(upstreamRefs.main);
  const main = git(repo, "rev-parse", ref(upstreamRefs.main));
  // Upstream deleted its bots branch on 2026-11-29. While it is absent there is one upstream
  // line, so the bots tip is main's; a branch that comes back is followed again.
  const listed = run(repo, "git", ["ls-remote", "--heads", remote, upstreamRefs.bots]);
  if (listed.status !== 0) throw new Error("Could not list upstream branches.");
  if (listed.stdout.trim() === "") return { bots: main, main };
  fetch(upstreamRefs.bots);
  return { bots: git(repo, "rev-parse", ref(upstreamRefs.bots)), main };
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
    if (
      ![record.commit, record.upstream?.bots, record.upstream?.main].every((value) =>
        sha.test(value),
      )
    )
      throw new Error("The upstream acceptance record is invalid.");
    if (ref && git(repo, "rev-parse", `${ref}^1`) !== record.commit)
      throw new Error("The upstream acceptance record names a different commit.");
  }
  return { ref, record };
}

export function verifyUpdate(
  repo: string,
  commit: string,
  tips: UpstreamTips,
  accepted: UpstreamTips,
) {
  for (const name of upstreamNames) {
    const common = run(repo, "git", ["merge-base", "--all", commit, tips[name]]);
    if (common.status === 1) continue;
    if (common.status !== 0) throw new Error(`Could not compare upstream ${name} history.`);
    for (const sha of common.stdout.trim().split("\n")) {
      // Upstream rebases its bots branch onto its main, so a commit Nuko shares with one line
      // may have been accepted through the other.
      if (!upstreamNames.some((line) => ancestor(repo, sha, accepted[line])))
        throw new Error(`Nuko main contains unaccepted upstream ${name} commit ${sha}.`);
    }
  }
}

if (import.meta.main) {
  const [repo, commit, root] = process.argv.slice(2);
  if (!repo || !commit || !root) throw new Error("Supply the checkout, commit and Nuko data path.");

  try {
    git(repo, "fetch", "--no-tags", "--prune", "origin", acceptanceRefspec);
    const tips = fetchUpstream(repo, upstreamUrl);
    verifyUpdate(repo, commit, tips, readAcceptance(repo, root).record?.upstream ?? firstAccepted);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
