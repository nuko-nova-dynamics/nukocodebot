// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Standalone maintenance tooling that runs with Node built-ins only.
// Runs `vp test run` split across instabox boxes and merges their Vitest JSON reports; it exits
// as one host's run would. Without instabox it runs on this host and says why.
//   node scripts/nuko/shard-tests.ts [--shards N] [--report FILE] -- test run [flags] [files...]
// See "Sharded test runs" in scripts/nuko/README.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Bump when the box setup below changes, so the next run builds a new snapshot. */
const recipe = "2";
const snapshotPrefix = "nuko-test-base-";
const upstreamUrl = "https://github.com/pingdotgg/t3code.git";
const boxRepo = "/data/home/nuko";
const nodeRuntimes = "/data/home/.local/share/vite-plus/js_runtime/node";
const vpBin = "/data/home/.local/share/vite-plus/bin";
/** Forks per `instabox fork` call; the CLI allows 5. */
const forkBatch = 5;
const testFile = /\.test\.[cm]?[jt]sx?$/;
/** Environment the tests see on the boxes, copied from this host. */
const passedEnv = ["CI", "LANG", "LC_ALL", "NODE_OPTIONS", "NUKO_VERIFIED_UPSTREAM_FAILURES"];

type Log = (line: string) => void;
type Command = { code: number; stdout: string; stderr: string };
type Box = { id: string; name: string };
export type Suite = {
  name: string;
  status: string;
  message?: string;
  startTime?: number;
  endTime?: number;
  assertionResults: Array<{ fullName: string; status: string; failureMessages: string[] }>;
};
export type Report = { success: boolean; startTime?: number; testResults: Suite[] } & Record<
  string,
  unknown
>;
type Shard = { index: number; files: string[]; native?: string };
export type ShardResult = {
  shard: Shard;
  code: number;
  report?: Report | undefined;
  log?: string | undefined;
  seconds: number;
  where: string;
};

export type ShardRunOptions = {
  /** Directory the run starts in: the repo root, or a package directory for a whole suite. */
  readonly cwd: string;
  /** Arguments for `vp`, starting with `test run`. */
  readonly vpArgs: readonly string[];
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly shards?: number | undefined;
  /** Writes the merged Vitest JSON report here. */
  readonly reportPath?: string | undefined;
  readonly log?: Log | undefined;
};

const stamp = () => new Date().toISOString().slice(11, 19);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnCommand(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    input?: string | undefined;
    timeoutMs?: number | undefined;
  } = {},
) {
  return new Promise<Command>((resolve) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(error) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr });
    });
    // A command that exits before reading its input (a lost box) must not crash this process.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}

const instaboxEnv = () => ({ ...process.env, INSTABOX_NO_UPDATE_CHECK: "1" });
const instabox = (args: readonly string[], timeoutMs = 15 * 60_000, input?: string) =>
  spawnCommand("instabox", args, { env: instaboxEnv(), timeoutMs, input });
/**
 * An idempotent call (a small exec or file copy). Under load instabox can hold calls past their
 * limit, so each try gets five minutes and a failed one is tried twice more.
 */
async function instaboxRetry(args: readonly string[], input?: string) {
  let result = await instabox(args, 5 * 60_000, input);
  for (let attempt = 2; attempt <= 3 && result.code !== 0 && result.code !== 4; attempt++) {
    await sleep(5_000 * attempt);
    result = await instabox(args, 5 * 60_000, input);
  }
  return result;
}
const lastLine = (command: Command) =>
  (command.stderr.trim() || command.stdout.trim()).split("\n").at(-1) ?? `exit ${command.code}`;

/** Runs a bash script on a box over SSH, which has no 10-minute limit like exec. */
async function boxScript(box: Box, script: string, timeoutMs = 30 * 60_000) {
  return instabox(["ssh", box.id, "--", "bash -s"], timeoutMs, script);
}

function git(cwd: string, ...args: string[]) {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

const hash = (...parts: string[]) => {
  const digest = NodeCrypto.createHash("sha256");
  for (const part of parts) digest.update(`${part}\0`);
  return digest.digest("hex");
};

const shaPattern = /^[0-9a-f]{40}$/;
export const nodeVersionPattern = /^\d+\.\d+\.\d+$/;
export const vitePlusVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;

export function assertNodeVersion(value: unknown): string {
  if (typeof value !== "string" || !nodeVersionPattern.test(value))
    throw new Error(`Unexpected Node version ${JSON.stringify(value)}.`);
  return value;
}

export function assertVitePlusVersion(value: unknown): string {
  if (typeof value !== "string" || !vitePlusVersionPattern.test(value))
    throw new Error(`Unexpected vite-plus version ${JSON.stringify(value)}.`);
  return value;
}

const yamlEscapes: Record<string, string> = {
  "0": "\0",
  a: "\u0007",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\u001b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
};

function decodeYamlDoubleQuoted(body: string): string | undefined {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = body[++i];
    if (next === undefined) return undefined;
    if (next in yamlEscapes) {
      out += yamlEscapes[next]!;
      continue;
    }
    const width = next === "x" ? 2 : next === "u" ? 4 : next === "U" ? 8 : 0;
    if (width === 0) return undefined;
    const hex = body.slice(i + 1, i + 1 + width);
    if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== width) return undefined;
    const code = Number.parseInt(hex, 16);
    if (code > 0x10ffff) return undefined;
    out += String.fromCodePoint(code);
    i += width;
  }
  return out;
}

const stripYamlSpaces = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");
const indentOf = (line: string) => /^( *)/.exec(line)![1]!.length;

/**
 * Reads `catalog.vite-plus` as a single-line YAML scalar, unwrapping quotes and inline comments.
 * Rejects multiline continuations and preserves non-YAML whitespace (such as NBSP) for validation.
 */
