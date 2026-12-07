// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off - Standalone maintenance tooling that runs with Node built-ins only.
// Runs on the Mac that takes the catch-up's heavy checks (scripts/nuko/mac-verify.ts drives it
// over SSH). The driver copies this file with its own maintenance scripts, so a candidate cannot
// change its own checks. See "Checks on a Mac" in scripts/nuko/README.md.
//
//   node mac-worker.ts probe           how busy the Mac is, as JSON
//   node mac-worker.ts refs <url>      commits the runner's clone has (fetches first)
//   node mac-worker.ts receive <run>   stores a git bundle from stdin
//   node mac-worker.ts start <run>     starts the checks in the background (config on stdin)
//   node mac-worker.ts status <run>    the run's progress, as JSON
//   node mac-worker.ts stop <run>      ends the run
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  commandLog,
  maskSecrets,
  removeWorktree,
  toolchain,
  verifyUpgrade,
  worktree,
} from "./maintenance.ts";
import { verifyBaseline } from "./test-baseline.ts";

const home =
  process.env.NUKO_MAC_RUNNER_HOME ?? NodePath.join(NodeOS.homedir(), ".nuko", "catch-up-runner");
const repo = NodePath.join(home, "repo.git");
const runs = NodePath.join(home, "runs");
const lock = NodePath.join(home, "lock");
const upstreamUrl = "https://github.com/pingdotgg/t3code.git";
// An SSH session's PATH lacks ~/.local/bin, where mise lives; runtime.sh adds it the same way.
process.env.PATH = `${process.env.PATH ?? ""}:${NodePath.join(NodeOS.homedir(), ".local/bin")}`;

export type Probe = {
  cores: number;
  /** 1, 5 and 15 minute load averages. */
  load: [number, number, number];
  /** Seconds since the last keyboard, mouse or trackpad input. */
  idleSeconds: number | null;
  /** kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical. */
  memoryPressure: number | null;
  onAC: boolean | null;
  freeGB: number;
  node: string;
  /** Another catch-up run holds the runner. */
  running: string | null;
};

/** The steps a run reports, in order; the driver accepts a pass only when all of them passed. */
export const macSteps = [
  "install",
  "i18n:check",
  "rebrand test",
  "upstream baseline",
  "check:changed",
  "Bot and Nuko tests",
  "build and database upgrade",
] as const;

/** A lock older than this belongs to a run that hung; the next start ends it. */
const staleLockMs = 7 * 3_600_000;

export type Step = {
  name: string;
  status: "running" | "passed" | "failed" | "skipped";
  seconds: number;
  /** The end of the step's output when it failed. */
  detail?: string;
};

export type Status = {
  run: string;
  pid: number;
  started: string;
  done: boolean;
  /** The run could not start the checks (clone, bundle, worktree): not a verdict. */
  setupError?: string;
  steps: Step[];
  /** Files whose failures the upstream baseline excused. */
  allowance?: string[];
  seconds?: number;
};

export type Config = {
  commit: string;
  base: string;
  /** The Nuko main a host runs before this build, which must reopen its database; null for none. */
  rollback: string | null;
  upstreamMain: string;
  selected: string[];
  botsAndNuko: string[];
  umask: number;
  timeoutSeconds: number;
  tz?: string;
};

const sh = (command: string, args: readonly string[], cwd = NodeOS.homedir()) =>
  NodeChildProcess.spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The run holding the lock, or null when no live, recent run holds it. */
function liveLock() {
  try {
    const pid = Number(NodeFS.readFileSync(NodePath.join(lock, "pid"), "utf8"));
    const since = Number(NodeFS.readFileSync(NodePath.join(lock, "since"), "utf8"));
    if (!alive(pid) || Date.now() - since > staleLockMs) return null;
    return NodeFS.readFileSync(NodePath.join(lock, "run"), "utf8").trim();
  } catch {
    // A lock directory without its files is being written by a start that is still running.
    const made = NodeFS.statSync(lock, { throwIfNoEntry: false });
    return made && Date.now() - made.mtimeMs < 60_000 ? "(starting)" : null;
  }
}

