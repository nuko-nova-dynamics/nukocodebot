// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-fetch -- Standalone CI entry point that runs with Node built-ins only.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { acceptanceRef, publishCatchUp, upstreamUrl } from "./acceptance.ts";
import { git, gitFetch, json, migrationFile, run } from "./maintenance.ts";
import { ancestor, unstaged, verifyMigrations } from "./merge.ts";
import {
  classifyResolutions,
  handResolvedAt,
  type HandResolved,
  type HandState,
  parseReview,
  type ResolutionReview,
  reviewRefusal,
} from "./resolution-review.ts";

type Prepared = HandState & {
  base: string;
  tips: { main: string };
  verdict?: {
    commit: string;
    tree: string;
    passed: boolean;
    rollbackChecked?: boolean;
    regressionChecked?: boolean;
  } | null;
};

type Resolution = {
  commit: string;
  hand: HandResolved | null;
  review: ResolutionReview | null;
  models: { agent: string; review: string };
};

const { values, positionals } = NodeUtil.parseArgs({
  args: import.meta.main ? undefined : [],
  allowPositionals: true,
  options: {
    sandbox: { type: "string" },
    source: { type: "string" },
    main: { type: "string" },
    upstream: { type: "string" },
    accepted: { type: "string" },
    ref: { type: "string" },
    out: { type: "string" },
    verified: { type: "boolean" },
    checkout: { type: "string" },
    merge: { type: "string" },
    candidate: { type: "string" },
    resolution: { type: "string" },
    "mac-tree": { type: "string" },
    night: { type: "string" },
    "dry-run": { type: "boolean" },
  },
});

const need = (name: keyof typeof values) => {
  const value = values[name];
  if (typeof value !== "string" || value === "") throw new Error(`Give --${name}.`);
  return value;
};
const sha = (name: keyof typeof values) => {
  const value = need(name);
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`--${name} must be a full commit ID.`);
  return value;
};
const stateFile = () =>
  NodePath.join(NodePath.resolve(need("sandbox")), "catch-up", "prepared.json");