export function extractVitePlusPin(workspaceYaml: string): string | undefined {
  const lines = workspaceYaml.split(/\r?\n/);
  let inCatalog = false;
  let catalogIndent: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
    const indent = indentOf(line);
    if (!inCatalog) {
      if (
        indent === 0 &&
        /^(?:catalog|"catalog"|'catalog')[ \t]*:(?:[ \t]+&[^\s,[\]{}]+)?[ \t]*(?:#.*)?$/.test(line)
      )
        inCatalog = true;
      continue;
    }
    if (indent === 0) break;
    catalogIndent ??= indent;
    if (indent !== catalogIndent) continue;
    const match = /^ +(?:vite-plus|"vite-plus"|'vite-plus')[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/.exec(
      line,
    );
    if (!match) continue;
    const raw = stripYamlSpaces(match[1] ?? "");
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (/^[ \t]*(?:#.*)?$/.test(next)) continue;
      const nextIndent = indentOf(next);
      if (
        nextIndent > catalogIndent ||
        (nextIndent === catalogIndent && !/^ +[^#\n]+?:(?:[ \t]|$)/.test(next))
      )
        return `${raw}\n${next}`;
      break;
    }
    if (!raw) return undefined;
    const doubleQuoted = /^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?$/.exec(raw);
    if (doubleQuoted) return decodeYamlDoubleQuoted(doubleQuoted[1]!) ?? raw;
    const singleQuoted = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(raw);
    if (singleQuoted) return singleQuoted[1]!.replaceAll("''", "'");
    return stripYamlSpaces(raw.replace(/[ \t]+#.*$/, ""));
  }
  return undefined;
}

/** Pins that need a new snapshot when they change, and the lockfile, hashed separately. */
function snapshotKey(root: string) {
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
  const manifest = JSON.parse(read("package.json")) as {
    engines?: { node?: unknown };
    packageManager?: string;
  };
  const extracted = extractVitePlusPin(read("pnpm-workspace.yaml"));
  if (!extracted) throw new Error("pnpm-workspace.yaml names no vite-plus version.");
  const vitePlus = assertVitePlusVersion(extracted);
  const node = assertNodeVersion(manifest.engines?.node);
  const toolchain = hash(recipe, node, vitePlus, manifest.packageManager ?? "").slice(0, 8);
  const lock = hash(read("pnpm-lock.yaml")).slice(0, 8);
  return { node, vitePlus, toolchain, lock, name: `${snapshotPrefix}${toolchain}-${lock}` };
}

/** Formats validated toolchain pins as line-oriented data for `baseSetupScript`. */
export function formatBasePins(node: unknown, vitePlus: unknown) {
  return `${assertNodeVersion(node)}\n${assertVitePlusVersion(vitePlus)}\n`;
}

/**
 * First-boot setup of a template box: system packages, Vite+, Node, and the public upstream clone.
 * Reads NODE_VERSION and VP_VERSION as data from `/tmp/nuko-base-pins`, never by shell interpolation.
 */
export const baseSetupScript = `set -euo pipefail
{ IFS= read -r NODE_VERSION && IFS= read -r VP_VERSION; } < /tmp/nuko-base-pins
rm -f /tmp/nuko-base-pins
[[ "$NODE_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || { echo "Unexpected Node version" >&2; exit 1; }
[[ "$VP_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]] || { echo "Unexpected Vite+ version" >&2; exit 1; }
sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq libsecret-1-dev pkg-config rsync >/dev/null
curl -fsSL https://vite.plus | VP_VERSION="$VP_VERSION" bash >/tmp/vite-plus-install.log 2>&1
${vpBin}/vp env install "$NODE_VERSION" >/dev/null
test -x "${nodeRuntimes}/$NODE_VERSION/bin/node"
git clone -q --no-tags ${upstreamUrl} ${boxRepo}
`;

/** Formats validated checkout metadata as line-oriented data for `checkoutSetupScript`. */
export function formatCheckoutPins(node: unknown, commit: unknown, tree: unknown) {
  const validNode = assertNodeVersion(node);
  if (typeof commit !== "string" || !shaPattern.test(commit))
    throw new Error(`Unexpected commit ${JSON.stringify(commit)}.`);
  if (typeof tree !== "string" || !shaPattern.test(tree))
    throw new Error(`Unexpected tree ${JSON.stringify(tree)}.`);
  return `${validNode}\n${commit}\n${tree}\n`;
}

/**
 * Brings the box checkout to the candidate after the bundle arrives, then installs.
 * Reads NODE_VERSION, COMMIT and TREE as data from `/tmp/nuko-checkout-pins`, never by shell interpolation.
 */
export const checkoutSetupScript = `set -euo pipefail
{ IFS= read -r NODE_VERSION && IFS= read -r COMMIT && IFS= read -r TREE; } < /tmp/nuko-checkout-pins
rm -f /tmp/nuko-checkout-pins
[[ "$NODE_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || { echo "Unexpected Node version" >&2; exit 1; }
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || { echo "Unexpected commit" >&2; exit 1; }
[[ "$TREE" =~ ^[0-9a-f]{40}$ ]] || { echo "Unexpected tree" >&2; exit 1; }
export PATH="${nodeRuntimes}/$NODE_VERSION/bin":${vpBin}:$PATH
cd ${boxRepo}
if [ -f /tmp/nuko-candidate.bundle ]; then
  git fetch -q /tmp/nuko-candidate.bundle "HEAD:refs/nuko/have/$COMMIT"
  rm -f /tmp/nuko-candidate.bundle
fi
git -c advice.detachedHead=false checkout -q --force --detach "$COMMIT"
git clean -qffdx -e node_modules
test "$(git rev-parse HEAD^{tree})" = "$TREE"
CI=1 vp i --frozen-lockfile >/tmp/nuko-install.log 2>&1 || { tail -40 /tmp/nuko-install.log; exit 1; }
node apps/web/node_modules/playwright/cli.js install --only-shell chromium >/tmp/nuko-chromium.log 2>&1
node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium >>/tmp/nuko-chromium.log 2>&1
`;

/** Refuses to snapshot a box holding credentials; the box had no Vault or Secrets selected. */
const credentialCheck = `set -uo pipefail
cd /data/home
found=$(ls -d .git-credentials .netrc .npmrc .yarnrc.yml .config/gh/hosts.yml .docker/config.json \\
  .config/instabox .ssh/id_* .aws .config/gcloud 2>/dev/null)
tokens=$(grep -rIlE --exclude-dir=nuko --exclude-dir=ms-playwright --exclude-dir=pnpm \\
  --exclude-dir=vite-plus --exclude-dir=node_modules \\
  '(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|ibk_[A-Za-z0-9]{16,}|sk-(ant-)?[A-Za-z0-9_-]{20,}|xox[bpa]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})' \\
  . /tmp 2>/dev/null)
git -C ${boxRepo} config --get-regexp '^(credential|http\\..*extraheader)' && found="$found git-credential-config"
if [ -n "$found$tokens" ]; then echo "credentials on disk: $found $tokens"; exit 1; fi
`;

/** Runs one shard on a box. Its input names the arguments, files, environment and umask. */
const shardRunner = `import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
const input = JSON.parse(fs.readFileSync("/tmp/nuko-shard.json", "utf8"));
process.umask(input.umask);
const log = fs.openSync("/tmp/nuko-shard.log", "w");
const result = spawnSync("vp", [...input.args, ...input.files,
  "--reporter=default", "--reporter=json", "--outputFile.json=/tmp/nuko-shard-report.json"],
  { cwd: input.cwd, env: { ...process.env, ...input.env }, stdio: ["ignore", log, log] });
process.exit(result.status ?? 1);
`;

function stateDir(env: NodeJS.ProcessEnv) {
  const dir = env.NUKO_TEST_SHARDS_STATE ?? NodePath.join(NodeOS.homedir(), ".nuko", "test-shards");
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function readDurations(env: NodeJS.ProcessEnv): Record<string, number> {
  try {
    return JSON.parse(
      NodeFS.readFileSync(NodePath.join(stateDir(env), "durations.json"), "utf8"),
    ) as Record<string, number>;
  } catch {
    return {};
  }
}

/** A suite's path from the repo root, whether it ran on a box or on this host. */
export const repoPath = (name: string, root: string) =>
  name.startsWith(`${boxRepo}/`)
    ? NodePath.posix.relative(boxRepo, name)
    : NodePath.relative(root, name);

function saveDurations(env: NodeJS.ProcessEnv, root: string, results: readonly ShardResult[]) {
  const durations = readDurations(env);
  for (const { report } of results)
    for (const suite of report?.testResults ?? [])
      if (suite.startTime !== undefined && suite.endTime !== undefined)
        durations[repoPath(suite.name, root)] = suite.endTime - suite.startTime;
  const file = NodePath.join(stateDir(env), "durations.json");
  NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify(durations), { mode: 0o600 });
  NodeFS.renameSync(`${file}.tmp`, file);
}

/** Longest-first assignment to the least loaded shard, by earlier durations. */
export function planShards(
  files: readonly string[],
  count: number,
  durations: Readonly<Record<string, number>>,
): string[][] {
  const known = files.map((file) => durations[file]).filter((ms) => ms !== undefined);
  const typical = known.length > 0 ? known.sort((a, b) => a - b)[known.length >> 1]! : 1_000;
  const weight = (file: string) =>
    durations[file] ?? (/\.browser\.test\./.test(file) ? 3 * typical : typical);
  const shards = Array.from({ length: Math.min(count, files.length) }, () => ({
    load: 0,
    files: [] as string[],
  }));
  for (const file of [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const lightest = shards.reduce((min, shard) => (shard.load < min.load ? shard : min));
    lightest.files.push(file);
    lightest.load += weight(file);
  }
  return shards.map((shard) => shard.files.sort());
}

/** Splits `test run [flags] [files]` into flags and the test files that exist under cwd. */
function splitArgs(cwd: string, vpArgs: readonly string[]) {
  if (vpArgs[0] !== "test" || vpArgs[1] !== "run")
    throw new Error("shard-tests runs `vp test run [flags] [files]` only.");
  const flags: string[] = ["test", "run"];
  const files: string[] = [];
  for (const arg of vpArgs.slice(2)) {
    if (!arg.startsWith("-") && testFile.test(arg) && NodeFS.existsSync(NodePath.join(cwd, arg)))
      files.push(arg);
    else flags.push(arg);
  }
  return { flags, files };
}

export function mergeReports(
  results: readonly ShardResult[],
  boxRoot: string,
  root: string,
): Report {
  const merged: Report = { success: true, testResults: [] };
  for (const { report, code } of results) {
    if (!report) {
      merged.success = false;
      continue;
    }
    for (const [key, value] of Object.entries(report)) {
      if (key.startsWith("num") && typeof value === "number")
        merged[key] = ((merged[key] as number | undefined) ?? 0) + value;
    }
    if (report.startTime !== undefined)
      merged.startTime = Math.min(merged.startTime ?? Infinity, report.startTime);
    merged.success &&= report.success && code === 0;
    for (const suite of report.testResults)
      merged.testResults.push({
        ...suite,
        name: suite.name.startsWith(boxRoot)
          ? NodePath.join(root, NodePath.relative(boxRoot, suite.name))
          : suite.name,
      });
  }
  return merged;
}

function localRun(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  reportPath?: string,
) {
  const extra = reportPath
    ? ["--reporter=default", "--reporter=json", `--outputFile.json=${reportPath}`]
    : [];
  return new Promise<number>((resolve) => {
    const child = NodeChildProcess.spawn(env.NUKO_REAL_VP ?? "vp", [...args, ...extra], {
      cwd,
      env,
      stdio: "inherit",
    });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Why this run cannot use instabox, or undefined when it can. */
async function unavailable(root: string, shards: number) {
  if (shards < 2) return "sharding is off (NUKO_TEST_SHARDS below 2)";
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before Effect dependencies are installed.
  if (process.platform === "win32") return "instabox sharding runs from Linux and macOS only";
  const who = await instabox(["whoami", "--json"], 30_000);
  if (who.code === 127) return "the instabox CLI is not installed";
  if (who.code !== 0) return `instabox is unavailable: ${lastLine(who)}`;
  if (git(root, "status", "--porcelain") !== "")
    return "the checkout has uncommitted changes, which boxes would not see";
  return undefined;
}

/** The snapshot of the seed a run creates boxes from once the seed's host refuses a fork. */
const forkSnapshotName = (runId: string) => `${runId}-fork`;

class Boxes {
  readonly all = new Map<string, Box>();
  readonly runId: string;
  readonly log: Log;
  /** Boxes this run started (or may have started), counted against `maxStarts`. */
  starts = 0;
  readonly maxStarts: number;
  /** Set once the seed's host refused a fork: later boxes come from the run's snapshot. */
  forkRefused = false;
  /** The run's snapshot of the seed, saved at most once; undefined when the save failed. */
  forkSnapshot: Promise<string | undefined> | undefined;
  constructor(runId: string, log: Log, maxStarts = Number.POSITIVE_INFINITY) {
    this.runId = runId;
    this.log = log;
    this.maxStarts = maxStarts;
  }
  /** Counts up to `wanted` new boxes against the cap; returns how many may start. */
  reserve(wanted: number) {
    const allowed = Math.max(0, Math.min(wanted, this.maxStarts - this.starts));
    this.starts += allowed;
    if (allowed < wanted)
      this.log(`box start cap ${this.maxStarts} reached: ${wanted - allowed} boxes not started`);
    return allowed;
  }
  meta() {
    return [
      "--meta",
      "nuko-test-shards=1",
      "--meta",
      `nuko-test-run=${this.runId}`,
      "--meta",
      `nuko-test-host=${NodeOS.hostname().toLowerCase()}`,
      "--meta",
      `nuko-test-pid=${process.pid}`,
    ];
  }
  add(box: Box) {
    this.all.set(box.id, box);
    return box;
  }
  /** Deletes the box; true once instabox confirms it is gone. */
  async remove(box: Box) {
    const result = await instabox(["rm", "--yes", box.id], 120_000);
    if (result.code === 0 || result.code === 4) {
      this.all.delete(box.id);
      return true;
    }
    this.log(`could not delete box ${box.name}: ${lastLine(result)}`);
    return false;
  }
  async removeAll() {
    await Promise.all([...this.all.values()].map((box) => this.remove(box)));
    // Boxes whose create was cut short appear only in the server's list.
    const refused = await sweepRun(this.runId, this.log);
    const snapshotLeft = this.forkSnapshot !== undefined && !(await removeForkSnapshot(this.runId));
    if (snapshotLeft) this.log(`could not delete snapshot ${forkSnapshotName(this.runId)}`);
    // A delete instabox refused is tried again for four minutes after this process ends.
    if (this.all.size > 0 || refused > 0 || snapshotLeft) cleanupLater(this.runId);
  }
}

/** Deletes the run's snapshot of the seed; true once it is gone or never existed. */
async function removeForkSnapshot(runId: string) {
  const removed = await instabox(["snapshot", "rm", "--yes", forkSnapshotName(runId)], 120_000);
  return removed.code === 0 || removed.code === 4;
}

/** Starts a process of its own that keeps deleting a run's boxes after this one has ended. */
function cleanupLater(runId: string) {
  NodeChildProcess.spawn(process.execPath, [import.meta.filename, "cleanup", runId], {
    detached: true,
    stdio: "ignore",
    env: instaboxEnv(),
  }).unref();
}

async function listTagged(...meta: string[]) {
  const result = await instabox(["ls", "--json", ...meta.flatMap((pair) => ["--meta", pair])]);
  if (result.code !== 0) return [];
  return JSON.parse(result.stdout) as Array<Box & { metadata?: Record<string, string> }>;
}

/** Deletes the boxes instabox lists for a run; returns how many deletes it refused. */
async function sweepRun(runId: string, log: Log) {
  const left = await listTagged("nuko-test-shards=1", `nuko-test-run=${runId}`);
  const refused = await Promise.all(
    left.map(async (box) => {
      const result = await instabox(["rm", "--yes", box.id], 120_000);
      if (result.code === 0 || result.code === 4) return 0;
      log(`could not delete box ${box.name}: ${lastLine(result)}`);
      return 1;
    }),
  );
  return refused.reduce((sum: number, one) => sum + one, 0);
}

/** Deletes boxes left by earlier runs from this host whose process is gone. */
async function sweepDead(log: Log) {
  const boxes = await listTagged(
    "nuko-test-shards=1",
    `nuko-test-host=${NodeOS.hostname().toLowerCase()}`,
  );
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const dead = boxes.filter((box) => !alive(Number(box.metadata?.["nuko-test-pid"] ?? 0)));
  if (dead.length > 0) log(`deleting ${dead.length} boxes left by an interrupted run`);
  await Promise.all(dead.map((box) => instabox(["rm", "--yes", box.id], 120_000)));
}

async function createBox(
  boxes: Boxes,
  name: string,
  source: { snapshot: string } | { template: true },
  env: NodeJS.ProcessEnv,
  deleteAfter: string,
  failFast = false,
) {
  // A create that failed may still have made a box, so it stays counted.
  if (boxes.reserve(1) === 0) throw new Error(`create ${name}: the run's box start cap is reached`);
  const org = env.NUKO_TEST_SHARDS_ORG ? ["--org", env.NUKO_TEST_SHARDS_ORG] : [];
  const size =
    "snapshot" in source
      ? []
      : [
          "--vcpus",
          env.NUKO_TEST_SHARDS_VCPUS ?? "8",
          "--mem-mib",
          env.NUKO_TEST_SHARDS_MEM ?? "16384",
        ];
  const from = "snapshot" in source ? ["--snapshot", source.snapshot] : [];
  for (let attempt = 1; ; attempt++) {
    const result = await instabox([
      "create",
      "--name",
      name,
      ...org,
      ...from,
      ...size,
      "--no-vault",
      "--secrets",
      "none",
      "--auto-suspend",
      "0",
      "--delete-after",
      deleteAfter,
      // No host with room: create nothing, rather than a stopped box.
      ...(failFast ? ["--fail-fast"] : []),
      ...boxes.meta(),
      "--json",
    ]);
    if (result.code === 0) {
      const box = JSON.parse(result.stdout) as Box;
      return boxes.add({ id: box.id, name: box.name });
    }
    // A create that timed out may still exist; the run's sweep deletes it.
    const retryable = result.code === 75 || /rate|per minute|starts/i.test(lastLine(result));
    if (!retryable || attempt >= 4) throw new Error(`create ${name}: ${lastLine(result)}`);
    await sleep(20_000 * attempt);
  }
}

/** The newest snapshot for this toolchain, preferring the exact lockfile match. */
async function findSnapshot(key: ReturnType<typeof snapshotKey>) {
  const result = await instabox(["snapshot", "ls", "--json"], 60_000);
  if (result.code !== 0) return { exact: undefined, usable: undefined, stale: [] as string[] };
  const all = (
    JSON.parse(result.stdout) as Array<{
      id: string;
      name: string;
      createdAt: string;
      state?: string;
    }>
  ).filter((snapshot) => snapshot.name.startsWith(snapshotPrefix));
  const ready = all
    .filter((snapshot) => !snapshot.state || snapshot.state === "ready")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const exact = ready.find((snapshot) => snapshot.name === key.name);
  const usable =
    exact ??
    ready.find((snapshot) => snapshot.name.startsWith(`${snapshotPrefix}${key.toolchain}-`));
  return {
    exact,
    usable,
    // Older candidates (an open PR, the last accepted main) keep the newest few in use.
    stale: all
      .filter((snapshot) => snapshot.name !== key.name)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(2)
      .map((snapshot) => snapshot.id),
  };
}

/** Commits a box's checkout already has, so a bundle carries only the rest. */
async function boxCommits(box: Box, root: string) {
  const refs = await boxScript(
    box,
    `set -e; cd ${boxRepo}; git fetch -q --no-tags ${upstreamUrl} +refs/heads/main:refs/remotes/upstream/main || true; git for-each-ref --format='%(objectname)'`,
  );
  if (refs.code !== 0) throw new Error(`${box.name} refs: ${lastLine(refs)}`);
  return [...new Set(refs.stdout.split("\n").filter((sha) => /^[0-9a-f]{40}$/.test(sha)))]
    .filter(
      (sha) =>
        NodeChildProcess.spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root })
          .status === 0,
    )
    .sort();
}

/** A bundle of HEAD without the commits a box has, or undefined when the box has HEAD. */
export function makeBundle(root: string, scratch: string, known: readonly string[]) {
  if (known.includes(git(root, "rev-parse", "HEAD"))) return undefined;
  const excluded = known;
  const bundle = NodePath.join(scratch, `${hash(...excluded).slice(0, 12)}.bundle`);
  if (NodeFS.existsSync(bundle)) return bundle;
  const made = NodeChildProcess.spawnSync(
    "git",
    ["bundle", "create", bundle, "HEAD", ...(excluded.length ? ["--not", ...excluded] : [])],
    { cwd: root, encoding: "utf8" },
  );
  if (made.status === 0) return bundle;
  // An empty bundle means the box already has the commit.
  if (made.stderr.includes("empty bundle")) return undefined;
  throw new Error(`git bundle: ${made.stderr.trim()}`);
}

/**
 * Boots a box (from the snapshot, or the template plus base setup) and brings its checkout to
 * the candidate commit: newer upstream commits come from GitHub, the rest as a git bundle.
 */
async function prepareBox(options: {
  boxes: Boxes;
  name: string;
  root: string;
  scratch: string;
  env: NodeJS.ProcessEnv;
  key: ReturnType<typeof snapshotKey>;
  snapshot: string | undefined;
  deleteAfter: string;
  log: Log;
}) {
  const { boxes, name, root, scratch, env, key, snapshot, deleteAfter, log } = options;
  const started = Date.now();
  const box = await createBox(
    boxes,
    name,
    snapshot ? { snapshot } : { template: true },
    env,
    deleteAfter,
  );
  const boot = (Date.now() - started) / 1000;
  if (!snapshot) {
    const pins = await instaboxRetry(
      ["exec", box.id, "--stdin", "--", "cat > /tmp/nuko-base-pins"],
      formatBasePins(key.node, key.vitePlus),
    );
    if (pins.code !== 0) throw new Error(`${name} pins: ${lastLine(pins)}`);
    const setup = await boxScript(box, baseSetupScript);
    if (setup.code !== 0) throw new Error(`${name} setup: ${lastLine(setup)}`);
    log(`${name}: base setup from the template done (${secondsSince(started)})`);
  }
  const commit = git(root, "rev-parse", "HEAD");
  const tree = git(root, "rev-parse", "HEAD^{tree}");
  const bundle = makeBundle(root, scratch, await boxCommits(box, root));
  let bundleBytes = 0;
  if (bundle) {
    bundleBytes = NodeFS.statSync(bundle).size;
    const pushed = await instabox(["push", box.id, bundle, "/tmp/nuko-candidate.bundle"]);
    if (pushed.code !== 0) throw new Error(`${name} push bundle: ${lastLine(pushed)}`);
  }
  const checkoutPins = await instaboxRetry(
    ["exec", box.id, "--stdin", "--", "cat > /tmp/nuko-checkout-pins"],
    formatCheckoutPins(key.node, commit, tree),
  );
  if (checkoutPins.code !== 0) throw new Error(`${name} checkout pins: ${lastLine(checkoutPins)}`);
  const checkout = await boxScript(box, checkoutSetupScript);
  if (checkout.code !== 0)
    throw new Error(
      `${name} checkout and install: ${checkout.stdout.slice(-2000)}${lastLine(checkout)}`,
    );
  const runner = await instaboxRetry(
    ["exec", box.id, "--stdin", "--", "cat > /data/home/nuko-shard.mjs"],
    shardRunner,
  );
  if (runner.code !== 0) throw new Error(`${name} runner: ${lastLine(runner)}`);
  return { box, boot, bundleBytes, seconds: (Date.now() - started) / 1000 };
}

const secondsSince = (start: number) => `${((Date.now() - start) / 1000).toFixed(0)} s`;

/** A box of the fork group `name`: `name` itself, or `name-N` from `--count`. */
const inForkGroup = (box: Box, name: string) =>
  box.name === name ||
  (box.name.startsWith(`${name}-`) && /^\d+$/.test(box.name.slice(name.length + 1)));

/**
 * Settles what a refused fork of the group `name` left (instabox keeps the boxes it made before a
 * failure): only this run's boxes of that exact group. After `fork_unavailable` the boxes come from
 * the CLI's own snapshot fallback, so up to `keep` running ones are kept and used; the rest are
 * deleted. `cleared` is false when the list or a delete failed, so no more boxes start beside them.
 */
async function settleRefusedGroup(boxes: Boxes, name: string, keep: number, reserved: number) {
  const listed = await instabox([
    "ls",
    "--json",
    "--meta",
    "nuko-test-shards=1",
    "--meta",
    `nuko-test-run=${boxes.runId}`,
  ]);
  let left: Array<Box & { state?: string }>;
  try {
    if (listed.code !== 0) throw new Error(lastLine(listed));
    left = (JSON.parse(listed.stdout) as typeof left).filter((box) => inForkGroup(box, name));
  } catch (error) {
    boxes.log(`could not list the boxes the refused fork ${name} left: ${String(error)}`);
    return { kept: [] as Box[], cleared: false };
  }
  // The fork's reservation stays counted until the list shows how many boxes it started.
  boxes.starts += left.length - reserved;
  const running = left.filter((box) => box.state === "running").slice(0, keep);
  const kept = running.map((box) => boxes.add({ id: box.id, name: box.name }));
  const removed = await Promise.all(
    left.filter((box) => !running.includes(box)).map((box) => boxes.remove(box)),
  );
  if (kept.length > 0) boxes.log(`kept ${kept.length} boxes the refused fork ${name} made`);
  const confirmed = removed.filter(Boolean).length;
  if (confirmed > 0) boxes.log(`deleted ${confirmed} boxes the refused fork ${name} left`);
  return { kept, cleared: removed.every(Boolean) };
}

/** The run's snapshot of the seed, saved once; creates from it start on any host with room. */
function seedSnapshot(boxes: Boxes, seed: Box) {
  boxes.forkSnapshot ??= (async () => {
    const name = forkSnapshotName(boxes.runId);
    const saved = await instabox(
      ["snapshot", "save", seed.id, "--name", name, "--json"],
      30 * 60_000,
    );
    if (saved.code !== 0) {
      boxes.log(`snapshot ${name} of the seed was not saved: ${lastLine(saved)}`);
      return undefined;
    }
    boxes.log(`saved snapshot ${name} of the seed; the boxes still needed start from it`);
    return name;
  })();
  return boxes.forkSnapshot;
}

/**
 * Copies the seed into `count` boxes: a native fork per batch of five, tried once. A fork the
 * seed's host refuses is not tried again there: the batch's missing boxes are created from the
 * run's snapshot of the seed, and so are all boxes asked for later in the run.
 */
async function forkBoxes(
  boxes: Boxes,
  seed: Box,
  count: number,
  deleteAfter: string,
  log: Log,
  prefix = boxes.runId,
) {
  const batches = Array.from({ length: Math.ceil(count / forkBatch) }, (_, index) =>
    Math.min(forkBatch, count - index * forkBatch),
  );
  const made: Box[] = [];
  await Promise.all(
    batches.map(async (wanted, index) => {
      const name = `${prefix}-${String.fromCharCode(97 + index)}`;
      let missing = wanted;
      if (!boxes.forkRefused) {
        const size = boxes.reserve(wanted);
        if (size === 0) return;
        const result = await instabox([
          "fork",
          seed.id,
          "--name",
          name,
          ...(size > 1 ? ["--count", String(size)] : []),
          "--delete-after",
          deleteAfter,
          "--json",
        ]);
        if (result.code === 0) {
          const { machines, native } = JSON.parse(result.stdout) as {
            machines: Box[];
            native?: boolean;
          };
          // The CLI made these through its own snapshot: the seed's host has no room.
          if (native === false) boxes.forkRefused = true;
          boxes.starts += machines.length - size;
          for (const box of machines) made.push(boxes.add({ id: box.id, name: box.name }));
          return;
        }
        log(`fork ${name} (${size} boxes): ${lastLine(result)}`);
        // The host refused (the CLI then says it cannot fork natively and tries a snapshot,
        // whose boxes are good copies even when a later create failed).
        const hostRefused = /fork_unavailable|cannot fork .* natively/.test(
          `${result.stderr}\n${result.stdout}`,
        );
        if (hostRefused) boxes.forkRefused = true;
        const settled = await settleRefusedGroup(boxes, name, hostRefused ? size : 0, size);
        made.push(...settled.kept);
        missing = size - settled.kept.length;
        // A full or busy host (fork_unavailable), a copy that stopped midway (75) or a plan
        // limit (5) gets its boxes from the snapshot; other errors would fail there too.
        if (!hostRefused && result.code !== 75 && result.code !== 5) return;
        if (!settled.cleared) {
          log(`fork ${name}: no more boxes while boxes of the refused fork may remain`);
          return;
        }
      }
      if (missing <= 0) return;
      const snapshot = await seedSnapshot(boxes, seed);
      if (!snapshot) return;
      const created = await Promise.allSettled(
        Array.from({ length: missing }, (_, offset) =>
          createBox(boxes, `${name}-s${offset + 1}`, { snapshot }, {}, deleteAfter, true),
        ),
      );
      for (const item of created) {
        if (item.status === "fulfilled") made.push(item.value);
        else log(`a box from snapshot ${snapshot} failed: ${String(item.reason)}`);
      }
    }),
  );
  return made;
}

async function runShardOnBox(
  box: Box,
  shard: Shard,
  flags: readonly string[],
  relative: string,
  env: Record<string, string>,
  scratch: string,
  timeoutSeconds: number,
  node: string,
  attempt = 1,
): Promise<ShardResult> {
  const started = Date.now();
  const where = box.name;
  const failed = (log: string): ShardResult => ({
    shard,
    code: -1,
    log,
    seconds: (Date.now() - started) / 1000,
    where,
  });
  const input = JSON.stringify({
    args: [...flags, ...(shard.native ? [`--shard=${shard.native}`] : [])],
    files: shard.files,
    cwd: NodePath.posix.join(boxRepo, relative),
    env,
    // As check:changed does: nightly test runs use CI's umask, not the service's 077.
    umask: env.CI?.startsWith("nuko-nightly-") ? 0o022 : process.umask(),
  });
  const write = await instaboxRetry(
    ["exec", box.id, "--stdin", "--", "cat > /tmp/nuko-shard.json"],
    input,
  );
  if (write.code !== 0) return failed(`input: ${lastLine(write)}`);
  const validNode = assertNodeVersion(node);
  const job = await instabox([
    "exec",
    "--background",
    box.id,
    "--env",
    `NODE_VERSION=${validNode}`,
    "--json",
    "--",
    `PATH="${nodeRuntimes}/$NODE_VERSION/bin":${vpBin}:$PATH node /data/home/nuko-shard.mjs`,
  ]);
  if (job.code !== 0) return failed(`start: ${lastLine(job)}`);
  const { jobId } = JSON.parse(job.stdout) as { jobId: string };
  const waited = await instabox(
    ["jobs", "wait", box.id, jobId, "--timeout", `${timeoutSeconds}s`],
    (timeoutSeconds + 120) * 1000,
  );
  const reportFile = NodePath.join(scratch, `${box.name}-${attempt}.json`);
  const logFile = NodePath.join(scratch, `${box.name}-${attempt}.log`);
  const [pulledReport, pulledLog] = await Promise.all([
    instaboxRetry(["pull", box.id, "/tmp/nuko-shard-report.json", reportFile]),
    instaboxRetry(["pull", box.id, "/tmp/nuko-shard.log", logFile]),
  ]);
  const log = pulledLog.code === 0 ? NodeFS.readFileSync(logFile, "utf8") : undefined;
  if (waited.code === 124) return failed(`timed out after ${timeoutSeconds} s`);
  if (pulledReport.code !== 0 || (waited.code !== 0 && waited.code !== 1))
    return failed(
      `exit ${waited.code}, report ${pulledReport.code === 0 ? "present" : "missing"}\n${log?.slice(-3000) ?? lastLine(waited)}`,
    );
  const report = JSON.parse(NodeFS.readFileSync(reportFile, "utf8")) as Report;
  return { shard, code: waited.code, report, log, seconds: (Date.now() - started) / 1000, where };
}

export type ShardContext = {
  flags: readonly string[];
  relative: string;
  env: Record<string, string>;
  scratch: string;
  timeoutSeconds: number;
  node: string;
  log: Log;
};

/** Runs a shard on its box; files that failed only on timeouts (a busy browser test) run once more. */
export async function runShard(box: Box, shard: Shard, context: ShardContext) {
  const { flags, relative, env, scratch, timeoutSeconds, node, log } = context;
  const result = await runShardOnBox(
    box,
    shard,
    flags,
    relative,
    env,
    scratch,
    timeoutSeconds,
    node,
  );
  // An error outside any test (Vitest leaves it out of its report) is never retried away.
  const timedOut =
    // Without the log there is no telling whether an error outside any test also failed it.
    result.code === 1 && result.report && result.log !== undefined && !hasUnhandledError(result.log)
      ? timedOutFiles(result.report, boxRepo, result.log)
      : undefined;
  if (!timedOut || shard.files.length === 0) return result;
  log(
    `shard ${shard.index + 1}: retrying ${timedOut.length} timed-out files once: ${timedOut.join(", ")}`,
  );
  const retry = await runShardOnBox(
    box,
    { ...shard, files: timedOut },
    flags,
    relative,
    env,
    scratch,
    timeoutSeconds,
    node,
    2,
  );
  if (retry.code !== 0 && retry.code !== 1) {
    // A retry that lost its box reruns the whole shard on a new one, as any lost box does, unless
    // another file failed too: that failure stands, so the first result does.
    const failed = result.report!.testResults.filter(
      (suite) => suite.status !== "passed" && suite.status !== "skipped",
    );
    return failed.length > timedOut.length ? result : retry;
  }
  const report = withRetry(result.report!, retry.report!);
  // Other files' failures and any error the retry hit still fail the shard.
  const code =
    retry.code === 0 && report.success && retry.log !== undefined && !hasUnhandledError(retry.log)
      ? 0
      : 1;
  log(`shard ${shard.index + 1}: the retry ${retry.code === 0 ? "passed" : "failed again"}`);
  return {
    ...result,
    code,
    report,
    // Without either log, the verdict cannot rule out an error outside any test.
    log:
      result.log === undefined || retry.log === undefined
        ? undefined
        : `${result.log}\n--- retry ---\n${retry.log}`,
    seconds: result.seconds + retry.seconds,
  };
}

async function runLocalShard(
  shard: Shard,
  flags: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  scratch: string,
): Promise<ShardResult> {
  const started = Date.now();
  const reportFile = NodePath.join(scratch, `local-${shard.index}.json`);
  const result = await spawnCommand(
    env.NUKO_REAL_VP ?? "vp",
    [
      ...flags,
      ...(shard.native ? [`--shard=${shard.native}`] : []),
      ...shard.files,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportFile}`,
    ],
    { cwd, env },
  );
  const report = NodeFS.existsSync(reportFile)
    ? (JSON.parse(NodeFS.readFileSync(reportFile, "utf8")) as Report)
    : undefined;
  return {
    shard,
    code: result.code,
    report,
    log: result.stdout + result.stderr,
    seconds: (Date.now() - started) / 1000,
    where: "this host",
  };
}

const ansi = /\u001b\[[0-9;]*m/g;
/** An error's own first line when a test, a hook or `vi.waitFor` ran out of time. */
const waitTimedOut =
  /^(?:TestTimeoutError: |(?:[A-Za-z]*Error: )?(?:Test|Hook) timed out in \d+ms|(?:[A-Za-z]*Error: )?Timed out in waitFor!)/;
/** The same for a Playwright action. */
const actionTimedOut = /^TimeoutError: .*\bTimeout \d+ms exceeded/;
/** A polled matcher (`expect.element`, `expect.poll`) that gave up, which only the console says. */
const pollGaveUp = /^Caused by: (?:[A-Za-z]*Error: )?Matcher did not succeed in time/;

/** Vitest's report of an error outside any test, which its JSON report leaves out. */
const unhandledError = /Unhandled (?:Errors?|Rejection)|unhandled errors? during the test run/;
export const hasUnhandledError = (log: string | undefined) => unhandledError.test(log ?? "");

/**
 * The errors the console prints for a test file: for each " FAIL " line, the error's own first
 * line and its "Caused by:" lines. The code frame, DOM and trace under it quote the test's source
 * and page, so they are left out. Vitest's JSON drops a Playwright timeout and a matcher's cause.
 */
function printedErrors(log: string, file: string) {
  const lines = log.replace(ansi, "").split("\n");
  // Vitest prints the path from the test's package; the report has it from the repo.
  const failedFile = (line: string | undefined) =>
    /^\s*FAIL\s.*?\s(\S+\.test\.[cm]?[jt]sx?)\s+>/.exec(line ?? "")?.[1];
  const errors: Array<{ first: string; causes: string[]; shared: boolean }> = [];
  for (let index = 0; index < lines.length; index++) {
    const printed = failedFile(lines[index]);
    if (!printed || !file.endsWith(`/${printed}`)) continue;
    // Tests whose errors have the same stack share one block: their " FAIL " lines, then the
    // first test's error.
    const shared = Boolean(failedFile(lines[index - 1]) ?? failedFile(lines[index + 1]));
    let next = index + 1;
    while (failedFile(lines[next])) next++;
    const first = lines[next] ?? "";
    const causes: string[] = [];
    for (next++; next < lines.length && !lines[next]!.includes("⎯⎯⎯"); next++)
      if (lines[next]!.startsWith("Caused by: ")) causes.push(lines[next]!);
    errors.push({ first, causes, shared });
  }
  return errors;
}

/**
 * Failed files that run once more: files whose every failure ran out of time (a test or hook
 * timeout, a Playwright action timeout, a polled matcher or `vi.waitFor` that gave up). Any other
 * failure in a file makes it stand as it is, as does a `vi.waitFor` that rethrew its callback's
 * error, which reads like that error thrown at once.
 */
export function timedOutFiles(report: Report, boxRoot: string, log = "") {
  const files = report.testResults
    .filter((suite) => suite.status !== "passed" && suite.status !== "skipped")
    .filter((suite) => {
      const failedTests = suite.assertionResults.filter((test) => test.status === "failed");
      if (/\.browser\.test\.[cm]?[jt]sx?$/.test(suite.name)) {
        const errors = printedErrors(log, suite.name);
        return (
          !suite.message &&
          errors.length > 0 &&
          errors.length >= failedTests.length &&
          errors.every(
            ({ first, causes, shared }) =>
              waitTimedOut.test(first) ||
              // A Playwright error's stack leaves its message out, so an action timeout printed
              // for several tests may stand for another test's different error.
              (!shared && actionTimedOut.test(first)) ||
              causes.some((line) => pollGaveUp.test(line)),
          )
        );
      }
      const messages = [
        ...(suite.message ? [suite.message] : []),
        ...failedTests.flatMap((test) => test.failureMessages),
      ];
      return (
        messages.length > 0 &&
        messages
          .map((message) => message.replace(ansi, "").trimStart())
          .every((message) => waitTimedOut.test(message) || actionTimedOut.test(message))
      );
    })
    .map((suite) => NodePath.posix.relative(boxRoot, suite.name));
  return files.length > 0 ? files : undefined;
}

/** The first report with the retried files' suites replaced by the retry's, counts adjusted. */
export function withRetry(first: Report, retry: Report): Report {
  const retried = new Set(retry.testResults.map((suite) => suite.name));
  const counts = (suites: readonly Suite[]) => {
    const tally: Record<string, number> = {};
    const add = (key: string) => (tally[key] = (tally[key] ?? 0) + 1);
    for (const suite of suites) {
      add("numTotalTestSuites");
      add(
        suite.status === "passed"
          ? "numPassedTestSuites"
          : suite.status === "failed"
            ? "numFailedTestSuites"
            : "numPendingTestSuites",
      );
      for (const test of suite.assertionResults) {
        add("numTotalTests");
        add(
          test.status === "passed"
            ? "numPassedTests"
            : test.status === "failed"
              ? "numFailedTests"
              : test.status === "todo"
                ? "numTodoTests"
                : "numPendingTests",
        );
      }
    }
    return tally;
  };
  const before = counts(first.testResults.filter((suite) => retried.has(suite.name)));
  const after = counts(retry.testResults);
  const merged: Report = {
    ...first,
    testResults: [
      ...first.testResults.filter((suite) => !retried.has(suite.name)),
      ...retry.testResults,
    ],
  };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
    if (typeof merged[key] === "number")
      merged[key] = (merged[key] as number) - (before[key] ?? 0) + (after[key] ?? 0);
  merged.success = merged.testResults.every(
    (suite) => suite.status === "passed" || suite.status === "skipped",
  );
  return merged;
}

function describe(results: readonly ShardResult[], merged: Report, root: string, log: Log) {
  for (const result of results) {
    const suites = result.report?.testResults ?? [];
    const failedFiles = suites.filter((suite) => suite.status !== "passed").length;
    log(
      `shard ${result.shard.index + 1} on ${result.where}: ${suites.length} files, ${failedFiles} failed, exit ${result.code}, ${result.seconds.toFixed(0)} s`,
    );
  }
  const files = merged.testResults;
  const failed = files.filter((suite) => suite.status !== "passed" && suite.status !== "skipped");
  for (const suite of failed) {
    const tests = suite.assertionResults.filter((test) => test.status === "failed");
    log(`FAIL ${NodePath.relative(root, suite.name)} (${tests.length} failing tests)`);
    for (const test of tests.slice(0, 10))
      log(`  × ${test.fullName}: ${(test.failureMessages[0] ?? "").split("\n")[0]?.slice(0, 300)}`);
    if (suite.message) log(`  suite error: ${suite.message.split("\n")[0]?.slice(0, 300)}`);
  }
  for (const result of results)
    if (result.code !== 0 && result.log)
      log(
        `--- shard ${result.shard.index + 1} output (last lines) ---\n${result.log.trimEnd().split("\n").slice(-40).join("\n")}`,
      );
  const count = (key: string) => (merged[key] as number | undefined) ?? 0;
  log(
    `Test Files  ${files.length - failed.length} passed | ${failed.length} failed (${files.length})`,
  );
  log(
    `Tests  ${count("numPassedTests")} passed | ${count("numFailedTests")} failed | ${count("numPendingTests") + count("numTodoTests")} skipped (${count("numTotalTests")})`,
  );
}

/** Runs the tests sharded across boxes; returns the exit code `vp test run` would have. */
export async function runShardedTests(options: ShardRunOptions): Promise<number> {
  const env = options.env ?? process.env;
  const log: Log = options.log ?? ((line) => console.log(`[shard-tests ${stamp()}] ${line}`));
  const shards = options.shards ?? Number(env.NUKO_TEST_SHARDS ?? 0);
  const root = git(options.cwd, "rev-parse", "--show-toplevel");
  const relative = NodePath.relative(root, NodeFS.realpathSync(options.cwd));
  const { flags, files } = splitArgs(options.cwd, options.vpArgs);
  const started = Date.now();

  const reason = await unavailable(root, shards);
  if (reason) {
    log(`running on this host: ${reason}`);
    return localRun(options.cwd, options.vpArgs, env, options.reportPath);
  }

  const runId = `nts-${new Date().toISOString().replace(/\D/g, "").slice(2, 12)}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  // The seed and each shard's box, with room for the boxes a refused fork leaves.
  const boxes = new Boxes(runId, log, 1 + 2 * shards);
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-shards-"));
  const timeoutSeconds = Number(env.CHECK_CHANGED_TIMEOUT ?? 7200);
  // A backstop for a run killed before it could delete its boxes.
  const deleteAfter = `${Math.min(24 * 60, Math.ceil(timeoutSeconds / 60) + 30)}m`;
  let cleaning: Promise<void> | undefined;
  const cleanUp = () => (cleaning ??= boxes.removeAll());
  const onSignal = (signal: NodeJS.Signals) => {
    log(`${signal}: deleting ${boxes.all.size} boxes`);
    // A detached process finishes the deletes if this one is killed first.
    cleanupLater(runId);
    void cleanUp().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);

  try {
    // Boxes an earlier run left can take a minute to delete; do not wait for them.
    void sweepDead(log);
    const key = snapshotKey(root);
    const snapshots = await findSnapshot(key);
    const planned: Shard[] =
      files.length > 0
        ? planShards(files, shards, readDurations(env)).map((list, index) => ({
            index,
            files: list,
          }))
        : Array.from({ length: shards }, (_, index) => ({
            index,
            files: [],
            native: `${index + 1}/${shards}`,
          }));
    log(
      `run ${runId}: ${files.length > 0 ? `${files.length} test files` : `the whole suite in ${relative || "."}`} on ${planned.length} boxes; snapshot ${snapshots.usable?.name ?? "none, building one"}`,
    );

    // One seed box (from the snapshot, or built from the template) prepares once and is forked
    // into the shard boxes, which keeps instabox calls far below its limit of 64 at once.
    // NUKO_TEST_SHARDS_PROVISION=create prepares each box from the snapshot instead.
    const provision =
      snapshots.usable && env.NUKO_TEST_SHARDS_PROVISION === "create" ? "create" : "fork";
    const prepare = (name: string) =>
      prepareBox({
        boxes,
        name,
        root,
        scratch,
        env,
        key,
        snapshot: snapshots.usable?.id,
        deleteAfter,
        log,
      });
    const describeSetup = (list: ReadonlyArray<Awaited<ReturnType<typeof prepare>>>) => {
      const range = (values: number[]) =>
        `${Math.min(...values).toFixed(0)}-${Math.max(...values).toFixed(0)} s`;
      return `boot ${range(list.map((item) => item.boot))}, ready ${range(list.map((item) => item.seconds))}, bundle ${(Math.max(...list.map((item) => item.bundleBytes)) / 1_048_576).toFixed(1)} MiB`;
    };
    const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
    let shardBoxes: Box[] = [];
    let saveFrom: Box | undefined;
    if (provision === "fork") {
      let seed: Awaited<ReturnType<typeof prepare>>;
      try {
        seed = await prepare(`${runId}-seed`);
      } catch (error) {
        log(`running on this host: the seed box failed: ${failure(error)}`);
        await cleanUp();
        return localRun(options.cwd, options.vpArgs, env, options.reportPath);
      }
      log(`seed box ready (${describeSetup([seed])})`);
      saveFrom = seed.box;
      const forkStarted = Date.now();
      shardBoxes = await forkBoxes(boxes, seed.box, planned.length, deleteAfter, log);
      log(`forked ${shardBoxes.length} shard boxes (${secondsSince(forkStarted)})`);
    } else {
      const made = await Promise.allSettled(
        planned.map((_, index) => prepare(`${runId}-${index + 1}`)),
      );
      const ready = made.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
      for (const item of made)
        if (item.status === "rejected") log(`a shard box failed: ${failure(item.reason)}`);
      if (ready.length > 0) log(`${ready.length} shard boxes ready (${describeSetup(ready)})`);
      shardBoxes = ready.map((item) => item.box);
      saveFrom = shardBoxes[0];
    }
    log(`${boxes.starts} box starts this run`);

    // A new lockfile or toolchain gets a new snapshot, saved live before its box runs tests.
    let saving: Promise<boolean> | undefined;
    if (!snapshots.exact && saveFrom) {
      const check = await boxScript(saveFrom, credentialCheck, 120_000);
      if (check.code !== 0) log(`not saving a snapshot: ${lastLine(check)}`);
      else
        saving = instabox(
          ["snapshot", "save", saveFrom.id, "--name", key.name, "--json"],
          30 * 60_000,
        ).then((saved) => {
          if (saved.code === 0) log(`saved snapshot ${key.name}`);
          else log(`snapshot ${key.name} was not saved: ${lastLine(saved)}`);
          return saved.code === 0;
        });
      // A live save freezes the disks briefly; let it start before that box runs anything.
      if (provision === "create") await sleep(5_000);
    }
    const refresh = (async () => {
      if (!(await saving)) return;
      for (const id of snapshots.stale) {
        const removed = await instabox(["snapshot", "rm", "--yes", id], 120_000);
        if (removed.code !== 0) log(`could not delete old snapshot ${id}: ${lastLine(removed)}`);
      }
    })();
    // The seed only seeds; it is deleted once its snapshot is saved.
    if (provision === "fork" && saveFrom) {
      const seed = saveFrom;
      void (saving ?? Promise.resolve()).then(() => boxes.remove(seed));
    }
    if (shardBoxes.length === 0) {
      await refresh;
      await cleanUp();
      log("running on this host: no shard box started");
      return localRun(options.cwd, options.vpArgs, env, options.reportPath);
    }
    // Fewer boxes than planned: spread the files over the boxes that started.
    const shardsToRun =
      shardBoxes.length === planned.length
        ? planned
        : files.length > 0
          ? planShards(files, shardBoxes.length, readDurations(env)).map((list, index) => ({
              index,
              files: list,
            }))
          : Array.from({ length: shardBoxes.length }, (_, index) => ({
              index,
              files: [],
              native: `${index + 1}/${shardBoxes.length}`,
            }));
    const boxEnv: Record<string, string> = {
      TZ: env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    for (const name of passedEnv) if (env[name] !== undefined) boxEnv[name] = env[name]!;
    log(`setup took ${secondsSince(started)}; running shards`);

    const results = await Promise.all(
      shardsToRun.map(async (shard, index) => {
        const box = shardBoxes[index]!;
        const final = await runShard(box, shard, {
          flags,
          relative,
          env: boxEnv,
          scratch,
          timeoutSeconds,
          node: key.node,
          log,
        });
        // The box a snapshot is saved from stays until the save ends.
        if (box !== saveFrom || provision === "fork") void boxes.remove(box);
        if (final.code !== -1) return final;
        log(
          `shard ${shard.index + 1} lost its box ${box.name} (${final.log?.split("\n")[0]}); running it on this host`,
        );
        return runLocalShard(shard, flags, options.cwd, env, scratch);
      }),
    );
    await refresh;
    await cleanUp();

    const merged = mergeReports(results, NodePath.posix.join(boxRepo), root);
    if (options.reportPath)
      NodeFS.writeFileSync(options.reportPath, JSON.stringify(merged), { mode: 0o600 });
    saveDurations(env, root, results);
    describe(results, merged, root, log);
    log(`total ${secondsSince(started)}`);
    return results.every((result) => result.code === 0) ? 0 : 1;
  } finally {
    await cleanUp();
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, onSignal);
  }
}

export {
  boxRepo,
  boxScript,
  Boxes,
  cleanupLater,
  type Box,
  describe as describeResults,
  findSnapshot,
  forkBoxes,
  instabox,
  instaboxEnv,
  instaboxRetry,
  lastLine,
  mergeReports as mergeShardReports,
  passedEnv,
  readDurations,
  saveDurations,
  secondsSince,
  snapshotKey,
  sweepDead,
  sweepRun,
  unavailable,
  vpBin,
  prepareBox,
  credentialCheck,
  type Log,
  type Shard,
};

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "cleanup" && argv[1]) {
    // A create or fork still in flight when the run was stopped registers its box later.
    for (let round = 0; round < 8; round++) {
      await sweepRun(argv[1], () => {});
      // A snapshot save still in flight registers later, so each round deletes it again.
      await removeForkSnapshot(argv[1]);
      await sleep(30_000);
    }
  } else {
    const separator = argv.indexOf("--");
    if (separator < 0)
      throw new Error("Usage: shard-tests.ts [--shards N] [--report FILE] -- test run ...");
    const own = argv.slice(0, separator);
    const value = (flag: string) => {
      const index = own.indexOf(flag);
      return index < 0 ? undefined : own[index + 1];
    };
    const shards = value("--shards");
    process.exitCode = await runShardedTests({
      cwd: process.cwd(),
      vpArgs: argv.slice(separator + 1),
      shards: shards === undefined ? undefined : Number(shards),
      reportPath: value("--report"),
    });
  }
}