/** Takes the lock with an atomic mkdir; ends a run that left a stale lock. */
function takeLock(run: string) {
  for (const attempt of [1, 2]) {
    try {
      NodeFS.mkdirSync(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 2) throw error;
      const holder = liveLock();
      if (holder) throw new Error(`Run ${holder} holds the Mac runner.`, { cause: error });
      try {
        const pid = Number(NodeFS.readFileSync(NodePath.join(lock, "pid"), "utf8"));
        if (alive(pid)) process.kill(-pid, "SIGTERM");
      } catch {}
      NodeFS.rmSync(lock, { recursive: true, force: true });
      continue;
    }
    const write = (name: string, text: string) => {
      const temp = NodePath.join(lock, `${name}.tmp`);
      NodeFS.writeFileSync(temp, text);
      NodeFS.renameSync(temp, NodePath.join(lock, name));
    };
    write("run", run);
    write("since", String(Date.now()));
    // This start holds the lock until the worker it spawns does.
    write("pid", String(process.pid));
    return write;
  }
  throw new Error("Could not take the Mac runner's lock.");
}

function probe(): Probe {
  const idle = /"HIDIdleTime" = (\d+)/.exec(sh("ioreg", ["-c", "IOHIDSystem", "-d", "4"]).stdout);
  const pressure = sh("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).stdout.trim();
  const battery = sh("pmset", ["-g", "batt"]).stdout;
  const stats = NodeFS.statfsSync(NodeOS.homedir());
  return {
    cores: NodeOS.cpus().length,
    load: NodeOS.loadavg() as [number, number, number],
    idleSeconds: idle ? Math.floor(Number(idle[1]) / 1e9) : null,
    memoryPressure: /^\d+$/.test(pressure) ? Number(pressure) : null,
    onAC: battery.includes("AC Power") ? true : battery.includes("Battery Power") ? false : null,
    freeGB: Math.floor((stats.bavail * stats.bsize) / 2 ** 30),
    node: process.versions.node,
    running: liveLock(),
  };
}

/** Fetches what it can and prints the commits the clone has, so a bundle carries only the rest. */
function refs(origin: string) {
  NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!NodeFS.existsSync(NodePath.join(repo, "HEAD"))) {
    const cloned = sh("git", ["clone", "--bare", "--quiet", origin, repo]);
    if (cloned.status !== 0) {
      // Without the remote the driver's bundle carries the whole history.
      NodeFS.rmSync(repo, { recursive: true, force: true });
      sh("git", ["init", "--bare", "--quiet", repo]);
    }
  }
  sh("git", [
    "-C",
    repo,
    "fetch",
    "--quiet",
    "--no-tags",
    origin,
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
  sh("git", [
    "-C",
    repo,
    "fetch",
    "--quiet",
    "--no-tags",
    upstreamUrl,
    "+refs/heads/main:refs/remotes/upstream/main",
  ]);
  // Candidates from earlier runs, so an unpushed merge travels once.
  const listed = sh("git", ["-C", repo, "for-each-ref", "--format=%(objectname)"]).stdout;
  process.stdout.write(`${[...new Set(listed.split("\n").filter(Boolean))].join("\n")}\n`);
}

const runDir = (run: string) => {
  if (!/^[A-Za-z0-9-]+$/.test(run)) throw new Error(`Bad run name ${run}.`);
  return NodePath.join(runs, run);
};

function receive(run: string) {
  const dir = runDir(run);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(dir, "candidate.bundle"), NodeFS.readFileSync(0));
}

function writeStatus(dir: string, status: Status) {
  const temp = NodePath.join(dir, "status.json.tmp");
  NodeFS.writeFileSync(temp, JSON.stringify(status, null, 2));
  NodeFS.renameSync(temp, NodePath.join(dir, "status.json"));
}

function start(run: string) {
  const dir = runDir(run);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(dir, "config.json"), NodeFS.readFileSync(0));
  const write = takeLock(run);
  const out = NodeFS.openSync(NodePath.join(dir, "worker.log"), "a");
  const child = NodeChildProcess.spawn(process.execPath, [import.meta.filename, "run", run], {
    cwd: home,
    detached: true,
    stdio: ["ignore", out, out],
  });
  write("pid", String(child.pid));
  child.unref();
  console.log(child.pid);
}

function status(run: string) {
  const file = NodePath.join(runDir(run), "status.json");
  if (!NodeFS.existsSync(file)) {
    // Started but not yet written, or never started.
    console.log(JSON.stringify({ run, missing: true, running: liveLock() === run }));
    return;
  }
  const current = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Status;
  console.log(JSON.stringify({ ...current, alive: alive(current.pid) }));
}

/** Ends the run's worker and everything it started, if it still runs. */
function stop(run: string) {
  const file = NodePath.join(runDir(run), "status.json");
  let pid: number | undefined;
  if (NodeFS.existsSync(file)) pid = (JSON.parse(NodeFS.readFileSync(file, "utf8")) as Status).pid;
  else if (liveLock() === run)
    pid = Number(NodeFS.readFileSync(NodePath.join(lock, "pid"), "utf8"));
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {}
}