const parents = (cwd: string, commit: string) =>
  git(cwd, "rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
const treeOf = (cwd: string, commit: string) => git(cwd, "rev-parse", `${commit}^{tree}`);
const pendingMerge = (cwd: string) =>
  run(cwd, "git", ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).status === 0;
const catalog = /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/;

function sandbox() {
  const dir = NodePath.resolve(need("sandbox"));
  const source = NodeFS.realpathSync(need("source"));
  if (NodeFS.existsSync(dir) && NodeFS.readdirSync(dir).length > 0)
    throw new Error(`${dir} is not empty.`);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const objects = NodePath.join(
    git(source, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "objects",
  );
  const bare = (name: string, refs: Record<string, string>) => {
    const repo = NodePath.join(dir, name);
    git(dir, "init", "--quiet", "--bare", repo);
    NodeFS.writeFileSync(NodePath.join(repo, "objects", "info", "alternates"), `${objects}\n`);
    for (const [ref, commit] of Object.entries(refs)) git(repo, "update-ref", ref, commit);
    return repo;
  };
  const accepted = values.accepted ? sha("accepted") : undefined;
  const origin = bare("origin.git", {
    "refs/heads/main": sha("main"),
    ...(accepted ? { [acceptanceRef]: accepted } : {}),
  });
  const upstream = bare("upstream.git", { "refs/heads/main": sha("upstream") });
  const repo = NodePath.join(dir, "repo");
  git(dir, "clone", "--quiet", "--shared", "--no-checkout", origin, repo);
  git(repo, "remote", "add", "upstream", upstream);
  git(repo, "config", "merge.conflictStyle", "zdiff3");
  console.log(repo);
}

function status() {
  const file = stateFile();
  if (!NodeFS.existsSync(file)) {
    console.log("status=none");
    return;
  }
  const { cwd } = json<Prepared>(file);
  const conflicted = pendingMerge(cwd);
  console.log(`status=${conflicted ? "conflicts" : "clean"}`);
  if (conflicted) console.log(`unresolved=${unstaged(cwd).length}`);
}

function bundle() {
  const state = json<Prepared>(stateFile());
  const { cwd, base, tips, verdict } = state;
  const ref = need("ref");
  if (!/^refs\/catch-up\/[a-z-]+$/.test(ref))
    throw new Error("--ref must be refs/catch-up/<name>.");
  const head = git(cwd, "rev-parse", "HEAD");
  if (git(cwd, "status", "--porcelain") !== "") throw new Error("The worktree has changes.");
  if (values.verified) {
    if (!verdict?.passed || !verdict.rollbackChecked || !verdict.regressionChecked)
      throw new Error("Verify did not pass.");
    if (verdict.commit !== head) throw new Error("The worktree changed after verification.");
  } else if (pendingMerge(cwd) || parents(cwd, head).join(" ") !== `${base} ${tips.main}`) {
    throw new Error("The worktree does not hold a finished merge of Nuko main and upstream main.");
  }
  git(cwd, "update-ref", ref, head);
  git(cwd, "bundle", "create", NodePath.resolve(need("out")), ref, "--not", base);
  console.log(`commit=${head}`);
  console.log(`tree=${treeOf(cwd, head)}`);
}

function proxy() {
  const url = process.env.CATCHUP_PROXY_URL?.replace(/\/+$/, "");
  const key = process.env.CATCHUP_PROXY_KEY;
  if (!url) throw new Error("Set the CATCHUP_PROXY_URL variable.");
  if (!key) throw new Error("Set the CATCHUP_PROXY_KEY secret in the catch-up environment.");
  return { url, key };
}

const versionOf = (id: string) =>
  (id.match(/\d+/g) ?? []).filter((part) => part.length < 8).map(Number);
const newer = (a: string, b: string) => {
  const [x, y] = [versionOf(a), versionOf(b)];
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    const difference = (y[index] ?? -1) - (x[index] ?? -1);
    if (difference !== 0) return difference;
  }
  return a < b ? -1 : 1;
};

export function pickModel(ids: readonly string[], family: RegExp, override?: string) {
  if (override) {
    if (!ids.includes(override)) throw new Error(`The model proxy does not list ${override}.`);
    return override;
  }
  const [newest] = ids.filter((id) => family.test(id) && !/latest/.test(id)).toSorted(newer);
  if (!newest)
    throw new Error(
      `The model proxy lists no model matching ${family}, only ${ids.join(", ") || "none"}. Name one, or allow one for the proxy key.`,
    );
  return newest;
}

async function liveModels(url: string, key: string) {
  const response = await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
  if (!response.ok) throw new Error(`The model proxy refused the model list (${response.status}).`);
  const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
  return (body.data ?? []).map((model) => model.id).filter((id) => typeof id === "string");
}

function spawn(
  cwd: string,
  command: string,
  args: string[],
  input: string,
  env: NodeJS.ProcessEnv,
) {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    env,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 90 * 60_000,
  });
  if (result.status !== 0)
    throw new Error(
      `${command} failed (${result.error?.message ?? result.status ?? result.signal}): ${(result.stderr || result.stdout).trim().split("\n").slice(-20).join("\n")}`,
    );
  return result.stdout;
}

function agent(cwd: string, model: string, prompt: string, paths: readonly string[]) {
  const { url, key } = proxy();
  const dir = NodeFS.mkdtempSync(
    NodePath.join(process.env.RUNNER_TEMP ?? NodeOS.tmpdir(), "agent-"),
  );
  NodeFS.cpSync(cwd, dir, {
    recursive: true,
    filter: (source) =>
      source !== NodePath.join(cwd, ".git") && !NodeFS.lstatSync(source).isSymbolicLink(),
  });
  const output = spawn(
    dir,
    "claude",
    [
      "--bare",
      "--print",
      "--output-format",
      "json",
      "--model",
      model,
      "--restricted",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--permission-mode",
      "acceptEdits",
      "--tools",
      "Read,Edit,Write,Glob,Grep",
    ],
    prompt,
    {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: key,
    },
  );
  for (const path of paths) {
    const source = NodePath.join(dir, path);
    const target = NodePath.join(cwd, path);
    const stat = NodeFS.lstatSync(source, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const mode = NodeFS.lstatSync(target, { throwIfNoEntry: false })?.mode ?? stat.mode;
    NodeFS.rmSync(target, { force: true });
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, NodeFS.readFileSync(source), { mode });
  }
  NodeFS.rmSync(dir, { recursive: true, force: true });
  const reply = JSON.parse(output) as { result?: string; is_error?: boolean };
  if (reply.is_error) throw new Error(`The conflict agent failed: ${reply.result ?? "no reply"}`);
  return reply.result ?? "";
}

