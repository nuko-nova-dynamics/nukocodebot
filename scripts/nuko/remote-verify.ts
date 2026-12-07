// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off - Standalone maintenance tooling that runs with Node built-ins only.
// Runs the heavy catch-up checks on instabox boxes at once: check:changed, i18n and rebrand on one,
// the upstream baseline on one, build and database upgrades on one, and the tests on 18 more.
// See "Sharded test runs" in scripts/nuko/README.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { maskSecrets } from "./maintenance.ts";

import {
  boxRepo,
  boxScript,
  Boxes,
  credentialCheck,
  describeResults,
  findSnapshot,
  forkBoxes,
  hasUnhandledError,
  instabox,
  instaboxEnv,
  instaboxRetry,
  lastLine,
  mergeShardReports,
  nodeBin,
  passedEnv,
  planShards,
  prepareBox,
  readDurations,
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
) {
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
    for (const suite of failed)
      files.add(
        suite.name.startsWith(`${boxRepo}/`)
          ? NodePath.posix.relative(boxRepo, suite.name)
          : NodePath.relative(root, suite.name),
      );
    // Vitest leaves errors outside any test out of its report; an excused file cannot hide one.
    if (result.code !== 0 && (failed.length === 0 || hasUnhandledError(result.log)))
      unattributed = true;
  }
  return { files, unattributed };
}

/** Where this host's maintenance scripts go on a box; the checks run this host's copy. */
const hostScripts = "/data/tmp/nuko-host/scripts/nuko";
const nodeRuntimes = "/data/home/.local/share/vite-plus/js_runtime/node";

/**
 * Each script's shell. `pins` are commits whose own Node pin must resolve too (an older base or
 * upstream checkout), as runtime.sh finds it under FNM_DIR.
 */
const header = (node: string, umask: number, pins: readonly string[] = []) => `set -uo pipefail
export PATH=${nodeBin(node)}:${vpBin}:$PATH NUKO_NODE=${nodeBin(node)}/node FNM_DIR=/data/tmp/fnm
umask ${umask.toString(8).padStart(3, "0")}
cd ${boxRepo}
need_node() {
  local v
  v=$(git show "$1:package.json" | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.stdout.write(JSON.parse(s).engines.node))') || return 1
  [ -x ${nodeRuntimes}/$v/bin/node ] || vp env install "$v" >/dev/null || return 1
  mkdir -p "$FNM_DIR/node-versions/v$v"
  ln -sfn ${nodeRuntimes}/$v "$FNM_DIR/node-versions/v$v/installation"
}
for pin in ${pins.join(" ")}; do need_node "$pin" || { echo "no Node for $pin"; exit 1; }; done
`;

/** check:changed hands its main test step to this host through files, and the rest runs here. */
const checksScript = (
  node: string,
  umask: number,
  base: string,
  upstreamMain: string,
  timeoutSeconds: number,
) =>
  `${header(node, umask)}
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

const baselineScript = (node: string, umask: number, upstreamMain: string) =>
  `${header(node, umask, [upstreamMain])}
mkdir -p /data/tmp/nuko-baseline
node --input-type=module -e '
import * as fs from "node:fs";
import { verifyBaseline } from "${hostScripts}/test-baseline.ts";
const selected = new Set(JSON.parse(fs.readFileSync("/tmp/nuko-selected.json", "utf8")));
const allowance = verifyBaseline("${boxRepo}", "/data/tmp/nuko-baseline", "${boxRepo}", "${upstreamMain}", selected, (text) => console.log("note: " + text));
fs.writeFileSync("/tmp/nuko-allowance.json", JSON.stringify(allowance));
console.log("allowance: " + JSON.stringify(allowance));
'
`;

const buildScript = (node: string, umask: number, base: string, live: boolean) =>
  `${header(node, umask, [base])}
