// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Standalone maintenance tooling that runs with Node built-ins only.
// Runs on the Mac that takes the catch-up's heavy checks (scripts/nuko/mac-verify.ts drives it
// over SSH). The checks run in a Linux container under Docker Desktop, laid out as an instabox box,
// so they see the fleet's platform and nothing of this Mac's user. This process never runs
// candidate code: it records each step's exit code itself. See "Checks on a Mac" in
// scripts/nuko/README.md.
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

const home =
  process.env.NUKO_MAC_RUNNER_HOME ?? NodePath.join(NodeOS.homedir(), ".nuko", "catch-up-runner");
const repo = NodePath.join(home, "repo.git");
const runs = NodePath.join(home, "runs");
const lock = NodePath.join(home, "lock");
const upstreamUrl = "https://github.com/pingdotgg/t3code.git";
const dockerApp = "/Applications/Docker.app";
/** The container's layout matches an instabox box, so the box scripts run unchanged. */
const boxRepo = "/data/home/nuko";
const vpBin = "/data/home/.local/share/vite-plus/bin";
/** Root owns the host scripts here, so candidate code, which runs as the box user, cannot edit them. */
const hostScripts = "/opt/nuko-host/scripts/nuko";
const hostScriptFiles = [
  "maintenance.ts",
  "test-baseline.ts",
  "regression-check.ts",
  "upstream-test-failures.json",
  "runtime.sh",
];
/** A Node owned by root, downloaded from nodejs.org with SHA-256 verification before nuko exists. */
export const rootNode = "/opt/nuko-root/node";

const shaPattern = /^[0-9a-f]{40}$/;
export const nodeVersionPattern = /^\d+\.\d+\.\d+$/;
export const vitePlusVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;
const baseImagePattern = /^nuko-catch-up-base:[a-z0-9._-]+$/;
const imagePattern = /^nuko-catch-up:[a-z0-9._-]+$/;
const tzPattern = /^[A-Za-z0-9_/+:-]*$/;

export function nodeArch(platform: unknown) {
  if (platform === "linux/amd64") return "x64";
  if (platform === "linux/arm64") return "arm64";
  throw new Error(`Unexpected platform ${JSON.stringify(platform)}.`);
}

const expectString = (value: unknown, pattern: RegExp, label: string) => {
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error(`Unexpected ${label} ${JSON.stringify(value)}.`);
  return value;
};

/** Validates candidate-derived and runner fields before any git or Docker command runs. */
export function validateConfig(config: Config): Config {
  if (!config || typeof config !== "object") throw new Error("Unexpected config.");
  expectString(config.commit, shaPattern, "commit");
  expectString(config.base, shaPattern, "base commit");
  if (config.rollback !== null) expectString(config.rollback, shaPattern, "rollback commit");
  expectString(config.upstreamMain, shaPattern, "upstream commit");
  expectString(config.imageFrom, shaPattern, "image commit");
  expectString(config.node, nodeVersionPattern, "Node version");
  expectString(config.vitePlus, vitePlusVersionPattern, "Vite+ version");
  nodeArch(config.platform);
  expectString(config.baseImage, baseImagePattern, "base image");
  expectString(config.image, imagePattern, "image");
  if (config.tz !== undefined) expectString(config.tz, tzPattern, "timezone");
  return config;
}

/**
 * Installs official Node into `rootNode` directly from nodejs.org, verified against Node's
 * published SHA-256 checksums, before the unprivileged user exists or runs anything.
 * Reads NODE_VERSION and NODE_ARCH from the environment, never by shell interpolation.
 */