async function review(model: string, prompt: string) {
  const { url, key } = proxy();
  const response = await fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      instructions:
        "You review a merge resolution. You have no tools: answer from the diffs given.",
      input: prompt,
      reasoning: { effort: "medium" },
      store: false,
      stream: true,
    }),
    signal: AbortSignal.timeout(60 * 60_000),
  });
  if (!response.ok || !response.body)
    throw new Error(`The model proxy refused the review (${response.status}).`);
  let text = "";
  let completed = false;
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "" || data === "[DONE]") continue;
      const event = JSON.parse(data) as { type?: string; delta?: string; message?: string };
      if (event.type === "response.output_text.delta") text += event.delta ?? "";
      if (event.type === "response.completed") completed = true;
      if (
        event.type === "response.failed" ||
        event.type === "response.incomplete" ||
        event.type === "error"
      )
        throw new Error(`The review failed: ${event.message ?? data.slice(0, 500)}`);
    }
  }
  if (!completed) throw new Error("The review ended before it completed.");
  return text;
}

function mergeRules() {
  const doc = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../../docs/nuko/CATCHING-UP.md"),
    "utf8",
  );
  return /## Resolving a merge\n([\s\S]*?)\n## /.exec(doc)?.[1]?.trim() ?? "";
}

const noShell =
  "You have file tools only: no shell, so do not try to run git, installs, builds or tests. A later job regenerates the lockfile, branding and translation catalogs and runs every check. If a path should be deleted, end your reply with one line per path: `DELETE <path>`.";

function applyDeletions(cwd: string, reply: string, allowed: ReadonlySet<string>) {
  for (const [, path] of reply.matchAll(/^DELETE (.+)$/gm)) {
    if (!path || !allowed.has(path.trim()))
      throw new Error(`The agent asked to delete ${path}, which it did not resolve.`);
    git(cwd, "--literal-pathspecs", "rm", "-f", "--ignore-unmatch", "--quiet", "--", path.trim());
  }
}

function commitMerge(state: Prepared, amend: boolean) {
  const { cwd, base, tips } = state;
  git(cwd, "add", "-A");
  const left = unstaged(cwd);
  if (left.length > 0) throw new Error(`Unresolved paths remain: ${JSON.stringify(left)}`);
  const markers = run(cwd, "git", ["diff", "--cached", "--check", base])
    .stdout.split("\n")
    .filter((line) => line.includes("leftover conflict marker"));
  if (markers.length > 0)
    throw new Error(`Conflict markers remain: ${markers.slice(0, 5).join("; ")}`);
  verifyMigrations(cwd, [base, tips.main]);
  if (!amend) git(cwd, "commit", "--quiet", "--no-edit");
  else if (git(cwd, "status", "--porcelain") !== "")
    git(cwd, "commit", "--quiet", "--amend", "--no-edit");
  const commit = git(cwd, "rev-parse", "HEAD");
  if (parents(cwd, commit).join(" ") !== `${base} ${tips.main}`)
    throw new Error("The merge commit does not have Nuko main and upstream main as its parents.");
  const fresh = json<Prepared>(stateFile());
  classifyResolutions(fresh);
  return { commit, hand: handResolvedAt(fresh, commit), paths: fresh.handResolved ?? [] };
}

function reviewPrompt(cwd: string, state: Prepared, merged: ReturnType<typeof commitMerge>) {
  const diffs = merged.paths.map(({ path, against }) =>
    [
      `### ${path}`,
      ...against.map(
        (parent) =>
          `$ git diff -U20 ${parent} ${merged.commit} -- ${path}\n${run(cwd, "git", ["diff", "-U20", parent, merged.commit, "--", path]).stdout}`,
      ),
    ].join("\n"),
  );
  return `Review only: do not edit, commit or push, and start no subagents.

This checkout holds a merge of upstream T3 Code main (${state.tips.main}) into Nuko main (${state.base}), merge commit ${merged.commit}. An agent resolved the paths below by hand. Check that each resolution keeps both sides' behavior, Nuko's identity and Nuko-owned Bot files, and every SQLite migration ID and name.

Reply with \`VERDICT: APPROVE\` or \`VERDICT: CHANGES\`, then each finding as \`S1 [blocker|should|nit] <file>:<line> <claim>. Fix: <suggestion>\`: blocker = the resolution breaks behavior or the build; should = a real bug, or behavior one side intended that the resolution dropped; nit = the rest.

${diffs.join("\n\n")}`;
}