const tail = (text: string, lines: number) => text.trimEnd().split("\n").slice(-lines).join("\n");

/** The checks catch-up.ts runs on its host, in the same order, each step timed. */
async function runChecks(run: string) {
  const dir = runDir(run);
  const config = JSON.parse(
    NodeFS.readFileSync(NodePath.join(dir, "config.json"), "utf8"),
  ) as Config;
  process.umask(config.umask);
  if (config.tz) process.env.TZ = config.tz;
  const startedAt = Date.now();
  const state: Status = {
    run,
    pid: process.pid,
    started: new Date().toISOString(),
    done: false,
    steps: [],
  };
  writeStatus(dir, state);
  const scratch = NodeFS.mkdtempSync(NodePath.join(dir, "scratch-"));
  let cwd: string | undefined;
  try {
    const fetched = sh("git", [
      "-C",
      repo,
      "fetch",
      "--quiet",
      NodePath.join(dir, "candidate.bundle"),
      `HEAD:refs/nuko/candidates/${run}`,
    ]);
    // An empty bundle means the clone had the candidate already.
    if (fetched.status !== 0 && NodeFS.existsSync(NodePath.join(dir, "candidate.bundle")))
      throw new Error(`git fetch of the bundle: ${fetched.stderr.trim()}`);
    if (sh("git", ["-C", repo, "cat-file", "-e", `${config.commit}^{commit}`]).status !== 0)
      throw new Error(`The runner's clone lacks ${config.commit}.`);
    sh("git", ["-C", repo, "update-ref", `refs/nuko/candidates/${run}`, config.commit]);
    // The base and upstream checkouts can pin another Node than the candidate.
    for (const commit of new Set([
      config.commit,
      config.base,
      config.upstreamMain,
      ...(config.rollback === null ? [] : [config.rollback]),
    ])) {
      const pin = (
        JSON.parse(sh("git", ["-C", repo, "show", `${commit}:package.json`]).stdout) as {
          engines: { node: string };
        }
      ).engines.node;
      if (sh("mise", ["which", "--tool", `node@${pin}`, "node"]).status !== 0) {
        const added = sh("mise", ["install", `node@${pin}`]);
        if (added.status !== 0) throw new Error(`mise install node@${pin}: ${added.stderr.trim()}`);
      }
    }
    cwd = worktree(repo, scratch, config.commit);
  } catch (error) {
    state.setupError = error instanceof Error ? error.message : String(error);
    state.done = true;
    writeStatus(dir, state);
    return;
  }

  const { env } = toolchain(cwd);
  /** Runs one step; a failed step records the end of its output. */
  const step = async (
    name: string,
    work: (log: string) => Promise<void> | void,
    skipBecause?: string,
  ) => {
    const began = Date.now();
    const record: Step = { name, status: "running", seconds: 0 };
    state.steps.push(record);
    if (skipBecause) {
      record.status = "skipped";
      record.detail = skipBecause;
    } else {
      writeStatus(dir, state);
      const log = NodePath.join(dir, `${name.replace(/\W+/g, "-")}.log`);
      try {
        await work(log);
        record.status = "passed";
      } catch (error) {
        record.status = "failed";
        const message = error instanceof Error ? error.message : String(error);
        const fromLog = NodeFS.existsSync(log) ? tail(NodeFS.readFileSync(log, "utf8"), 60) : "";
        record.detail = maskSecrets(
          [message, commandLog(error) ?? fromLog].filter(Boolean).join("\n"),
        );
      }
    }
    record.seconds = Math.round((Date.now() - began) / 1000);
    console.log(`[mac-worker] ${name}: ${record.status} in ${record.seconds} s`);
    writeStatus(dir, state);
    return record.status === "passed";
  };
  /** A command whose output goes to the step's log file. */
  const command =
    (args: string[], extra: NodeJS.ProcessEnv = {}, timeoutMs = 2 * 3_600_000) =>
    (log: string) => {
      const out = NodeFS.openSync(log, "a");
      try {
        const result = NodeChildProcess.spawnSync("vp", args, {
          cwd,
          env: { ...env, ...extra, GIT_TERMINAL_PROMPT: "0" },
          stdio: ["ignore", out, out],
          timeout: timeoutMs,
        });
        if (result.status !== 0)
          throw new Error(
            `vp ${args.join(" ")} failed (${result.error ? String(result.error) : (result.status ?? result.signal)})`,
          );
      } finally {
        NodeFS.closeSync(out);
      }
    };

  // A failure anywhere sends the run to instabox, so the rest is skipped.
  let failed: string | undefined;
  const next = async (name: string, work: (log: string) => Promise<void> | void) => {
    const passed = await step(name, work, failed && `${failed} failed`);
    if (!passed && failed === undefined) failed = name;
  };
  await next("install", (log) => {
    command(["i", "--frozen-lockfile"])(log);
    // Browser tests need the Chromium their Playwright pins, as instabox boxes install it.
    for (const cli of [
      "apps/web/node_modules/playwright/cli.js",
      "apps/server/node_modules/playwright-core/cli.js",
    ]) {
      const out = NodeFS.openSync(log, "a");
      try {
        const result = NodeChildProcess.spawnSync(
          process.execPath,
          [cli, "install", "--only-shell", "chromium"],
          { cwd, env, stdio: ["ignore", out, out], timeout: 20 * 60_000 },
        );
        if (result.status !== 0) throw new Error(`playwright install chromium (${cli}) failed`);
      } finally {
        NodeFS.closeSync(out);
      }
    }
  });
  await next("i18n:check", command(["run", "i18n:check"]));
  await next("rebrand test", command(["test", "run", "scripts/lib/nuko/rebrand.test.ts"]));
  let allowance: string[] | undefined;
  await next("upstream baseline", (log) => {
    const notes: string[] = [];
    try {
      allowance = verifyBaseline(
        repo,
        scratch,
        cwd!,
        config.upstreamMain,
        new Set(config.selected),
        (text) => notes.push(text),
      );
    } finally {
      NodeFS.writeFileSync(
        log,
        `${notes.join("\n")}\nallowance: ${JSON.stringify(allowance ?? null)}\n`,
      );
    }
    state.allowance = allowance;
  });
  await next(
    "check:changed",
    command(
      ["run", "check:changed", config.base],
      {
        CHECK_CHANGED_TIMEOUT: String(config.timeoutSeconds),
        CI: `nuko-nightly-${config.upstreamMain}`,
        NUKO_VERIFIED_UPSTREAM_FAILURES: (allowance ?? []).join("\n"),
      },
      4 * 3_600_000,
    ),
  );
  const bots = config.botsAndNuko.filter((file) => !(allowance ?? []).includes(file));
  await next("Bot and Nuko tests", bots.length > 0 ? command(["test", "run", ...bots]) : () => {});
  // As the instabox build box does: the candidate upgrades a database the base build made, and
  // the build before this one reopens it.
  await next("build and database upgrade", () =>
    verifyUpgrade({ repo, cwd: cwd!, scratch, base: config.base, rollback: config.rollback }),
  );
  state.seconds = Math.round((Date.now() - startedAt) / 1000);
  state.done = true;
  writeStatus(dir, state);
  try {
    removeWorktree(repo, cwd);
  } catch {}
  for (const entry of NodeFS.readdirSync(scratch)) {
    // Baseline and base checkouts are worktrees of the clone; prune drops their records.
    NodeFS.rmSync(NodePath.join(scratch, entry), { recursive: true, force: true });
  }
  NodeFS.rmSync(scratch, { recursive: true, force: true });
  sh("git", ["-C", repo, "worktree", "prune"]);
  NodeFS.rmSync(NodePath.join(dir, "candidate.bundle"), { force: true });
}