export const rootNodeInstallScript = `set -euo pipefail
[[ "$NODE_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || { echo "Unexpected Node version" >&2; exit 1; }
case "$NODE_ARCH" in
  x64|arm64) ;;
  *) echo "Unexpected Node architecture" >&2; exit 1 ;;
esac
base="https://nodejs.org/dist/v\${NODE_VERSION}"
tarball="node-v\${NODE_VERSION}-linux-\${NODE_ARCH}.tar.xz"
rm -rf /root/nuko-node-tmp ${rootNode}
mkdir -p -m 700 /root/nuko-node-tmp
cd /root/nuko-node-tmp
curl -fsSL --proto '=https' --tlsv1.2 "\${base}/SHASUMS256.txt" -o SHASUMS256.txt
curl -fsSL --proto '=https' --tlsv1.2 "\${base}/\${tarball}" -o "\${tarball}"
awk -v f="\${tarball}" '{ sub(/\\r$/, "") } $2 == f { print $1 "  " $2; n++ } END { exit (n == 1 ? 0 : 1) }' SHASUMS256.txt > expected.sha256
sha256sum -c expected.sha256 >/dev/null
mkdir -p ${rootNode}
tar -xJf "\${tarball}" -C ${rootNode} --strip-components=1 --no-same-owner
chown -R root:root /opt/nuko-root
chmod -R go-w /opt/nuko-root
rm -rf /root/nuko-node-tmp
test "$(/usr/bin/env -i PATH=${rootNode}/bin:/usr/bin:/bin HOME=/root ${rootNode}/bin/node --version)" = "v\${NODE_VERSION}"
`;

/**
 * Unprivileged base-image setup: Vite+, Node for the box user, and the public upstream clone.
 * Reads VP_VERSION and NODE_VERSION from the environment, never by shell interpolation.
 */
export const baseUserSetupScript = `set -euo pipefail
[[ "$VP_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]] || { echo "Unexpected Vite+ version" >&2; exit 1; }
[[ "$NODE_VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || { echo "Unexpected Node version" >&2; exit 1; }
cd /data/home
curl -fsSL https://vite.plus | VP_VERSION="$VP_VERSION" bash >/tmp/vite-plus-install.log 2>&1
${vpBin}/vp env install "$NODE_VERSION" >/dev/null
git config --global user.name nuko
git config --global user.email nuko@localhost
git clone -q --no-tags ${upstreamUrl} ${boxRepo}
`;

/**
 * The root step that installs Chromium's system libraries. Root runs nothing from the box user's
 * folders, which candidate install hooks can write: it uses the root-owned Node by absolute path,
 * Playwright from the npm registry at the installed version, an empty environment with root's own
 * home, npm cache, temporary folder and log, and no NET_ADMIN, so it cannot change the egress rules.
 */
export function rootDepsScript(playwright: string) {
  if (typeof playwright !== "string" || !/^\d+\.\d+\.\d+$/.test(playwright))
    throw new Error(`Unexpected Playwright version ${JSON.stringify(playwright)}.`);
  return `set -eu
mkdir -p -m 700 /root/nuko-tmp
cd /root
/usr/bin/env -i PATH=${rootNode}/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root TMPDIR=/root/nuko-tmp \\
  npm_config_cache=/root/.npm npm_config_userconfig=/root/.npmrc npm_config_update_notifier=false \\
  /usr/bin/setpriv --bounding-set -net_admin --inh-caps -net_admin -- \\
  ${rootNode}/bin/node ${rootNode}/lib/node_modules/npm/bin/npx-cli.js --yes playwright@${playwright} install-deps chromium \\
  >/root/nuko-deps.log 2>&1 || { tail -20 /root/nuko-deps.log; exit 1; }
rm -rf /root/nuko-tmp
`;
}

/** A lock older than this belongs to a run that hung; the next start ends it. */
const staleLockMs = 7 * 3_600_000;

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
  /** Docker Desktop is installed. */
  docker: boolean;
  /** Another catch-up run holds the runner. */
  running: string | null;
};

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
  /** The run could not start the checks (Docker, image, commits): not a verdict. */
  setupError?: string;
  /** Seconds before the first check: Docker, the image, the commits. */
  setupSeconds?: number;
  /** The image was built in this run. */
  builtImage?: boolean;
  steps: Step[];
  /** Files whose failures the upstream baseline excused. */
  allowance?: string[];
  seconds?: number;
};

/** One check: a bash script the container runs as its user. */
export type CheckStep = { name: string; script: string; timeoutSeconds: number };