function parseVerdict(reply: string) {
  const verdict = /VERDICT:\s*(APPROVE|CHANGES)/i.exec(reply)?.[1]?.toUpperCase();
  if (!verdict) throw new Error(`The review gave no verdict:\n${reply.slice(0, 2000)}`);
  const count = (kind: string) =>
    [...reply.matchAll(new RegExp(String.raw`^\W*S\d+\W*\[${kind}\]`, "gim"))].length;
  return { verdict, blockers: count("blocker"), shoulds: count("should") };
}

async function resolve() {
  const state = json<Prepared>(stateFile());
  const { cwd, base, tips } = state;
  const out = NodePath.resolve(need("out"));
  NodeFS.mkdirSync(out, { recursive: true });
  if (!pendingMerge(cwd)) throw new Error("No merge is waiting for an agent.");
  const { url, key } = proxy();
  const ids = await liveModels(url, key);
  const models = {
    agent: pickModel(ids, /^claude-opus-\d/, process.env.CATCHUP_AGENT_MODEL || undefined),
    review: pickModel(ids, /^gpt-\d[\d.]*-astra$/, process.env.CATCHUP_REVIEW_MODEL || undefined),
  };
  console.log(`Agent model ${models.agent}, review model ${models.review} (medium effort).`);

  for (const file of unstaged(cwd).filter((path) => catalog.test(path))) {
    git(cwd, "checkout", "--theirs", "--", file);
    git(cwd, "add", "--", file);
  }
  const conflicted = unstaged(cwd);
  try {
    verifyMigrations(cwd, [base, "HEAD", tips.main]);
  } catch {
    if (!conflicted.includes(migrationFile)) conflicted.push(migrationFile);
  }
  const statuses = new Map(
    git(cwd, "status", "--porcelain=v1", "-z")
      .split("\0")
      .filter(Boolean)
      .map((entry) => [entry.slice(3), entry.slice(0, 2)] as const),
  );
  if (conflicted.length > 0) {
    const reply = agent(
      cwd,
      models.agent,
      `Resolve a merge of upstream T3 Code main (${tips.main}) into Nuko main (${base}) in this checkout. Git left these paths unresolved; each status is Git's two-letter code (U = unmerged, D = deleted on that side, A = added), ours first (Nuko main), theirs second (upstream). Files with both sides hold zdiff3 conflict markers: ours, then the merge base, then theirs.

${conflicted.map((path) => `- ${path} (${statuses.get(path) ?? "UU"})`).join("\n")}

Edit each so no conflict marker remains. Rules from Nuko's catch-up guide:

${mergeRules()}

${noShell}`,
      conflicted,
    );
    applyDeletions(cwd, reply, new Set(conflicted));
  }

  let merged = commitMerge(state, false);
  let reviewed: ResolutionReview | null = null;
  for (let round = 1; merged.hand && round <= 3; round += 1) {
    const reply = await review(models.review, reviewPrompt(cwd, state, merged));
    console.log(`Review round ${round}:\n${reply}`);
    const { verdict, blockers, shoulds } = parseVerdict(reply);
    reviewed = parseReview(
      {
        commit: merged.commit,
        verdict,
        round: String(round),
        blockers: String(blockers),
        shoulds: String(shoulds),
        provider: "catch-up-proxy",
        model: models.review,
        effort: "medium",
      },
      merged.hand.fingerprint,
      new Date().toISOString(),
    );
    if (blockers + shoulds === 0 || round === 3) break;
    const allowed = [...new Set([...conflicted, ...merged.paths.map(({ path }) => path)])];
    const fix = agent(
      cwd,
      models.agent,
      `A Codex review of your resolution of this merge returned the findings below. Check each against the code. Fix the blockers and shoulds you agree with by editing the files, and leave the rest.

${reply}

${noShell}`,
      allowed,
    );
    applyDeletions(cwd, fix, new Set(allowed));
    merged = commitMerge(state, true);
  }
  const refusal = reviewRefusal(merged.hand, reviewed ?? undefined);
  if (refusal) throw new Error(refusal);
  if (run(cwd, "git", ["diff", base, merged.commit]).stdout.includes(proxy().key))
    throw new Error("The resolved merge contains the proxy key.");

  git(cwd, "update-ref", "refs/catch-up/merge", merged.commit);
  git(
    cwd,
    "bundle",
    "create",
    NodePath.join(out, "merge.bundle"),
    "refs/catch-up/merge",
    "--not",
    base,
  );
  const resolution: Resolution = {
    commit: merged.commit,
    hand: merged.hand ?? null,
    review: reviewed,
    models,
  };
  NodeFS.writeFileSync(
    NodePath.join(out, "resolution.json"),
    `${JSON.stringify(resolution, null, 2)}\n`,
  );
  console.log(JSON.stringify(resolution, null, 2));
}