${live ? "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq zstd >/dev/null && zstd -dqf /data/tmp/nuko-live.sqlite.zst -o /data/tmp/nuko-live.sqlite || exit 1" : ""}
mkdir -p /data/tmp/nuko-build
node --input-type=module -e '
import * as fs from "node:fs";
import * as path from "node:path";
import { build, databasePath, removeWorktree, upgradeProbe, withServer, worktree } from "${hostScripts}/maintenance.ts";
const scratch = "/data/tmp/nuko-build";
build("${boxRepo}");
console.log("built the candidate");
const old = worktree("${boxRepo}", scratch, "${base}");
const home = fs.mkdtempSync(path.join(scratch, "old-home-"));
try {
  build(old);
  await withServer(old, home, async () => {});
  await upgradeProbe("${boxRepo}", scratch, databasePath(home));
  console.log("upgraded a database the base build made");
  if (${live}) {
    await upgradeProbe("${boxRepo}", scratch, "/data/tmp/nuko-live.sqlite");
    console.log("upgraded a copy of this host database");
  }
} finally {
  removeWorktree("${boxRepo}", old);
}
'
`;

/** Credentials a database copy must not carry to a box: webhook, hook and pairing secrets. */
const credentialColumn = /token|secret|credential|password|api_?key|private_?key/i;
/** A JSON value stored under a secret-looking key, such as a webhook's Authorization header. */
const secretJsonValue =
  /("[^"\\]*(?:authorization|token|secret|password|passwd|api[-_]?key|signature|cookie|credential)[^"\\]*"\s*:\s*")((?:[^"\\]|\\.)*)"/gi;
/** Token formats that stand out in free text. */
const knownTokens =
  /\b(?:pm_[A-Za-z0-9_]{12,}|sk-(?:ant-)?[A-Za-z0-9_-]{16,}|ibk_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|whsec_[A-Za-z0-9+/=]{16,})/g;

/** Masks credentials inside a stored text value, keeping JSON valid. */
export function scrubText(text: string) {
  return maskSecrets(
    text
      .replace(secretJsonValue, '$1***"')
      .replace(knownTokens, "***")
      .replace(/\b(Bearer|Basic|token)\s+(?!\*\*\*)[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"),
  );
}

/**
 * Prepares a database copy for a box: credential columns get fresh random values, every other
 * text value has its secrets masked, and the contentless search index, whose tokens are drawn
 * from message text, is emptied. Returns the values changed.
 */
export function redactCredentials(file: string) {
  using db = new NodeSqlite.DatabaseSync(file);
  db.function("nuko_scrub", { deterministic: true }, (value) =>
    typeof value === "string" ? scrubText(value) : value,
  );
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const tables = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as Array<{ name: string; sql: string | null }>;
  const virtual = tables
    .filter((table) => /^CREATE VIRTUAL/i.test(table.sql ?? ""))
    .map((t) => t.name);
  let cleared = 0;
  for (const name of virtual) {
    // FTS5 shadow tables are rebuilt from their virtual table, never edited directly.
    const rows = Number(
      (db.prepare(`SELECT count(*) AS n FROM ${quote(name)}`).get() as { n: number }).n,
    );
    db.exec(`DELETE FROM ${quote(name)}`);
    cleared += rows;
  }
  for (const { name } of tables) {
    if (virtual.includes(name) || virtual.some((parent) => name.startsWith(`${parent}_`))) continue;
    const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all() as Array<{
      name: string;
      type: string;
    }>;
    for (const column of columns.filter((item) => !/INT|REAL|NUM|BLOB/i.test(item.type))) {
      const target = quote(column.name);
      const update = credentialColumn.test(column.name)
        ? `UPDATE ${quote(name)} SET ${target} = 'redacted-' || lower(hex(randomblob(12))) WHERE ${target} IS NOT NULL AND ${target} != ''`
        : `UPDATE ${quote(name)} SET ${target} = nuko_scrub(${target}) WHERE typeof(${target}) = 'text' AND nuko_scrub(${target}) != ${target}`;
      cleared += Number(db.prepare(update).run().changes);
    }
  }
  db.exec("VACUUM");
  return cleared;
}

/** Copies this host's maintenance scripts to a box, so a candidate cannot change its own checks. */
async function sendHostScripts(box: Box) {
  for (const name of [
    "maintenance.ts",
    "test-baseline.ts",
    "upstream-test-failures.json",
    "runtime.sh",
  ]) {
    const text = NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8");
    const sent = await instaboxRetry(
      ["exec", box.id, "--stdin", "--", `mkdir -p ${hostScripts} && cat > ${hostScripts}/${name}`],
      text,
    );
    if (sent.code !== 0)
      throw new Error(`Could not send ${name} to ${box.name}: ${lastLine(sent)}`);
  }
}

/** Keeps each box's log, secrets masked, under ~/.nuko/test-shards/runs for the last 5 runs. */
function keepLogs(scratch: string, runId: string, env: NodeJS.ProcessEnv) {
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
    for (const old of NodeFS.readdirSync(runs).sort().slice(0, -5))
      NodeFS.rmSync(NodePath.join(runs, old), { recursive: true, force: true });
  } catch {
    // Logs are for diagnosis only.
  }
}

export type RemoteVerifyOptions = {
  readonly cwd: string;
  readonly base: string;
  readonly upstreamMain: string;
  /** Files the upstream baseline compares, as catch-up.ts selects them. */
  readonly selected: ReadonlySet<string>;
  readonly botsAndNuko: readonly string[];
  /** This host's database, whose copy the candidate must upgrade. */
  readonly database?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly step: (name: string) => void;
  readonly note: (text: string) => void;
};

/**
 * Verifies the candidate on boxes. Returns false when instabox cannot run it, so the caller runs
 * the checks here; throws when a check fails.
 */
export async function verifyOnBoxes(options: RemoteVerifyOptions): Promise<boolean> {
  const { cwd, base, upstreamMain, selected, botsAndNuko, database, env, step, note } = options;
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
  const boxes = new Boxes(runId, log);
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-remote-"));
  const timeoutSeconds = Number(env.CHECK_CHANGED_TIMEOUT ?? 7200);
  // The checks box may run four hours, as check:changed may on the host.
  const deleteAfter = `${Math.min(24 * 60, Math.max(4 * 60, Math.ceil((2 * timeoutSeconds) / 60)) + 30)}m`;
  const umask = process.umask();
  const onSignal = (signal: NodeJS.Signals) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [NodePath.join(import.meta.dirname, "shard-tests.ts"), "cleanup", runId],
      { detached: true, stdio: "ignore", env: instaboxEnv() },
    );
    child.unref();
    void boxes.removeAll().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
  try {
    // Boxes an earlier run left can take a minute to delete; do not wait for them.
    void sweepDead(log);
    const tests = changedTests(cwd, base);
    const durations = readDurations(env);
    const testPlan = planShards(tests, testShards, durations);
    const botPlan = planShards([...botsAndNuko], botShards, durations);
    log(
      `run ${runId}: ${tests.length} changed-file test files on ${testPlan.length} boxes, ${botsAndNuko.length} Bot and Nuko test files on ${botPlan.length}, and 3 boxes for checks, baseline and build, from ${snapshots.usable?.name ?? "the template (building a snapshot)"}`,
    );

    // This host's database goes to the build box as a compressed copy.
    const liveCopy = (async () => {
      if (!database || !NodeFS.existsSync(database)) return undefined;
      const copy = NodePath.join(scratch, "live.sqlite");
      {
        using db = new NodeSqlite.DatabaseSync(database, { readOnly: true, timeout: 5_000 });
        await NodeSqlite.backup(db, copy);
      }
      log(`cleared ${redactCredentials(copy)} credential values from the database copy`);
      const packed = NodeChildProcess.spawnSync("zstd", ["-q", "-T0", "-3", "--rm", copy]);
      if (packed.status !== 0) throw new Error("zstd could not compress the database copy.");
      return `${copy}.zst`;
    })();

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
      log(
        `running the checks on this host: no seed box (${error instanceof Error ? error.message : String(error)})`,
      );
      liveCopy.catch(() => {});
      return false;
    }
    const seedReady = Promise.resolve(seedBox);
    const needed = testPlan.length + botPlan.length + 3;
    const forkStarted = Date.now();
    const forkedBoxes = await forkBoxes(boxes, seedBox, needed, deleteAfter, log);
    if (forkedBoxes.length === 0) {
      // Quota or capacity ran out after the seed started: the checks run on this host.
      log("running the checks on this host: no box could be forked from the seed");
      liveCopy.catch(() => {});
      return false;
    }
    log(
      `forked ${forkedBoxes.length} of ${needed} boxes in ${secondsSince(forkStarted)}; ${forkedBoxes.length + 1} box starts`,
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
        `${runId}-r${next}`,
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
    let allowance: string[] | undefined;
    let checksDone = false;
    const testRun = Promise.all(
      testPlan.map((files, index) => shardJob(`${runId}-t${index + 1}`, files, index, testEnv)),
    );
    const botRun = Promise.all(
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
        baselineScript(node, umask, upstreamMain),
        scratch,
        timeoutSeconds,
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
      const [{ box }, live] = await Promise.all([prepare(`${runId}-build`), liveCopy]);
      await sendHostScripts(box);
      if (live) {
        const pushed = await instabox(["push", box.id, live, "/data/tmp/nuko-live.sqlite.zst"]);
        if (pushed.code !== 0)
          throw new Error(`Could not send the database copy: ${lastLine(pushed)}`);
      }
      const job = await boxJob(
        box,
        "build",
        buildScript(node, umask, base, live !== undefined),
        scratch,
        timeoutSeconds,
      );
      void boxes.remove(box);
      if (job.code !== 0)
        throw new Error(
          `Build and database upgrade failed:\n${job.log.trimEnd().split("\n").slice(-40).join("\n")}`,
        );
      log(`build and database upgrade passed (${secondsSince(started)})`);
    })();
    const checks = (async () => {
      const { box } = await prepare(`${runId}-checks`);
      const job = boxJob(
        box,
        "checks",
        checksScript(node, umask, base, upstreamMain, timeoutSeconds),
        scratch,
        // As catch-up.ts gives check:changed on this host: four hours in all.
        4 * 3600,
      ).finally(() => {
        checksDone = true;
      });
      // check:changed asks for its test step; the shards answer it once the baseline is known.
      const request = await awaitBoxFile(box, `${handoff}/request`, scratch, () => checksDone);
      if (request !== undefined) {
        let code = 1;
        let lines: string[];
        try {
          const asked = request.split("\n").filter((arg) => TEST.test(arg));
          const results = await testRun;
          const excused = new Set(await baseline);
          const { files: failed, unattributed } = failures(results, cwd);
          const missing = asked.filter((file) => !tests.includes(file));
          const blocking = [...failed].filter((file) => asked.includes(file) && !excused.has(file));
          lines = [
            `${asked.length} test files ran on ${results.length} instabox boxes.`,
            ...[...failed].map(
              (file) => `FAIL ${file}${excused.has(file) ? " (upstream fails the same way)" : ""}`,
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
      }
      const done = await job;
      void boxes.remove(box);
      if (done.code !== 0)
        throw new Error(
          `check:changed, i18n or rebrand failed:\n${done.log.trimEnd().split("\n").slice(-60).join("\n")}`,
        );
      log(`check:changed, i18n:check and the rebrand test passed (${secondsSince(started)})`);
    })();
    const bots = (async () => {
      const results = await botRun;
      const excused = new Set(await baseline);
      const { files: failed, unattributed } = failures(results, cwd);
      const blocking = [...failed].filter((file) => !excused.has(file));
      describeResults(results, mergeShardReports(results, boxRepo, cwd), cwd, log);
      if (blocking.length > 0 || unattributed)
        throw new Error(
          `Bot and Nuko tests failed: ${blocking.join(", ") || "a shard failed outside any test file"}`,
        );
      log(`Bot and Nuko tests passed (${secondsSince(started)})`);
    })();

    const outcomes = await Promise.allSettled([checks, baseline, buildRun, bots, testRun]);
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
