// oxlint-disable effecttsgo/node-builtin-import -- Standalone maintenance tooling.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { commandError, git, run } from "./maintenance.ts";
import { ancestor } from "./merge.ts";

/** A merge the script left for the agent, and the index as the script's own resolution left it. */
export type Resolution = { ours: string; tip: string; snapshot: string; commit?: string };
/** A path the agent changed by hand, and the commits a reviewer diffs it against. */
export type HandPath = { path: string; against: string[] };
/** The hand-resolved paths of a verified commit, and a hash of their contents there. */
export type HandResolved = { paths: string[]; fingerprint: string };
/** The last round of a Codex review of the hand-resolved paths, as the agent recorded it. */
export type ResolutionReview = {
  /** The commit Codex reviewed; its hand-resolved paths match the verified commit's. */
  commit: string;
  fingerprint: string;
  verdict: "APPROVE" | "CHANGES";
  round: number;
  blockers: number;
  shoulds: number;
  provider: string;
  model: string;
  effort: string;
  task?: string | undefined;
  at: string;
};
export type HandState = {
  cwd: string;
  resolutions?: Resolution[];
  handResolved?: HandPath[];
  /**
   * The newest commit whose contents the script accounts for; later changes are the agent's. A
   * tree after regeneration failed partway, so a retry does not count the script's output.
   */
  known?: string;
};

/** Paths `verify` regenerates, whatever the agent left in them. */
const regenerated = (path: string) =>
  path === "pnpm-lock.yaml" ||
  /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/.test(path);

const zsplit = (output: string) => output.split("\0").filter(Boolean);
/** Git output with NUL-separated paths, untrimmed so no path loses a trailing space. */
const raw = (cwd: string, ...args: string[]) => {
  const result = run(cwd, "git", args);
  if (result.status !== 0) throw commandError(cwd, "git", args, result);
  return result.stdout;
};

/** A path's mode and object ID in a tree, so a mode change counts as a change. */
const entryOf = (entry: string) => {
  const tab = entry.indexOf("\t");
  const [mode, , sha] = entry.slice(0, tab).split(" ");
  return { path: entry.slice(tab + 1), id: `${mode} ${sha}` };
};

function blob(cwd: string, commit: string, path: string) {
  const [entry] = zsplit(raw(cwd, "--literal-pathspecs", "ls-tree", "-z", commit, "--", path));
  return entry === undefined ? undefined : entryOf(entry).id;
}

function tree(cwd: string, commit: string) {
  const entries = new Map<string, string>();
  for (const entry of zsplit(raw(cwd, "ls-tree", "-r", "-z", "--full-tree", commit))) {
    const { path, id } = entryOf(entry);
    entries.set(path, id);
  }
  return entries;
}

const pendingMerge = (cwd: string) =>
  run(cwd, "git", ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).status === 0;

/**
 * Records the merge in progress as one the agent finishes, with the index the script left. Call
 * it when a merge stops for the agent; a later stop of the same merge keeps the first snapshot.
 */
export function recordResolution(state: HandState, tip: string, scratch: string) {
  const ours = git(state.cwd, "rev-parse", "HEAD");
  state.resolutions ??= [];
  if (state.resolutions.some((r) => !r.commit && r.ours === ours && r.tip === tip)) return;
  // An unmerged path has no resolved entry yet, so any result, deleting it too, differs.
  const entries: Record<string, string> = {};
  for (const entry of zsplit(raw(state.cwd, "ls-files", "-s", "-z"))) {
    const tab = entry.indexOf("\t");
    const [mode, sha, stage] = entry.slice(0, tab).split(" ");
    entries[entry.slice(tab + 1)] = stage === "0" ? `${mode} ${sha}` : "unmerged";
  }
  const snapshot = NodePath.join(scratch, `resolution-${state.resolutions.length}.json`);
  NodeFS.writeFileSync(snapshot, JSON.stringify(entries), { mode: 0o600 });
  state.resolutions.push({ ours, tip, snapshot });
}