async function checkRegeneration(cwd: string, merge: string, regenerated: string) {
  const { rebrandSource } = await import("../lib/nuko/rebrand.ts");
  const entries = git(cwd, "diff", "--raw", "--no-renames", "-z", merge, regenerated)
    .split("\0")
    .filter(Boolean);
  for (let index = 0; index < entries.length; index += 2) {
    const [oldMode, newMode, oldId, newId, status] = entries[index]!.slice(1).split(" ");
    const path = entries[index + 1]!;
    const blob = (id: string) =>
      NodeChildProcess.execFileSync("git", ["cat-file", "blob", id], {
        cwd,
        maxBuffer: 256 * 1024 * 1024,
      });
    const regular = newMode === "100644" && (status === "A" || oldMode === newMode);
    const generated =
      (path === "pnpm-lock.yaml" && status === "M") ||
      (catalog.test(path) && (status === "M" || status === "A"));
    const rebranded = () => {
      const before = blob(oldId!);
      const text = before.toString("utf8");
      const after = rebrandSource(path, text);
      return (
        Buffer.from(text, "utf8").equals(before) &&
        after !== text &&
        Buffer.from(after, "utf8").equals(blob(newId!))
      );
    };
    if (!(generated ? regular : status === "M" && oldMode === newMode && rebranded()))
      throw new Error(
        `The regeneration changed ${path} beyond the lockfile, translation catalogs and rebrand.`,
      );
  }
}

export async function checkCandidate(options: {
  cwd: string;
  base: string;
  upstream: string;
  merge: string;
  verified: string;
  macTree: string;
  resolution?: Resolution | undefined;
}) {
  const { cwd, base, upstream, merge, verified, macTree, resolution } = options;
  const expected = `${base} ${upstream}`;
  if (parents(cwd, merge).join(" ") !== expected)
    throw new Error(
      `The merge ${merge} does not have Nuko main ${base} and upstream ${upstream} as its parents.`,
    );
  if (resolution && resolution.commit !== merge)
    throw new Error("The resolution record names another merge commit.");
  const above = parents(cwd, verified);
  const inner = above.length === 1 ? above[0]! : verified;
  if (parents(cwd, inner).join(" ") !== expected || treeOf(cwd, inner) !== treeOf(cwd, merge))
    throw new Error(
      `The verified commit ${verified} is not the merge, or one commit on top of a merge with the same tree.`,
    );
  if (inner !== verified) await checkRegeneration(cwd, inner, verified);
  if (![base, upstream].every((parent) => ancestor(cwd, parent, verified)))
    throw new Error("The verified commit does not contain Nuko main and upstream main.");
  if (treeOf(cwd, verified) !== macTree)
    throw new Error(`macOS verified tree ${macTree}, not the Linux tree ${treeOf(cwd, verified)}.`);
  const hand = resolution?.hand ?? undefined;
  if (hand) {
    const at = (commit: string) =>
      handResolvedAt(
        { cwd, handResolved: hand.paths.map((path) => ({ path, against: [] })) },
        commit,
      )?.fingerprint;
    if (at(merge) !== hand.fingerprint)
      throw new Error("The reviewed paths' contents in the merge differ from the review record.");
    const refusal = reviewRefusal(
      { ...hand, fingerprint: at(verified)! },
      resolution?.review ?? undefined,
    );
    if (refusal) throw new Error(refusal);
  }
}

