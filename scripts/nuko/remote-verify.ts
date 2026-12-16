// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Standalone maintenance tooling that runs with Node built-ins only.
// Runs the heavy catch-up checks on instabox boxes at once: check:changed, i18n and rebrand on one,
// the upstream baseline on one, build and database upgrades on one, the regression suite on one,
// and the tests (the changed-file tests with the whole t3 suite, and the Bot and Nuko tests) on 18
// more.
// See "Sharded test runs" in scripts/nuko/README.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { buildHosts, databasePath, maskSecrets } from "./maintenance.ts";
import { failedTests } from "./mac-worker.ts";
import { isRegressionTest } from "./regression-check.ts";

import {
  assertNodeVersion,
  boxRepo,
  boxScript,
  Boxes,
  cleanupLater,
  credentialCheck,
  describeResults,
  findSnapshot,
  forkBoxes,
  hasUnhandledError,
  instabox,
  instaboxRetry,
  lastLine,
  mergeShardReports,
  passedEnv,
  planShards,
  prepareBox,
  readDurations,
  repoPath,
  runShard,
  saveDurations,
  secondsSince,
  snapshotKey,
  sweepDead,
  unavailable,
  vpBin,
  type Box,
  type Log,
  type ShardResult,
} from "./shard-tests.ts";

const testShards = 16;
const botShards = 2;
const handoff = "/tmp/nuko-handoff";
const TEST = /\.test\.[cm]?[jt]sx?$/;
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;

