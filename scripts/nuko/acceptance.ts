// @effect-diagnostics nodeBuiltinImport:off - Standalone maintenance tooling.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { commandLog, git, gitFetch, json, run } from "./maintenance.ts";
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