export function checkAcceptance(
  cwd: string,
  accepted: string,
  commit: string,
  upstream: string,
  previous: string | undefined,
  night: string,
) {
  const record = JSON.parse(git(cwd, "show", "-s", "--format=%B", accepted)) as unknown;
  const want = { commit, upstream: { main: upstream, bots: upstream }, night };
  if (!NodeUtil.isDeepStrictEqual(record, want))
    throw new Error(
      `The acceptance record is ${JSON.stringify(record)}, not ${JSON.stringify(want)}.`,
    );
  if (parents(cwd, accepted).join(" ") !== [commit, ...(previous ? [previous] : [])].join(" "))
    throw new Error("The acceptance commit's parents are not the merge and the previous record.");
  if (treeOf(cwd, accepted) !== treeOf(cwd, commit))
    throw new Error("The acceptance commit's tree is not the merge's.");
}

async function push() {
  const cwd = NodeFS.realpathSync(need("checkout"));
  const base = sha("main");
  const upstream = sha("upstream");
  const previous = values.accepted ? sha("accepted") : undefined;
  const night = need("night");
  const dryRun = values["dry-run"] ?? false;
  const fetchBundle = (file: string, ref: string) => {
    git(cwd, "fetch", "--quiet", "--no-tags", NodePath.resolve(file), `+${ref}:${ref}`);
    return git(cwd, "rev-parse", ref);
  };
  const merge = fetchBundle(need("merge"), "refs/catch-up/merge");
  const verified = fetchBundle(need("candidate"), "refs/catch-up/verified");
  const resolution = values.resolution ? json<Resolution>(values.resolution) : undefined;
  await checkCandidate({
    cwd,
    base,
    upstream,
    merge,
    verified,
    macTree: need("mac-tree"),
    resolution,
  });

  gitFetch(cwd, "--no-tags", upstreamUrl, "+refs/heads/main:refs/remotes/upstream/main");
  if (!ancestor(cwd, upstream, "refs/remotes/upstream/main"))
    throw new Error(`Upstream main no longer contains ${upstream}.`);
  if (previous) {
    const record = JSON.parse(git(cwd, "show", "-s", "--format=%B", previous)) as {
      upstream?: { main?: string };
    };
    if (!record.upstream?.main || !ancestor(cwd, record.upstream.main, upstream))
      throw new Error(`${upstream} does not continue the last accepted upstream commit.`);
  }

  const published = await publishCatchUp({
    cwd,
    commit: verified,
    base,
    upstreamMain: upstream,
    night,
    acceptance: previous,
    moves: 0,
    maxMoves: 0,
    beforePush: () => {},
    absorb: () => Promise.reject(new Error("Nuko main moved during the run.")),
    dryRun: true,
  });
  if ("conflicts" in published || !published.push)
    throw new Error("Nuko main moved during the run.");
  const args = published.push;
  const accepted = args.at(-1)!.split(":")[0]!;
  checkAcceptance(cwd, accepted, verified, upstream, previous, night);
  const summary = [
    `main: ${base} -> ${verified}`,
    `${acceptanceRef}: ${previous ?? "(none)"} -> ${accepted}`,
    `record: ${git(cwd, "show", "-s", "--format=%B", accepted)}`,
    `${dryRun ? "would run" : "running"}: git ${args.join(" ")}`,
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${summary}\n\`\`\`\n`);
  if (dryRun) return;
  const pushed = run(cwd, "git", args);
  if (pushed.status !== 0) throw new Error(`The push failed: ${pushed.stderr.trim()}`);
  console.log(`Published ${verified}.`);
}

const commands: Record<string, () => void | Promise<void>> = {
  sandbox,
  status,
  bundle,
  resolve,
  push,
};
if (import.meta.main) {
  const command = commands[positionals[0] ?? ""];
  if (!command) throw new Error(`Use ${Object.keys(commands).join(", ")}.`);
  await command();
}