/** Keeps the last 5 runs' logs and the candidate refs they pinned. */
function prune() {
  if (!NodeFS.existsSync(runs)) return;
  const old = NodeFS.readdirSync(runs).sort().slice(0, -5);
  for (const run of old) {
    NodeFS.rmSync(NodePath.join(runs, run), { recursive: true, force: true });
    sh("git", ["-C", repo, "update-ref", "-d", `refs/nuko/candidates/${run}`]);
  }
}

const [command, argument] = import.meta.main ? process.argv.slice(2) : [];
switch (command) {
  case "probe":
    console.log(JSON.stringify(probe()));
    break;
  case "refs":
    refs(argument!);
    break;
  case "receive":
    receive(argument!);
    break;
  case "start":
    start(argument!);
    break;
  case "status":
    status(argument!);
    break;
  case "stop":
    stop(argument!);
    break;
  case "run":
    try {
      await runChecks(argument!);
    } finally {
      const holder = NodePath.join(lock, "run");
      if (NodeFS.existsSync(holder) && NodeFS.readFileSync(holder, "utf8").trim() === argument)
        NodeFS.rmSync(lock, { recursive: true, force: true });
      prune();
    }
    break;
  case undefined:
    // Imported for its types and step names.
    break;
  default:
    throw new Error("Use probe, refs, receive, start, status or stop.");
}