export type Config = {
  commit: string;
  base: string;
  /** The Nuko main a host runs before this build; null for none. */
  rollback: string | null;
  upstreamMain: string;
  /** The candidate's Node and Vite+ pins. */
  node: string;
  vitePlus: string;
  /** Image tags: the toolchain alone, and the toolchain with the lockfile installed. */
  baseImage: string;
  image: string;
  /** The commit whose dependencies a new image installs: the base when its lockfile matches. */
  imageFrom: string;
  /** The fleet's platform, such as linux/amd64, which Docker Desktop runs under Rosetta. */
  platform: string;
  selected: string[];
  steps: CheckStep[];
  tz?: string;
};

const sh = (
  command: string,
  args: readonly string[],
  options: { input?: string | Buffer; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
) =>
  NodeChildProcess.spawnSync(command, args, {
    cwd: NodeOS.homedir(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    input: options.input,
    timeout: options.timeoutMs,
    env: options.env,
  });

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
        if (alive(pid)) process.kill(pid, "SIGTERM");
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
    docker: NodeFS.existsSync(NodePath.join(dockerApp, "Contents/Resources/bin/docker")),
    running: liveLock(),
  };
}

/** Fetches what it can and prints the commits the clone has, so a bundle carries only the rest. */
function refs(origin: string) {
  NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!NodeFS.existsSync(NodePath.join(repo, "HEAD"))) {
    // An SSH session cannot read the keychain, so the private origin usually fails: the bundle
    // then carries Nuko's history.
    if (sh("git", ["clone", "--bare", "--quiet", origin, repo]).status !== 0) {
      NodeFS.rmSync(repo, { recursive: true, force: true });
      sh("git", ["init", "--bare", "--quiet", repo]);
    }
  }
  const fetch = (url: string, ref: string) =>
    sh("git", ["-C", repo, "fetch", "--quiet", "--no-tags", url, ref], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeoutMs: 10 * 60_000,
    });
  fetch(origin, "+refs/heads/main:refs/remotes/origin/main");
  fetch(upstreamUrl, "+refs/heads/main:refs/remotes/upstream/main");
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
  const raw = NodeFS.readFileSync(0, "utf8");
  validateConfig(JSON.parse(raw) as Config);
  const dir = runDir(run);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(dir, "config.json"), raw);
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

/** Ends the run's worker and removes its containers, which also ends a check in progress. */
function stop(run: string) {
  const env = dockerEnv(runDir(run));
  for (const name of [`nuko-${run}`, `nuko-build-${run}`])
    sh("docker", ["rm", "-f", name], { env, timeoutMs: 60_000 });
  const file = NodePath.join(runDir(run), "status.json");
  let pid: number | undefined;
  if (NodeFS.existsSync(file)) pid = (JSON.parse(NodeFS.readFileSync(file, "utf8")) as Status).pid;
  else if (liveLock() === run)
    pid = Number(NodeFS.readFileSync(NodePath.join(lock, "pid"), "utf8"));
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
}

// The rules of maintenance.ts maskSecrets; this file imports nothing so it runs on its own.
const secretName =
  /^(?:key|keys|apikey|token|tokens|secret|secrets|password|passwords|passwd|pwd|auth|authorization|cookie|cookies|credential|credentials|private|signature|sig)$/;
const safeEnvNames = new Set([
  "HOME",
  "PWD",
  "OLDPWD",
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SHELL",
  "USER",
  "LOGNAME",
  "LANG",
  "TERM",
  "TZ",
  "HOSTNAME",
  "NODE_ENV",
  "NODE_OPTIONS",
  "NODE_PATH",
  "INIT_CWD",
  "SHLVL",
  "_",
  "CI",
]);

function isSecretName(name: string, anyPart: boolean) {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (parts.length === 0) return false;
  if (anyPart) return parts.some((part) => secretName.test(part));
  return secretName.test(parts[0]!) || secretName.test(parts.at(-1)!);
}