function addHand(state: HandState, path: string, against: readonly string[]) {
  const entries = state.handResolved ?? [];
  const entry = entries.find((candidate) => candidate.path === path);
  if (entry) entry.against = [...new Set([...entry.against, ...against])];
  else entries.push({ path, against: [...against] });
  state.handResolved = entries.toSorted((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Classifies each recorded merge the agent has since committed. A path whose committed content
 * differs from the script's snapshot is hand-resolved, unless it equals one parent's version
 * (taken whole from one side) or `verify` regenerates it.
 */
export function classifyResolutions(state: HandState) {
  const { cwd } = state;
  for (const resolution of state.resolutions ?? []) {
    if (resolution.commit) continue;
    const { ours, tip } = resolution;
    const commit = git(cwd, "rev-list", "--merges", "--parents", `${ours}..HEAD`)
      .split("\n")
      .map((line) => line.split(" "))
      .find((parents) => parents[1] === ours && parents[2] === tip && parents.length === 3)?.[0];
    if (!commit) continue;
    resolution.commit = commit;
    const before = new Map(
      Object.entries(
        JSON.parse(NodeFS.readFileSync(resolution.snapshot, "utf8")) as Record<string, string>,
      ),
    );
    const after = tree(cwd, commit);
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      const result = after.get(path);
      if (before.get(path) === result || regenerated(path)) continue;
      if (result === blob(cwd, ours, path) || result === blob(cwd, tip, path)) continue;
      addHand(state, path, [ours, tip]);
    }
    if (!state.known || !isCommit(cwd, state.known) || ancestor(cwd, state.known, commit))
      state.known = commit;
  }
}

const isCommit = (cwd: string, id: string) =>
  run(cwd, "git", ["cat-file", "-t", id]).stdout.trim() === "commit";

/**
 * Records the agent's own work before the script merges or commits anything: merges it
 * committed, then every change since the newest commit the script accounts for.
 */
export function collectHandEdits(state: HandState) {
  const { cwd } = state;
  if (pendingMerge(cwd)) return;
  classifyResolutions(state);
  if (!state.known) return;
  const changed = [
    ...zsplit(raw(cwd, "diff", "--name-only", "--no-renames", "-z", state.known, "--")),
    ...zsplit(raw(cwd, "ls-files", "--others", "--exclude-standard", "-z")),
  ];
  for (const path of changed) if (!regenerated(path)) addHand(state, path, [state.known]);
}

/** The hand-resolved paths and a hash of their contents at `commit`, or undefined for none. */
export function handResolvedAt(state: HandState, commit: string): HandResolved | undefined {
  const paths = (state.handResolved ?? []).map((entry) => entry.path);
  if (paths.length === 0) return undefined;
  const hash = NodeCrypto.createHash("sha256");
  for (const path of paths) hash.update(`${path}\0${blob(state.cwd, commit, path) ?? "-"}\n`);
  return { paths, fingerprint: hash.digest("hex") };
}

/** Why `publish` must refuse the verified commit, or undefined when it may publish. */
export function reviewRefusal(
  hand: HandResolved | undefined,
  review: ResolutionReview | undefined,
) {
  if (!hand) return undefined;
  const paths = JSON.stringify(hand.paths);
  if (review?.fingerprint !== hand.fingerprint)
    return `The agent resolved ${hand.paths.length} paths by hand, and no Codex review covers their current contents: ${paths}. Run \`catch-up.ts review\` for the diff, have Codex review it, and record the last round with \`catch-up.ts review --verdict\`.`;
  if (review.blockers > 0)
    return `The Codex review of the hand-resolved paths left ${review.blockers} blockers open. Fix them, run verify, review again, and record the new round.`;
  return undefined;
}

/** Parses the agent's `review --verdict` options into a record for the verified commit. */
export function parseReview(
  values: Record<string, string | boolean | undefined>,
  fingerprint: string,
  at: string,
): ResolutionReview {
  const text = (name: string) => {
    const value = values[name];
    if (typeof value !== "string" || value.trim() === "") throw new Error(`Give --${name}.`);
    return value.trim();
  };
  const count = (name: string, min: number) => {
    const value = text(name);
    if (!/^\d+$/.test(value) || Number(value) < min)
      throw new Error(`--${name} must be a whole number of at least ${min}.`);
    return Number(value);
  };
  const verdict = text("verdict").toUpperCase();
  if (verdict !== "APPROVE" && verdict !== "CHANGES")
    throw new Error("--verdict must be APPROVE or CHANGES.");
  const review: ResolutionReview = {
    commit: text("commit"),
    fingerprint,
    verdict,
    round: count("round", 1),
    blockers: count("blockers", 0),
    shoulds: count("shoulds", 0),
    provider: text("provider"),
    model: text("model"),
    effort: text("effort"),
    task: typeof values.task === "string" && values.task !== "" ? values.task : undefined,
    at,
  };
  return review;
}