function git(cwd: string, ...args: string[]) {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

/** The Vitest files `vp run check:changed <ref>` selects, as scripts/check-changed.ts does. */
export function changedTests(cwd: string, ref: string) {
  const base = git(cwd, "merge-base", "HEAD", ref).trim();
  const lines = (text: string) => text.split("\n").filter(Boolean);
  const files = [
    ...new Set([
      ...lines(git(cwd, "diff", "--name-only", "--no-renames", base, "--")),
      ...lines(git(cwd, "ls-files", "--others", "--exclude-standard")),
    ]),
  ].sort();
  const code = files.filter(
    (file) => CODE.test(file) && NodeFS.existsSync(NodePath.join(cwd, file)),
  );
  const tests = new Set(code.filter((file) => TEST.test(file)));
  for (const file of code) {
    const dir = NodePath.dirname(file);
    const prefix = `${NodePath.basename(file).replace(CODE, "")}.`;
    for (const entry of NodeFS.readdirSync(NodePath.join(cwd, dir)))
      if (entry.startsWith(prefix) && TEST.test(entry)) tests.add(NodePath.join(dir, entry));
  }
  if (files.includes("docs/user/t3-connect-troubleshooting.md"))
    tests.add("apps/server/src/cloud/ConnectReachability.test.ts");
  const require = NodeModule.createRequire(import.meta.url);
  const { decide, readWorkspace } = require(NodePath.join(cwd, ".github/scripts/ci-changes.cjs"));
  // ci-changes.cjs reads the workspace from the working directory and logs its reasons.
  const cwdBefore = process.cwd();
  const print = console.error;
  process.chdir(cwd);
  console.error = () => {};
  try {
    if ((decide(files, readWorkspace(), false).affected as string[]).includes("t3"))
      tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  } finally {
    console.error = print;
    process.chdir(cwdBefore);
  }
  return [...tests].filter((file) => !/^\.github[/\\]scripts[/\\]/.test(file)).sort();
}

/** Starts a bash script on a box in the background and waits for it; returns its exit and log. */
async function boxJob(
  box: Box,
  name: string,
  script: string,
  scratch: string,
  timeoutSeconds: number,
  node: string,
) {
  const validNode = assertNodeVersion(node);
  const file = `/tmp/nuko-job-${name}`;
  const written = await instaboxRetry(
    ["exec", box.id, "--stdin", "--", `cat > ${file}.sh`],
    script,
  );
  if (written.code !== 0) return { code: -1, log: `could not start: ${lastLine(written)}` };
  const job = await instabox([
    "exec",
    "--background",
    box.id,
    "--env",
    `NODE_VERSION=${validNode}`,
    "--json",
    "--",
    `bash ${file}.sh > ${file}.log 2>&1`,
  ]);
  if (job.code !== 0) return { code: -1, log: `could not start: ${lastLine(job)}` };
  const { jobId } = JSON.parse(job.stdout) as { jobId: string };
  const waited = await instabox(
    ["jobs", "wait", box.id, jobId, "--timeout", `${timeoutSeconds}s`],
    (timeoutSeconds + 120) * 1000,
  );
  const local = NodePath.join(scratch, `${name}.log`);
  const pulled = await instaboxRetry(["pull", box.id, `${file}.log`, local]);
  const log = pulled.code === 0 ? NodeFS.readFileSync(local, "utf8") : "(no log)";
  return { code: waited.code, log };
}

/** Polls a box for a file and returns its text once it exists. */
async function awaitBoxFile(box: Box, path: string, scratch: string, done: () => boolean) {
  const local = NodePath.join(scratch, NodeCrypto.randomUUID());
  while (!done()) {
    const probe = await instaboxRetry(["exec", box.id, "--", `test -f ${path}`]);
    if (probe.code === 0) {
      const pulled = await instaboxRetry(["pull", box.id, path, local]);
      if (pulled.code === 0) return NodeFS.readFileSync(local, "utf8");
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  return undefined;
}

/** Failed test files in shard results, and whether a shard failed outside any file. */
export function failures(results: readonly ShardResult[], root: string) {
  const files = new Set<string>();
  let unattributed = false;
  for (const result of results) {
    const failed = (result.report?.testResults ?? []).filter(
      (suite) => suite.status !== "passed" && suite.status !== "skipped",
    );
    for (const suite of failed) files.add(repoPath(suite.name, root));
    // Vitest leaves errors outside any test out of its report; an excused file cannot hide one.
    // A log that could not be read may hide one too.
    if (
      result.code !== 0 &&
      (failed.length === 0 || result.log === undefined || hasUnhandledError(result.log))
    )
      unattributed = true;
  }
  return { files, unattributed };
}

/** Where this host's maintenance scripts go on a box; the checks run this host's copy. */
export const hostScripts = "/data/tmp/nuko-host/scripts/nuko";
/** The maintenance files a remote check runs from this host, not from the candidate. */
export const hostScriptFiles = [
  "maintenance.ts",
  "test-baseline.ts",
  "regression-check.ts",
  "upstream-test-failures.json",
  "runtime.sh",
] as const;
const nodeRuntimes = "/data/home/.local/share/vite-plus/js_runtime/node";

/**
 * Each script's shell. `pins` are commits whose own Node pin must resolve too (an older base or
 * upstream checkout), as runtime.sh finds it under FNM_DIR.
 */
export const header = (umask: number, pins: readonly string[] = []) => `set -uo pipefail
[[ "\${NODE_VERSION:-}" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || { echo "Unexpected Node version" >&2; exit 1; }
export PATH="${nodeRuntimes}/$NODE_VERSION/bin":${vpBin}:$PATH NUKO_NODE="${nodeRuntimes}/$NODE_VERSION/bin/node" FNM_DIR=/data/tmp/fnm
umask ${umask.toString(8).padStart(3, "0")}
cd ${boxRepo}
need_node() {
  local v
  v=$(git show "$1:package.json" | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.stdout.write(JSON.parse(s).engines.node))') || return 1
  [[ "$v" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || return 1
  [ -x "${nodeRuntimes}/$v/bin/node" ] || vp env install "$v" >/dev/null || return 1
  mkdir -p "$FNM_DIR/node-versions/v$v"
  ln -sfn "${nodeRuntimes}/$v" "$FNM_DIR/node-versions/v$v/installation"
}
for pin in ${pins.join(" ")}; do need_node "$pin" || { echo "no Node for $pin"; exit 1; }; done
`;

/** check:changed hands its main test step to this host through files, and the rest runs here. */
const checksScript = (umask: number, base: string, upstreamMain: string, timeoutSeconds: number) =>
  `${header(umask)}
bin=node_modules/.bin
mv $bin/vp $bin/vp.nuko-real
cat > $bin/vp <<'SHIM'
#!/bin/sh
case " $* " in
  *" --passWithNoTests "*)
    if [ "$1" = test ] && [ "$2" = run ]; then
      mkdir -p ${handoff}
      printf '%s\\n' "$@" > ${handoff}/request.tmp && mv ${handoff}/request.tmp ${handoff}/request
      while [ ! -f ${handoff}/code ]; do sleep 2; done
      cat ${handoff}/output
      exit "$(cat ${handoff}/code)"
    fi ;;
esac
exec "$(dirname "$0")/vp.nuko-real" "$@"
SHIM
chmod +x $bin/vp
status=0
echo "== check:changed"
CHECK_CHANGED_TIMEOUT=${timeoutSeconds} CI=nuko-nightly-${upstreamMain} vp run check:changed ${base} || status=1
echo "== i18n:check"
vp run i18n:check || status=1
echo "== rebrand test"
vp test run scripts/lib/nuko/rebrand.test.ts || status=1
exit $status
`;

export const baselineScript = (
  umask: number,
  upstreamMain: string,
  scripts: string = hostScripts,
) =>
  `${header(umask, [upstreamMain])}
mkdir -p /data/tmp/nuko-baseline
node --input-type=module -e '
import * as fs from "node:fs";
import { verifyBaseline } from "${scripts}/test-baseline.ts";
const selected = new Set(JSON.parse(fs.readFileSync("/tmp/nuko-selected.json", "utf8")));
const allowance = verifyBaseline("${boxRepo}", "/data/tmp/nuko-baseline", "${boxRepo}", "${upstreamMain}", selected, (text) => console.log("note: " + text));
fs.writeFileSync("/tmp/nuko-allowance.json", JSON.stringify(allowance));
console.log("allowance: " + JSON.stringify(allowance));
'
`;

/**
 * Runs the candidate's regression suite through this host's regression-check.ts, with CI's umask
 * as the other test steps. Exits non-zero with the reason when the suite did not pass.
 */
export const regressionScript = (nukoMain: string, scripts: string = hostScripts) =>
  `${header(0o022)}
node --input-type=module -e '
import { runRegressionSuite } from "${scripts}/regression-check.ts";
try {
  const result = runRegressionSuite({ cwd: "${boxRepo}", nukoMain: "${nukoMain}", report: "/tmp/nuko-regression.json", node: process.execPath });
  console.log(result.ran ? "the regression suite passed" : "skipped the regression suite: " + result.reason);
} catch (error) {
  console.error(error.message);
  if (error.cause?.commandLog) console.error(error.cause.commandLog);
  process.exit(1);
}
'
`;

const umaskThatLetsPnpmHardLinkTheStore = 0o022;

export const buildScript = (
  umask: number,
  base: string,
  rollback: string | null,
  scripts: string = hostScripts,
) =>
  `${header(umask, [...new Set([base, ...(rollback === null ? [] : [rollback])])])}
mkdir -p /data/tmp/nuko-build
node --input-type=module -e '
import { verifyUpgrade } from "${scripts}/maintenance.ts";
await verifyUpgrade({ repo: "${boxRepo}", cwd: "${boxRepo}", scratch: "/data/tmp/nuko-build", base: "${base}", rollback: ${JSON.stringify(rollback)} });
console.log("upgraded a database the base build made, and the build before this one reopened it");
'
`;

/** Copies this host's maintenance scripts to a box, so a candidate cannot change its own checks. */
async function sendHostScripts(box: Box) {
  for (const name of hostScriptFiles) {
    const text = NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8");
    const sent = await instaboxRetry(
      ["exec", box.id, "--stdin", "--", `mkdir -p ${hostScripts} && cat > ${hostScripts}/${name}`],
      text,
    );
    if (sent.code !== 0)
      throw new Error(`Could not send ${name} to ${box.name}: ${lastLine(sent)}`);
  }
}

/**
 * Whether the checks also upgrade a copy of this host's database. That needs the candidate's
 * dependencies installed here, so a host that runs Bots (it has build hosts) skips it: its update
 * runs the same check with the copied build before it switches builds.
 */
export function probesHostDatabase(home: string, env: NodeJS.ProcessEnv) {
  return NodeFS.existsSync(databasePath(home)) && buildHosts(env).length === 0;
}

/**
 * Migrates a copy of this host's database with the candidate, and has the builds a failed update
 * would roll back to reopen it. That needs their dependencies, not a build. The database never
 * leaves this host, whichever machine runs the other checks.
 */
export async function probeHostDatabase(options: {
  repo: string;
  cwd: string;
  hostScratch: string;
  rollback: string | null;
  home: string;
  env: NodeJS.ProcessEnv;
  /** Where the failure log goes, kept with the run's logs. */
  scratch: string;
  runId: string;
}) {
  const { repo, cwd, hostScratch, rollback, home, env, scratch, runId } = options;
  // A child process, so the installs and migration do not stall the remote orchestration.
  const probe = `
    import { verifyLiveUpgrade } from ${JSON.stringify(NodePath.join(import.meta.dirname, "maintenance.ts"))};
    await verifyLiveUpgrade(JSON.parse(process.argv[1]));
  `;
  // Installing in a checkout on another disk (the temporary folder) would download every
  // package again.
  const input = JSON.stringify({ repo, cwd, scratch: hostScratch, rollback, root: home });
  const output = await new Promise<{ code: number; text: string }>((resolve) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", probe, input],
      // Its own process group, so the deadline also ends the install or server it started.
      { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    let text = "";
    child.stdout.on("data", (chunk) => (text += chunk));
    child.stderr.on("data", (chunk) => (text += chunk));
    // A live database that keeps changing can restart the backup without end.
    const timer = setTimeout(() => {
      text += "\nstopped after 30 minutes";
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, 30 * 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, text: String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, text });
    });
  });
  if (output.code !== 0) {
    // Its output can quote database contents, so it stays in this host's run logs.
    NodeFS.writeFileSync(NodePath.join(scratch, "host-database.log"), output.text, {
      mode: 0o600,
    });
    throw new Error(
      `The candidate could not upgrade a copy of this host's database, or an earlier build could not reopen it (exit ${output.code}). The output is in ~/.nuko/test-shards/runs/${runId}/host-database.log.`,
    );
  }
}

/** Keeps each box's log, secrets masked, under ~/.nuko/test-shards/runs for the last 5 runs. */
export function keepLogs(scratch: string, runId: string, env: NodeJS.ProcessEnv) {
  try {
    const runs = NodePath.join(
      env.NUKO_TEST_SHARDS_STATE ?? NodePath.join(NodeOS.homedir(), ".nuko", "test-shards"),
      "runs",
    );
    const target = NodePath.join(runs, runId);
    NodeFS.mkdirSync(target, { recursive: true, mode: 0o700 });
    for (const name of NodeFS.readdirSync(scratch).filter((file) => file.endsWith(".log")))
      NodeFS.writeFileSync(
        NodePath.join(target, name),
        maskSecrets(NodeFS.readFileSync(NodePath.join(scratch, name), "utf8")),
        { mode: 0o600 },
      );
    // Oldest first by time: Mac and instabox runs share the folder with different name prefixes.
    const kept = NodeFS.readdirSync(runs)
      .map((name) => ({ name, at: NodeFS.statSync(NodePath.join(runs, name)).mtimeMs }))
      .sort((one, other) => one.at - other.at)
      .map((entry) => entry.name);
    for (const old of kept.slice(0, -5))
      NodeFS.rmSync(NodePath.join(runs, old), { recursive: true, force: true });
  } catch {
    // Logs are for diagnosis only.
  }
}

export type RemoteVerifyOptions = {
  /** The repository `cwd` is a worktree of. */
  readonly repo: string;
  readonly cwd: string;
  readonly base: string;
  /** The Nuko main a host runs before this build; null for none. */
  readonly rollback: string | null;
  readonly upstreamMain: string;
  /** Files the upstream baseline compares, as catch-up.ts selects them. */
  readonly selected: ReadonlySet<string>;
  readonly botsAndNuko: readonly string[];
  /** The t3 package's test files, which all run. */
  readonly t3Tests: readonly string[];
  /** The Nuko main the candidate merges, whose regression tests it must keep. */
  readonly nukoMain: string;
  /** This host's Nuko home, whose database the candidate must upgrade as a copy. */
  readonly home: string;
  /** A folder on the checkout's disk for that copy and the checkouts that reopen it. */
  readonly hostScratch: string;
  /** The Mac's run already upgraded that copy, so it is not repeated. */
  readonly hostProbed?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly step: (name: string) => void;
  readonly note: (text: string) => void;
};

/**
 * Verifies the candidate on boxes. Returns false when instabox cannot run it, so the caller runs
 * the checks here; throws when a check fails.
 */
export async function verifyOnBoxes(options: RemoteVerifyOptions): Promise<boolean> {
  const { repo, cwd, base, rollback, upstreamMain, selected, botsAndNuko, home, env, step, note } =
    options;
  const { hostScratch, t3Tests, nukoMain } = options;
  const log: Log = (line) => {
    console.log(`[remote-verify ${new Date().toISOString().slice(11, 19)}] ${line}`);
    note(line);
  };
  const reason = await unavailable(cwd, 2 + testShards);
  if (reason) {
    log(`running the checks on this host: ${reason}`);
    return false;
  }
  const key = snapshotKey(cwd);
  const snapshots = await findSnapshot(key);
  // The Node version the boxes run, from the candidate's pin.
  const node = key.node;
  step("Verify on instabox boxes");
  const started = Date.now();
  const runId = `nra-${new Date().toISOString().replace(/\D/g, "").slice(2, 12)}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  // Two seed tries, then each box the run needs and one replacement for each.
  const boxes = new Boxes(runId, log, 2 + 2 * (testShards + botShards + 4));
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-remote-"));
  const timeoutSeconds = Number(env.CHECK_CHANGED_TIMEOUT ?? 7200);
  // The checks box may run four hours, as check:changed may on the host.
  const deleteAfter = `${Math.min(24 * 60, Math.max(4 * 60, Math.ceil((2 * timeoutSeconds) / 60)) + 30)}m`;
  const umask = process.umask();
  const onSignal = (signal: NodeJS.Signals) => {
    cleanupLater(runId);
    void boxes.removeAll().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
  try {
    // Boxes an earlier run left can take a minute to delete; do not wait for them.
    void sweepDead(log);
    // The t3 suite shares the changed-file shards: most changed files are its own.
    const tests = [...new Set([...changedTests(cwd, base), ...t3Tests])].sort();
    const durations = readDurations(env);
    const testPlan = planShards(tests, testShards, durations);
    const botPlan = planShards([...botsAndNuko], botShards, durations);
    log(
      `run ${runId}: ${tests.length} changed-file and t3 test files on ${testPlan.length} boxes, ${botsAndNuko.length} Bot and Nuko test files on ${botPlan.length}, and 4 boxes for checks, baseline, build and the regression suite, from ${snapshots.usable?.name ?? "the template (building a snapshot)"}`,
    );

    // This host's database never leaves it: the candidate migrates a copy here, and the builds a
    // failed update would roll back to reopen it. That needs their dependencies, not a build.
    const liveProbe = (async () => {
      if (!probesHostDatabase(home, env) || options.hostProbed) return;
      await probeHostDatabase({ repo, cwd, hostScratch, rollback, home, env, scratch, runId });
      log(
        `the candidate upgraded a copy of this host's database, and the earlier builds reopened it (${secondsSince(started)})`,
      );
    })();
    liveProbe.catch(() => {});
    // The probe installs in this checkout and works in the scratch folder, so the checks start
    // on this host only once it has ended. They run it again themselves.
    const onThisHost = async (why: string) => {
      log(`running the checks on this host: ${why}`);
      await liveProbe.catch(() => {});
      return false;
    };

    // One seed box takes the candidate and installs; forks copy its disks on its host in seconds,
    // so the other boxes skip that work and instabox sees far fewer calls.
    const prepareOnce = (name: string) =>
      prepareBox({
        boxes,
        name,
        root: cwd,
        scratch,
        env,
        key,
        // Without a snapshot for this toolchain, the seed is built from the template and saved.
        snapshot: snapshots.usable?.id,
        deleteAfter,
        log: () => {},
      });
    // Without a seed box (quota, capacity, an outage), the checks run on this host instead.
    let seedBox: Box;
    try {
      let seed;
      try {
        seed = await prepareOnce(`${runId}-seed`);
      } catch (error) {
        log(`the seed box failed: ${error instanceof Error ? error.message : String(error)}`);
        seed = await prepareOnce(`${runId}-seed-again`);
      }
      log(`seed box ready in ${seed.seconds.toFixed(0)} s (boot ${seed.boot.toFixed(0)} s)`);
      seedBox = seed.box;
    } catch (error) {
      return await onThisHost(
        `no seed box (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    const seedReady = Promise.resolve(seedBox);
    const needed = testPlan.length + botPlan.length + 4;
    const forkStarted = Date.now();
    const forkedBoxes = await forkBoxes(boxes, seedBox, needed, deleteAfter, log);
    // Quota or capacity ran out after the seed started: the checks run on this host.
    if (forkedBoxes.length === 0) return await onThisHost("no box could be forked from the seed");
    log(
      `forked ${forkedBoxes.length} of ${needed} boxes in ${secondsSince(forkStarted)}; ${boxes.starts} box starts`,
    );
    const forked = Promise.resolve(forkedBoxes);
    // The seed's disks become the new snapshot when the lockfile or toolchain changed.
    const refresh = (async () => {
      if (snapshots.exact) return;
      const seed = await seedReady;
      const check = await boxScript(seed, credentialCheck, 300_000);
      if (check.code !== 0) return log(`not saving a snapshot: ${lastLine(check)}`);
      const saved = await instabox(
        ["snapshot", "save", seed.id, "--name", key.name, "--json"],
        30 * 60_000,
      );
      if (saved.code !== 0) return log(`snapshot ${key.name} was not saved: ${lastLine(saved)}`);
      log(`saved snapshot ${key.name}`);
      for (const id of snapshots.stale) {
        const removed = await instabox(["snapshot", "rm", "--yes", id], 120_000);
        if (removed.code !== 0) log(`could not delete old snapshot ${id}: ${lastLine(removed)}`);
      }
    })();
    let next = 0;
    let replacements = 0;
    /** The next forked box, or a new fork when they ran out (a replacement). */
    const prepare = async (name: string) => {
      const list = await forked;
      const box = list[next++];
      if (box) return { box };
      const [extra] = await forkBoxes(
        boxes,
        await seedReady,
        1,
        deleteAfter,
        log,
        `${runId}-r${++replacements}`,
      );
      if (!extra) throw new Error(`${name}: no box could be forked`);
      return { box: extra };
    };
    const boxEnv: Record<string, string> = {
      TZ: env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    for (const name of passedEnv) if (env[name] !== undefined) boxEnv[name] = env[name]!;
    const testEnv = { ...boxEnv, CI: `nuko-nightly-${upstreamMain}` };
    const shardContext = (shardEnv: Record<string, string>) => ({
      flags: ["test", "run", "--passWithNoTests"],
      relative: "",
      env: shardEnv,
      scratch,
      timeoutSeconds,
      node,
      log,
    });
    // A shard whose box fails (not its tests) runs once more on a new box.
    const shardJob = async (
      name: string,
      files: string[],
      index: number,
      shardEnv: Record<string, string>,
    ): Promise<ShardResult> => {
      let result: ShardResult | undefined;
      for (const attempt of [1, 2]) {
        const boxName = attempt === 1 ? name : `${name}-again`;
        try {
          const ready = await prepare(boxName);
          result = await runShard(ready.box, { index, files }, shardContext(shardEnv));
          void boxes.remove(ready.box);
        } catch (error) {
          result = undefined;
          log(`${boxName} failed: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (result.code !== -1) return result;
        log(`${boxName} lost its box: ${result.log?.split("\n")[0] ?? "no log"}`);
      }
      throw new Error(
        `${name} failed twice on instabox: ${result?.log?.split("\n")[0] ?? "no box"}`,
      );
    };
    /** As Promise.all, but it waits for every job, so no shard outlives the cleanup below. */
    const every = async (jobs: ReadonlyArray<Promise<ShardResult>>) =>
      (await Promise.allSettled(jobs)).map((job) => {
        if (job.status === "rejected") throw job.reason;
        return job.value;
      });
    let allowance: string[] | undefined;
    let checksDone = false;
    const testRun = every(
      testPlan.map((files, index) => shardJob(`${runId}-t${index + 1}`, files, index, testEnv)),
    );
    const botRun = every(
      botPlan.map((files, index) => shardJob(`${runId}-b${index + 1}`, files, index, boxEnv)),
    );
    const baseline = (async () => {
      const { box } = await prepare(`${runId}-baseline`);
      await sendHostScripts(box);
      const input = JSON.stringify([...selected]);
      await instaboxRetry(
        ["exec", box.id, "--stdin", "--", "cat > /tmp/nuko-selected.json"],
        input,
      );
      const job = await boxJob(
        box,
        "baseline",
        baselineScript(umaskThatLetsPnpmHardLinkTheStore, upstreamMain),
        scratch,
        timeoutSeconds,
        node,
      );
      const local = NodePath.join(scratch, "allowance.json");
      const pulled = await instaboxRetry(["pull", box.id, "/tmp/nuko-allowance.json", local]);
      void boxes.remove(box);
      if (job.code !== 0 || pulled.code !== 0)
        throw new Error(
          `Upstream baseline failed:\n${job.log.trimEnd().split("\n").slice(-30).join("\n")}`,
        );
      allowance = JSON.parse(NodeFS.readFileSync(local, "utf8")) as string[];
      log(
        `upstream baseline: ${allowance.length} files with failures upstream shares (${secondsSince(started)})`,
      );
      return allowance;
    })();
    const buildRun = (async () => {
      const { box } = await prepare(`${runId}-build`);
      await sendHostScripts(box);
      const job = await boxJob(
        box,
        "build",
        buildScript(umaskThatLetsPnpmHardLinkTheStore, base, rollback),
        scratch,
        timeoutSeconds,
        node,
      );
      void boxes.remove(box);
      if (job.code !== 0)
        throw new Error(
          `Build and database upgrade failed:\n${job.log.trimEnd().split("\n").slice(-40).join("\n")}`,
        );
      log(`build, database upgrade and rollback passed (${secondsSince(started)})`);
    })();
    const regressionRun = (async () => {
      const { box } = await prepare(`${runId}-regression`);
      await sendHostScripts(box);
      const job = await boxJob(
        box,
        "regression",
        regressionScript(nukoMain),
        scratch,
        timeoutSeconds,
        node,
      );
      void boxes.remove(box);
      if (job.code !== 0)
        throw new Error(
          `The regression suite failed:\n${job.log.trimEnd().split("\n").slice(-60).join("\n")}`,
        );
      log(
        `${job.log.trim().split("\n").at(-1) ?? "the regression suite passed"} (${secondsSince(started)})`,
      );
    })();
    const checks = (async () => {
      const { box } = await prepare(`${runId}-checks`);
      const job = boxJob(
        box,
        "checks",
        checksScript(umask, base, upstreamMain, timeoutSeconds),
        scratch,
        // As catch-up.ts gives check:changed on this host: four hours in all.
        4 * 3600,
        node,
      ).finally(() => {
        checksDone = true;
      });
      let testStep: string[] | undefined;
      // check:changed asks for its test step; the shards answer it once the baseline is known.
      const request = await awaitBoxFile(box, `${handoff}/request`, scratch, () => checksDone);
      if (request !== undefined) {
        let code = 1;
        let lines: string[];
        try {
          const asked = request.split("\n").filter((arg) => TEST.test(arg));
          const results = await testRun;
          // As check:changed does here: a file is excused only while the candidate's own list
          // names it too. The list is read only when there is something to excuse.
          const allowed = await baseline;
          const listed =
            allowed.length === 0
              ? {}
              : (JSON.parse(
                  NodeFS.readFileSync(
                    NodePath.join(cwd, "scripts/nuko/upstream-test-failures.json"),
                    "utf8",
                  ),
                ) as Record<string, unknown>);
          const excused = new Set(
            allowed.filter((file) => Object.hasOwn(listed, file) && !isRegressionTest(file)),
          );
          const { files: failed, unattributed } = failures(results, cwd);
          const missing = asked.filter((file) => !tests.includes(file));
          const blocking = [...failed].filter((file) => asked.includes(file) && !excused.has(file));
          lines = [
            `${asked.length} test files ran on ${results.length} instabox boxes.`,
            ...failedTests(
              results.map((result) => result.report),
              (name) => repoPath(name, cwd),
            ).map(
              ({ file, name }) =>
                `FAIL ${file} > ${name}${excused.has(file) ? " (upstream fails the same way)" : ""}`,
            ),
            ...(missing.length > 0 ? [`not run on the boxes: ${missing.join(", ")}`] : []),
            ...(unattributed ? ["a shard failed outside any test file"] : []),
          ];
          code = blocking.length > 0 || missing.length > 0 || unattributed ? 1 : 0;
        } catch (error) {
          lines = [
            `the instabox test run failed: ${error instanceof Error ? error.message : String(error)}`,
          ];
        }
        await instaboxRetry(
          ["exec", box.id, "--stdin", "--", `cat > ${handoff}/output`],
          `${lines.join("\n")}\n`,
        );
        await instaboxRetry(["exec", box.id, "--", `echo ${code} > ${handoff}/code`]);
        if (code !== 0) testStep = lines;
      }
      const done = await job;
      void boxes.remove(box);
      if (done.code !== 0)
        throw new Error(
          `check:changed, i18n or rebrand failed:\n${(testStep ?? done.log.trimEnd().split("\n").slice(-60)).join("\n")}`,
        );
      log(`check:changed, i18n:check and the rebrand test passed (${secondsSince(started)})`);
    })();
    const t3 = (async () => {
      const results = await testRun;
      const excused = new Set((await baseline).filter((file) => !isRegressionTest(file)));
      const suite = new Set(t3Tests);
      const { files: failed, unattributed } = failures(results, cwd);
      const blocking = [...failed].filter((file) => suite.has(file) && !excused.has(file));
      if (blocking.length > 0 || unattributed)
        throw new Error(
          `The t3 tests failed: ${blocking.join(", ") || "a shard failed outside any test file"}`,
        );
      log(`the t3 tests passed (${secondsSince(started)})`);
    })();
    const bots = (async () => {
      const results = await botRun;
      const excused = new Set((await baseline).filter((file) => !isRegressionTest(file)));
      const { files: failed, unattributed } = failures(results, cwd);
      const blocking = [...failed].filter((file) => !excused.has(file));
      describeResults(results, mergeShardReports(results, boxRepo, cwd), cwd, log);
      if (blocking.length > 0 || unattributed)
        throw new Error(
          `Bot and Nuko tests failed: ${blocking.join(", ") || "a shard failed outside any test file"}`,
        );
      log(`Bot and Nuko tests passed (${secondsSince(started)})`);
    })();

    const outcomes = await Promise.allSettled([
      checks,
      baseline,
      buildRun,
      regressionRun,
      t3,
      bots,
      testRun,
      liveProbe,
    ]);
    await refresh;
    checksDone = true;
    const tested = await testRun.catch(() => [] as ShardResult[]);
    if (tested.length > 0) {
      saveDurations(env, cwd, tested);
      describeResults(tested, mergeShardReports(tested, boxRepo, cwd), cwd, log);
    }
    const failed = outcomes.flatMap((outcome) =>
      outcome.status === "rejected"
        ? [outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)]
        : [],
    );
    log(
      `instabox verification ${failed.length === 0 ? "passed" : "failed"} in ${secondsSince(started)}`,
    );
    if (failed.length > 0) throw new Error([...new Set(failed)].join("\n\n"));
    return true;
  } finally {
    await boxes.removeAll();
    keepLogs(scratch, runId, env);
    NodeFS.rmSync(scratch, { recursive: true, force: true });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, onSignal);
  }
}