function knownEnvSecrets() {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(process.env)) {
    if (!value || value === "***") continue;
    const upper = name.toUpperCase();
    if (safeEnvNames.has(upper) || upper.startsWith("LC_")) continue;
    const named = isSecretName(name, true);
    if (value.length < (named ? 4 : 12)) continue;
    if (!named && /^(?:~|\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(value)) continue;
    values.add(value);
  }
  return [...values].sort((one, other) => other.length - one.length);
}

function maskFieldValue(value: string) {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.endsWith(quote)) return `${quote}***${quote}`;
  return "***";
}

function looksToken(value: string) {
  if (/^[0-9a-fA-F]{32,}$/.test(value)) return true;
  if (!/[A-Za-z]/.test(value) || value.length < 32) return false;
  const upper = /[A-Z]/.test(value);
  const lower = /[a-z]/.test(value);
  const digit = /[0-9]/.test(value);
  return (upper && lower && (digit || /[+/=]/.test(value))) || (value.length >= 40 && digit);
}

function maskSecrets(text: string) {
  let masked = text;
  for (const value of knownEnvSecrets())
    masked = masked.replace(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), "***");
  return masked
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/\b(?:sk|pk|rk)[-_](?:live_|test_|proj-|ant-)?[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, "***")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***")
    .replace(
      /("authorization"\s*:\s*"(?:bearer|basic|token)[ \t]+)(?:[^"\\\r\n]|\\[^\r\n])+/gi,
      "$1***",
    )
    .replace(/(\bauthorization:\s*(?:bearer|basic|token)\s+)\S+/gi, "$1***")
    .replace(
      /((?:"[^"\n]*"|'[^'\n]*'|[A-Za-z_][A-Za-z0-9_.-]*)\s*:\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}\]\r\n]+)/g,
      (match, prefix: string, value: string) => {
        const name = /^\s*["']?([A-Za-z0-9_.-]+)["']?\s*:/.exec(prefix)?.[1];
        if (!name || !isSecretName(name, false) || name.toLowerCase() === "authorization")
          return match;
        return `${prefix}${maskFieldValue(value)}`;
      },
    )
    .replace(
      /(^|[\s(,;])((?:export\s+)?[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;)]+)/g,
      (match, lead: string, name: string, equals: string, value: string) => {
        if (!isSecretName(name.replace(/^export\s+/, ""), true)) return match;
        return `${lead}${name}${equals}${maskFieldValue(value)}`;
      },
    )
    .replace(
      /([?&#][^=&\s]*(?:token|key|secret|pass|auth|sig|code|cookie|credential|session)[^=&\s]*=)[^&\s'"#]+/gi,
      "$1***",
    )
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, (value) => (looksToken(value) ? "***" : value));
}

const tail = (text: string, lines: number) => text.trimEnd().split("\n").slice(-lines).join("\n");

const failedTest = /^\s*FAIL\s.*\.(?:test|spec)\.[cm]?[jt]sx?\b/;
export function failureExcerpt(output: string, lines: number) {
  const plain = maskSecrets(output.replace(/\u001b\[[0-9;]*m/g, ""))
    .trimEnd()
    .split("\n");
  const failures = new Set<string>();
  for (const [index, line] of plain.entries()) {
    if (!failedTest.test(line)) continue;
    let next = index + 1;
    while (next < plain.length && (plain[next]!.trim() === "" || failedTest.test(plain[next]!)))
      next += 1;
    const error = / > |\[ /.test(line) ? (plain[next]?.trim().slice(0, 300) ?? "") : "";
    failures.add(`${line.trim()}${error ? `\n  ${error}` : ""}`);
  }
  const listed = [...failures];
  if (listed.length === 0) return plain.slice(-lines).join("\n");
  return [`${listed.length} failed tests:`, ...listed, "Last lines:", ...plain.slice(-lines)].join(
    "\n",
  );
}

/**
 * Docker for this run: the CLI alone on PATH, a config with only Docker Desktop's CLI plugins, and
 * its socket. With its keychain helpers on PATH the CLI asks the keychain for registry
 * credentials, which an SSH session cannot read; the images it pulls are public.
 */
function dockerEnv(dir: string, name = "docker") {
  const config = NodePath.join(dir, name);
  NodeFS.mkdirSync(NodePath.join(config, "bin"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(config, "config.json"),
    JSON.stringify({
      cliPluginsExtraDirs: [NodePath.join(dockerApp, "Contents/Resources/cli-plugins")],
    }),
  );
  const bin = NodePath.join(config, "bin", "docker");
  if (!NodeFS.existsSync(bin))
    NodeFS.symlinkSync(NodePath.join(dockerApp, "Contents/Resources/bin/docker"), bin);
  return {
    ...process.env,
    PATH: `${NodePath.dirname(bin)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    DOCKER_CONFIG: config,
    DOCKER_HOST: `unix://${NodePath.join(NodeOS.homedir(), ".docker/run/docker.sock")}`,
  };
}

/** Checks the candidate in a fresh container, each step timed. */
async function runChecks(run: string) {
  const dir = runDir(run);
  const config = validateConfig(
    JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "config.json"), "utf8")) as Config,
  );
  const startedAt = Date.now();
  const state: Status = {
    run,
    pid: process.pid,
    started: new Date().toISOString(),
    done: false,
    steps: [],
  };
  writeStatus(dir, state);
  const env = dockerEnv(dir);
  const envThatDockerDesktopStartMayRewrite = dockerEnv(dir, "docker-desktop");
  const container = `nuko-${run}`;
  const builder = `nuko-build-${run}`;
  const setupLog = NodePath.join(dir, "setup.log");
  const note = (line: string) =>
    NodeFS.appendFileSync(setupLog, `[${new Date().toISOString()}] ${line}\n`);
  /** Runs docker; throws with the end of its output when it fails. */
  const docker = (
    args: readonly string[],
    options: { input?: string | Buffer; timeoutMs?: number } = {},
  ) => {
    const result = sh("docker", args, {
      ...(options.input === undefined ? {} : { input: options.input }),
      timeoutMs: options.timeoutMs ?? 30 * 60_000,
      env,
    });
    if (result.status !== 0)
      throw new Error(
        `docker ${args.slice(0, 2).join(" ")} failed (${result.error ? String(result.error) : (result.status ?? result.signal)}): ${tail(`${result.stdout ?? ""}${result.stderr ?? ""}`, 15)}`,
      );
    return result.stdout;
  };
  /** A bash script in a container, as the box user unless `root`. */
  const exec = (
    name: string,
    script: string,
    options: {
      root?: boolean;
      timeoutMs?: number;
      input?: string | Buffer;
      env?: Record<string, string>;
    } = {},
  ) =>
    docker(
      [
        "exec",
        "-i",
        "-u",
        options.root ? "0" : "nuko",
        "-e",
        `TZ=${config.tz ?? "UTC"}`,
        ...Object.entries(options.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        name,
        "bash",
        "-c",
        script,
      ],
      {
        ...(options.input === undefined ? {} : { input: options.input }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
    );
  const removeContainer = (name: string) =>
    sh("docker", ["rm", "-f", name], { env, timeoutMs: 60_000 });
  let startedDocker = false;
  let stopping = false;
  process.on("SIGTERM", () => {
    stopping = true;
    removeContainer(container);
    removeContainer(builder);
    process.exit(143);
  });

  // Setup: the commits, Docker, the image. A failure here is not a verdict.
  try {
    const bundle = NodePath.join(dir, "candidate.bundle");
    if (NodeFS.existsSync(bundle)) {
      const fetched = sh("git", [
        "-C",
        repo,
        "fetch",
        "--quiet",
        bundle,
        `HEAD:refs/nuko/candidates/${run}`,
      ]);
      if (fetched.status !== 0)
        throw new Error(`git fetch of the bundle: ${fetched.stderr.trim()}`);
      NodeFS.rmSync(bundle, { force: true });
    }
    const wanted: Record<string, string> = {
      candidate: config.commit,
      base: config.base,
      upstream: config.upstreamMain,
      ...(config.rollback === null ? {} : { rollback: config.rollback }),
    };
    for (const commit of Object.values(wanted))
      if (sh("git", ["-C", repo, "cat-file", "-e", `${commit}^{commit}`]).status !== 0)
        throw new Error(`The runner's clone lacks ${commit}.`);
    sh("git", ["-C", repo, "update-ref", `refs/nuko/candidates/${run}`, config.commit]);

    const ready = () =>
      sh("docker", ["info", "--format", "{{.ServerVersion}}"], { env }).status === 0;
    if (!ready()) {
      note("starting Docker Desktop");
      const desktop = sh("docker", ["desktop", "start", "--timeout", "240"], {
        env: envThatDockerDesktopStartMayRewrite,
        timeoutMs: 300_000,
      });
      const deadline = Date.now() + 240_000;
      while (!ready()) {
        if (Date.now() > deadline)
          throw new Error(`Docker Desktop did not start: ${tail(desktop.stderr ?? "", 5)}`);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
      startedDocker = true;
    }
    // This run holds the lock, so any other container of ours is left from a worker that died.
    for (const id of docker(["ps", "-aq", "--filter", "label=nuko-catch-up=1"]).split("\n"))
      if (id) removeContainer(id);

    const has = (image: string) => sh("docker", ["image", "inspect", image], { env }).status === 0;
    /**
     * A container without mounts or credentials, running as the box user. Root sets its egress
     * rules first: it reaches the internet and Docker's DNS, but not this Mac, its LAN or the
     * tailnet. The box user has no capabilities, so candidate code cannot change them.
     */
    const fresh = (name: string, image: string) => {
      removeContainer(name);
      docker([
        "run",
        "-d",
        "--platform",
        config.platform,
        "--name",
        name,
        "--label",
        "nuko-catch-up=1",
        "--cap-add",
        "NET_ADMIN",
        "--init",
        "-u",
        "nuko",
        "-w",
        boxRepo,
        "-e",
        "HOME=/data/home",
        "-e",
        "LANG=C.UTF-8",
        image,
        "sleep",
        "infinity",
      ]);
      exec(
        name,
        `set -euo pipefail
dns=$(awk '/^nameserver/{print $2; exit}' /etc/resolv.conf)
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -d "$dns" -p udp --dport 53 -j ACCEPT
iptables -A OUTPUT -d "$dns" -p tcp --dport 53 -j ACCEPT
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
ip6tables -A OUTPUT -o lo -j ACCEPT
for net in fc00::/7 fe80::/10; do ip6tables -A OUTPUT -d "$net" -j REJECT; done`,
        { root: true },
      );
    };
    /** Brings the run's commits into a container's clone, then checks out `commit`. */
    const bringCommits = (name: string, commit: string) => {
      const known = [
        ...new Set(
          exec(name, `git -C ${boxRepo} for-each-ref --format='%(objectname)'`)
            .split("\n")
            .filter((sha) => /^[0-9a-f]{40}$/.test(sha)),
        ),
      ].filter((sha) => sh("git", ["-C", repo, "cat-file", "-e", `${sha}^{commit}`]).status === 0);
      for (const [ref, commit] of Object.entries(wanted))
        sh("git", ["-C", repo, "update-ref", `refs/nuko/send/${ref}`, commit]);
      const file = NodePath.join(dir, "container.bundle");
      const made = sh("git", [
        "-C",
        repo,
        "bundle",
        "create",
        file,
        ...Object.keys(wanted).map((ref) => `refs/nuko/send/${ref}`),
        ...(known.length > 0 ? ["--not", ...known] : []),
      ]);
      if (made.status === 0) {
        exec(name, "cat > /tmp/nuko.bundle", { input: NodeFS.readFileSync(file) });
        exec(
          name,
          `git -C ${boxRepo} fetch -q /tmp/nuko.bundle 'refs/nuko/send/*:refs/nuko/have/*' && rm /tmp/nuko.bundle`,
        );
        NodeFS.rmSync(file, { force: true });
      } else if (!made.stderr.includes("empty bundle"))
        throw new Error(`git bundle: ${made.stderr.trim()}`);
      const tree = sh("git", ["-C", repo, "rev-parse", `${commit}^{tree}`]).stdout.trim();
      if (!shaPattern.test(tree)) throw new Error(`Unexpected tree ${JSON.stringify(tree)}.`);
      exec(
        name,
        `set -e; cd ${boxRepo}; git -c advice.detachedHead=false checkout -q --force --detach "$NUKO_COMMIT"; git clean -qffdx -e node_modules; test "$(git rev-parse HEAD^{tree})" = "$NUKO_TREE"`,
        { env: { NUKO_COMMIT: commit, NUKO_TREE: tree } },
      );
    };

    if (!has(config.image)) {
      state.builtImage = true;
      if (!has(config.baseImage)) {
        // System packages, Vite+, Node and the public upstream clone, as the box base setup.
        note(`building ${config.baseImage}`);
        docker(["pull", "-q", "--platform", config.platform, "ubuntu:24.04"]);
        removeContainer(builder);
        docker([
          "run",
          "-d",
          "--platform",
          config.platform,
          "--name",
          builder,
          "--label",
          "nuko-catch-up=1",
          "ubuntu:24.04",
          "sleep",
          "infinity",
        ]);
        try {
          exec(
            builder,
            `set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends git curl ca-certificates libsecret-1-dev pkg-config build-essential python3 xz-utils unzip zstd tzdata procps iptables rsync >/dev/null`,
            { root: true },
          );
          // Root installs its own verified Node from nodejs.org before nuko exists or runs anything.
          exec(builder, rootNodeInstallScript, {
            root: true,
            env: { NODE_VERSION: config.node, NODE_ARCH: nodeArch(config.platform) },
          });
          exec(
            builder,
            `set -euo pipefail
useradd -m -d /data/home -s /bin/bash nuko
mkdir -p /data/tmp && chown nuko:nuko /data/tmp`,
            { root: true },
          );
          exec(builder, baseUserSetupScript, {
            env: { VP_VERSION: config.vitePlus, NODE_VERSION: config.node },
          });
          docker([
            "commit",
            "-c",
            "USER nuko",
            "-c",
            "ENV HOME=/data/home",
            builder,
            config.baseImage,
          ]);
        } finally {
          removeContainer(builder);
        }
      }
      // Dependencies and Chromium, as the instabox snapshot holds them, installed from the base
      // when it has the same lockfile, so a candidate's install hooks do not enter the image.
      note(`building ${config.image} from ${config.imageFrom}`);
      fresh(builder, config.baseImage);
      try {
        bringCommits(builder, config.imageFrom);
        exec(
          builder,
          `set -euo pipefail
export PATH="/data/home/.local/share/vite-plus/js_runtime/node/$NODE_VERSION/bin":${vpBin}:$PATH
cd ${boxRepo}
CI=1 vp i --frozen-lockfile >/tmp/nuko-install.log 2>&1 || { tail -40 /tmp/nuko-install.log; exit 1; }
node apps/web/node_modules/playwright/cli.js install --only-shell chromium >/tmp/nuko-chromium.log 2>&1
node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium >>/tmp/nuko-chromium.log 2>&1`,
          { env: { NODE_VERSION: config.node } },
        );
        // Chromium's system libraries need root, once per image. The box user reads the installed
        // Playwright version; root then runs only root-owned and registry code (rootDepsScript).
        const playwright = exec(
          builder,
          `"/data/home/.local/share/vite-plus/js_runtime/node/$NODE_VERSION/bin/node" -p 'require("${boxRepo}/apps/web/node_modules/playwright/package.json").version'`,
          { env: { NODE_VERSION: config.node } },
        ).trim();
        exec(builder, rootDepsScript(playwright), { root: true });
        docker(["commit", builder, config.image]);
      } finally {
        removeContainer(builder);
      }
      // Keep these images and the newest other one of each kind.
      for (const [kind, current] of [
        ["nuko-catch-up", config.image],
        ["nuko-catch-up-base", config.baseImage],
      ] as const) {
        const others = docker(["images", "--format", "{{.Repository}}:{{.Tag}}", kind])
          .split("\n")
          .filter((image) => image !== "" && image !== current);
        for (const old of others.slice(1)) sh("docker", ["rmi", old], { env });
      }
    }

    fresh(container, config.image);
    bringCommits(container, config.commit);
    const scripts = NodeChildProcess.spawnSync(
      "tar",
      ["-C", NodePath.dirname(import.meta.filename), "-cf", "-", ...hostScriptFiles],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    if (scripts.status !== 0) throw new Error(`tar of the host scripts: ${scripts.stderr}`);
    exec(
      container,
      `set -e; mkdir -p ${hostScripts}; tar -C ${hostScripts} --no-same-owner -xf -; chown -R root:root /opt/nuko-host; chmod -R a+rX,go-w /opt/nuko-host`,
      { root: true, input: scripts.stdout },
    );
    exec(container, "cat > /tmp/nuko-selected.json", { input: JSON.stringify(config.selected) });
  } catch (error) {
    state.setupError = maskSecrets(error instanceof Error ? error.message : String(error));
    state.setupSeconds = Math.round((Date.now() - startedAt) / 1000);
    state.done = true;
    writeStatus(dir, state);
    removeContainer(container);
    removeContainer(builder);
    if (startedDocker)
      sh("docker", ["desktop", "stop"], {
        env: envThatDockerDesktopStartMayRewrite,
        timeoutMs: 120_000,
      });
    return;
  }
  state.setupSeconds = Math.round((Date.now() - startedAt) / 1000);
  writeStatus(dir, state);

  // The checks. Each verdict is the step's exit code, read here; the first failure ends the run.
  let failed: string | undefined;
  for (const check of config.steps) {
    const record: Step = { name: check.name, status: "running", seconds: 0 };
    state.steps.push(record);
    if (failed !== undefined || stopping) {
      record.status = "skipped";
      record.detail = `${failed ?? "the run"} failed`;
      continue;
    }
    writeStatus(dir, state);
    const began = Date.now();
    const log = NodePath.join(dir, `${check.name.replace(/\W+/g, "-")}.log`);
    const out = NodeFS.openSync(log, "w");
    const result = NodeChildProcess.spawnSync(
      "docker",
      [
        "exec",
        "-u",
        "nuko",
        "-e",
        `TZ=${config.tz ?? "UTC"}`,
        "-e",
        `NODE_VERSION=${config.node}`,
        container,
        "bash",
        "-c",
        check.script,
      ],
      { env, stdio: ["ignore", out, out], timeout: check.timeoutSeconds * 1000 },
    );
    NodeFS.closeSync(out);
    record.seconds = Math.round((Date.now() - began) / 1000);
    if (result.status === 0) record.status = "passed";
    else {
      record.status = "failed";
      failed = check.name;
      record.detail = maskSecrets(
        [
          `exit ${result.error ? String(result.error) : (result.status ?? result.signal)}`,
          failureExcerpt(NodeFS.readFileSync(log, "utf8"), 60),
        ].join("\n"),
      );
    }
    if (check.name === "upstream baseline" && record.status === "passed") {
      const read = sh("docker", ["exec", container, "cat", "/tmp/nuko-allowance.json"], { env });
      if (read.status === 0) state.allowance = JSON.parse(read.stdout) as string[];
    }
    console.log(`[mac-worker] ${check.name}: ${record.status} in ${record.seconds} s`);
    writeStatus(dir, state);
  }
  state.seconds = Math.round((Date.now() - startedAt) / 1000);
  state.done = true;
  writeStatus(dir, state);
  removeContainer(container);
  if (startedDocker)
    sh("docker", ["desktop", "stop"], {
      env: envThatDockerDesktopStartMayRewrite,
      timeoutMs: 120_000,
    });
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
    // Imported for its types.
    break;
  default:
    throw new Error("Use probe, refs, receive, start, status or stop.");
}
