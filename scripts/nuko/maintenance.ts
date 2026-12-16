// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error, effecttsgo/global-date, effecttsgo/global-console, effecttsgo/global-fetch, effecttsgo/global-timers -- Standalone maintenance entry points run before dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import type { ResolutionReview } from "./resolution-review.ts";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Maintenance runs before Effect dependencies are installed.
const platform = process.platform;
const windows = platform === "win32";
const source = NodeFS.realpathSync(NodePath.join(import.meta.dirname, "../.."));
const installRoot = NodePath.join(NodeOS.homedir(), ".nuko");
export const serverEntry = "apps/server/dist/bin.mjs";
export const nukoPort = 4773;

export function json<T>(file: string): T {
  return JSON.parse(NodeFS.readFileSync(file, "utf8")) as T;
}

export function atomicJson(file: string, data: unknown, retryRename = false) {
  const temp = NodePath.join(NodePath.dirname(file), NodeCrypto.randomUUID());
  NodeFS.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    const deadline = Date.now() + 3_000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try {
        NodeFS.renameSync(temp, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          !retryRename ||
          !["EPERM", "EACCES", "EBUSY"].includes(code ?? "") ||
          Date.now() >= deadline
        )
          throw error;
        Atomics.wait(wait, 0, 0, 100);
      }
    }
  } finally {
    NodeFS.rmSync(temp, { force: true });
  }
}

/**
 * Replaces an installed user unit with `build`'s copy when they differ, then calls `reload`.
 * A unit that is not installed stays uninstalled. A failed reload puts the old file back, so the
 * next update tries again. Returns whether the unit changed.
 */
export function refreshUserUnit(folder: string, build: string, unit: string, reload: () => void) {
  const target = NodePath.join(folder, unit);
  if (!NodeFS.existsSync(target)) return false;
  const previous = NodeFS.readFileSync(target, "utf8");
  const next = NodeFS.readFileSync(
    NodePath.join(build, "scripts", "nuko", "systemd", unit),
    "utf8",
  );
  if (previous === next) return false;
  NodeFS.writeFileSync(target, next);
  try {
    reload();
  } catch (error) {
    NodeFS.writeFileSync(target, previous);
    throw error;
  }
  return true;
}

/** What every build has; the refresh fails without them. */
const legacyEntryPoints = ["serve.sh", "runtime.sh", "update.sh", "service.ts", "maintenance.ts"];

/** The maintenance files `build` lists that the installed folder lacks. */
export function missingMaintenanceFiles(root: string, build: string) {
  const listed = NodePath.join(build, "scripts", "nuko", "maintenance-files.json");
  if (!NodeFS.existsSync(listed)) return [];
  return json<string[]>(listed).filter(
    (file) => !NodeFS.existsSync(NodePath.join(root, "maintenance", file)),
  );
}

/** The maintenance files of a build from before maintenance-files.json. */
const legacyMaintenanceFiles = [
  "serve.sh",
  "runtime.sh",
  "nightly.sh",
  "update.sh",
  "service.ts",
  "maintenance.ts",
  "build-manifest.ts",
  "remote-build.ts",
  "remote-build.sh",
  "catch-up.ts",
  "catch-up-prompt.md",
  "merge.ts",
  "resolution-review.ts",
  "acceptance.ts",
  "install-routine.ts",
  "test-baseline.ts",
  "regression-check.ts",
  "shard-tests.ts",
  "remote-verify.ts",
  "mac-verify.ts",
  "mac-worker.ts",
  "upstream-test-failures.json",
  "windows-task.ps1",
  "windows-launch.ps1",
  "windows-serve.ts",
  "windows-shutdown.mjs",
];

export function refreshMaintenance(root: string, build: string, repo: string) {
  const target = NodePath.join(root, "maintenance");
  const source = NodePath.join(build, "scripts", "nuko");
  // The build being installed names its own files: the running updater's list can predate
  // files that the new scripts import.
  const listed = NodePath.join(source, "maintenance-files.json");
  const files = [
    ...(NodeFS.existsSync(listed)
      ? json<string[]>(listed)
      : // An older build has the entry points and whichever later files existed then.
        legacyMaintenanceFiles.filter(
          (file) =>
            legacyEntryPoints.includes(file) || NodeFS.existsSync(NodePath.join(source, file)),
        )),
    "package.json",
    "config.json",
  ];
  if (files.some((file) => !/^[\w.-]+$/.test(file)))
    throw new Error("maintenance-files.json must list file names only.");
  NodeFS.mkdirSync(target, { recursive: true, mode: 0o700 });
  const stage = NodeFS.mkdtempSync(NodePath.join(target, ".refresh-"));
  const backups = NodePath.join(stage, "previous");
  const replaced: Array<{ file: string; hadPrevious: boolean }> = [];
  let keepBackups = false;
  try {
    NodeFS.mkdirSync(backups);
    for (const file of files) {
      if (file === "config.json") {
        atomicJson(NodePath.join(stage, file), { repo });
        continue;
      }
      NodeFS.copyFileSync(
        NodePath.join(file === "package.json" ? build : source, file),
        NodePath.join(stage, file),
      );
      NodeFS.chmodSync(NodePath.join(stage, file), file.endsWith(".sh") ? 0o700 : 0o600);
    }
    for (const file of files) {
      const destination = NodePath.join(target, file);
      const hadPrevious = NodeFS.existsSync(destination);
      if (hadPrevious) NodeFS.copyFileSync(destination, NodePath.join(backups, file));
      NodeFS.renameSync(NodePath.join(stage, file), destination);
      replaced.push({ file, hadPrevious });
    }
  } catch (error) {
    for (const { file, hadPrevious } of replaced.reverse()) {
      const destination = NodePath.join(target, file);
      try {
        if (hadPrevious) NodeFS.renameSync(NodePath.join(backups, file), destination);
        else NodeFS.rmSync(destination);
      } catch {
        keepBackups = true;
      }
    }
    throw new Error(
      keepBackups
        ? `Could not restore all maintenance files. Backups are in ${backups}.`
        : "Could not refresh Nuko's installed maintenance files.",
      { cause: error },
    );
  } finally {
    if (!keepBackups) NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

export function pointLink(file: string, target: string, filePointer = windows) {
  if (filePointer) {
    atomicJson(file, target, true);
    return;
  }
  const temp = NodePath.join(NodePath.dirname(file), NodeCrypto.randomUUID());
  NodeFS.symlinkSync(target, temp);
  NodeFS.renameSync(temp, file);
}

export function run(
  cwd: string,
  command: string,
  args: readonly string[],
  env = process.env,
  timeoutMs = 90 * 60_000,
) {
  return NodeChildProcess.spawnSync(command, args, {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
}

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

// Remote URLs, headers and tokens in a command line or its output can carry credentials.
export function maskSecrets(text: string) {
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

const tail = (text: string | null | undefined, lines = 80) =>
  maskSecrets((text ?? "").trimEnd().split("\n").slice(-lines).join("\n"));

/**
 * The command line and output a failed `checked` call leaves for the run's log, also when
 * another error wraps that failure.
 */
export function commandLog(error: unknown): string | undefined {
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; depth < 4 && cause !== null && typeof cause === "object"; depth += 1) {
    if ("commandLog" in cause) return String(cause.commandLog);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return undefined;
}

export function commandError(
  cwd: string,
  command: string,
  args: readonly string[],
  result: ReturnType<typeof run>,
) {
  const code =
    (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.status ?? result.signal;
  const stderr = tail(result.stderr);
  const stdout = tail(result.stdout);
  const last = (stderr || stdout || "").split("\n").findLast((line) => line.trim() !== "");
  return new Error(`${command} failed (${code})${last ? `: ${last.trim()}` : "."}`, {
    cause: {
      commandLog: [
        `$ ${maskSecrets([command, ...args].join(" "))} (in ${cwd})`,
        ...(stderr ? ["stderr:", stderr] : []),
        ...(stdout ? ["stdout:", stdout] : []),
      ].join("\n"),
    },
  });
}

export function checked(
  cwd: string,
  command: string,
  args: readonly string[],
  env = process.env,
  timeoutMs?: number,
) {
  const result = run(cwd, command, args, env, timeoutMs);
  if (result.status === 0) return result.stdout.trim();
  throw commandError(cwd, command, args, result);
}

export function git(cwd: string, ...args: string[]) {
  return checked(cwd, "git", args);
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// One-off fetch failures happen when another job fetches into the same checkout at once.
export function gitFetch(repo: string, ...args: string[]) {
  try {
    return git(repo, "fetch", ...args);
  } catch {
    pause(NodeCrypto.randomInt(2_000, 5_000));
    return git(repo, "fetch", ...args);
  }
}

export const refspec = (branch: string) => `+refs/heads/${branch}:refs/remotes/origin/${branch}`;

/** Sets each KEY=value of `<root>/service.env`; with `override` false, only keys not yet set. */
export function loadWindowsServiceEnv(root: string, override = true) {
  const file = NodePath.join(root, "service.env");
  if (!NodeFS.existsSync(file)) return;
  for (const line of NodeFS.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const match = /^([a-zA-Z_][a-zA-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new Error(`Use KEY=value lines in ${file}.`);
    if (override || process.env[match[1]!] === undefined) process.env[match[1]!] = match[2];
  }
}

/** Starts each complete line with `prefix()`. `flush` returns a last line that had no newline. */
export function lineStamper(prefix: () => string) {
  let partial = "";
  const stamp = (lines: string[]) =>
    lines.map((line) => `${prefix()} ${line.replace(/\r$/, "")}\n`).join("");
  return {
    write(text: string) {
      const lines = (partial + text).split("\n");
      partial = lines.pop()!;
      return stamp(lines);
    },
    flush() {
      const rest = partial;
      partial = "";
      return rest === "" ? "" : stamp([rest]);
    },
  };
}

export function windowsNode(cwd: string) {
  const { engines } = json<{ engines: { node: string } }>(NodePath.join(cwd, "package.json"));
  if (!/^\d+\.\d+\.\d+$/.test(engines.node))
    throw new Error("The checkout must pin an exact Node version.");
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Resolve the private runtime before dependencies are installed.
  const architecture = process.arch;
  const node = NodePath.join(
    installRoot,
    "tools",
    `node-v${engines.node}-win-${architecture}`,
    "node.exe",
  );
  const version = run(cwd, node, ["--version"]);
  if (version.status !== 0 || version.stdout.trim() !== `v${engines.node}`)
    throw new Error(`Install Node ${engines.node} at ${node}.`);
  return node;
}

export function toolchain(cwd: string) {
  if (windows) {
    const node = windowsNode(cwd);
    const vpHome = NodePath.join(installRoot, "tools", "vite-plus");
    const bin = NodePath.join(vpHome, "bin");
    const vp = NodePath.join(bin, "vp.exe");
    if (!NodeFS.existsSync(vp)) throw new Error(`Install the private Vite+ CLI at ${vp}.`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VP_HOME: vpHome,
      VP_SELF_SETUP_NO_MODIFY_PATH: "1",
      PATH: [NodePath.dirname(node), bin, process.env.PATH].join(NodePath.delimiter),
    };
    return { node, env, vp: (args: string[]) => checked(cwd, vp, args, env) };
  }
  const bin =
    process.env.VITE_PLUS_BIN_DIR ?? NodePath.join(NodeOS.homedir(), ".local/share/vite-plus/bin");
  const vp = NodePath.join(bin, "vp");
  const config = NodePath.join(NodeOS.homedir(), ".nuko/service.env");
  try {
    if (!NodePath.isAbsolute(vp)) throw new Error();
    NodeFS.accessSync(vp, NodeFS.constants.X_OK);
  } catch {
    throw new Error(`Nuko needs Vite+ at ${vp}. Set VITE_PLUS_BIN_DIR in ${config}.`);
  }
  const { engines } = json<{ engines: { node: string } }>(NodePath.join(cwd, "package.json"));
  if (!/^\d+\.\d+\.\d+$/.test(engines.node))
    throw new Error("The checkout must pin an exact Node version.");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${process.env.PATH ?? ""}:${NodePath.join(NodeOS.homedir(), ".local/bin")}`,
  };
  const resolution = run(
    cwd,
    "/bin/bash",
    [
      "-c",
      'source "$1"; nuko_resolve_node "$2"',
      "nuko",
      NodePath.join(import.meta.dirname, "runtime.sh"),
      engines.node,
    ],
    env,
  );
  if (resolution.status !== 0)
    throw new Error(`Nuko needs Node ${engines.node}. Set NUKO_NODE in ${config}.`);
  const node = resolution.stdout.trim();
  env.PATH = `${NodePath.dirname(node)}:${bin}:${env.PATH}`;
  return { node, env, vp: (args: string[]) => checked(cwd, vp, args, env) };
}

export function args() {
  const { values } = NodeUtil.parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      sandbox: { type: "string" },
      request: { type: "string" },
      target: { type: "string" },
      commit: { type: "string" },
      repo: { type: "string" },
      "catch-up": { type: "boolean" },
      "no-install": { type: "boolean" },
      night: { type: "string" },
      // catch-up.ts review: the last round of the Codex review of hand-resolved paths.
      verdict: { type: "string" },
      round: { type: "string" },
      blockers: { type: "string" },
      shoulds: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      task: { type: "string" },
      fingerprint: { type: "string" },
    },
  });
  const config = NodePath.join(import.meta.dirname, "config.json");
  const named = NodeFS.realpathSync(
    values.repo ?? (NodeFS.existsSync(config) ? json<{ repo: string }>(config).repo : source),
  );
  const dryRun = values["dry-run"] ?? false;
  const sandbox = values.sandbox === undefined ? undefined : NodeFS.realpathSync(values.sandbox);
  if (
    !dryRun &&
    !sandbox &&
    NodeFS.existsSync(installRoot) &&
    NodeFS.realpathSync(installRoot) !==
      NodePath.join(NodeFS.realpathSync(NodeOS.homedir()), ".nuko")
  ) {
    throw new Error("The Nuko home must be its own directory.");
  }
  if (sandbox !== undefined) {
    const home = NodeFS.realpathSync(NodeOS.homedir());
    if (
      sandbox === home ||
      sandbox === NodePath.parse(sandbox).root ||
      [".nuko", ".t3"].some((dir) => {
        const protectedPath = NodePath.join(home, dir);
        return sandbox === protectedPath || sandbox.startsWith(protectedPath + NodePath.sep);
      }) ||
      run(sandbox, "git", ["rev-parse", "--is-inside-work-tree"]).status === 0
    ) {
      throw new Error("Use a disposable home outside every Git checkout.");
    }
  }
  const root =
    sandbox ??
    (dryRun
      ? NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-dry-")))
      : installRoot);
  return { repo: sourceCheckout(named, root), dryRun, sandbox, values, root };
}

function sourceCheckout(repo: string, root: string) {
  const builds = [root, NodePath.join(NodeFS.realpathSync(NodeOS.homedir()), ".nuko")].map(
    (home) => NodePath.join(home, "builds") + NodePath.sep,
  );
  const isBuild = (dir: string) => builds.some((folder) => (dir + NodePath.sep).startsWith(folder));
  if (!isBuild(repo)) return repo;
  const main = NodeFS.realpathSync(
    NodePath.dirname(NodePath.resolve(repo, git(repo, "rev-parse", "--git-common-dir"))),
  );
  if (isBuild(main)) throw new Error("Run Nuko maintenance from a checkout outside its builds.");
  return main;
}

export function assertRemote(repo: string, name: "origin" | "upstream", sandbox?: string) {
  const urls = [git(repo, "remote", "get-url", name)];
  if (name === "origin") urls.push(git(repo, "remote", "get-url", "--push", name));
  for (const url of urls) {
    if (sandbox !== undefined) {
      if (
        !NodePath.isAbsolute(url) ||
        !NodeFS.realpathSync(url).startsWith(sandbox + NodePath.sep) ||
        git(url, "rev-parse", "--is-bare-repository") !== "true"
      ) {
        throw new Error(`Sandbox ${name} must be a bare clone inside the disposable home.`);
      }
    } else {
      // origin: the public repository, or the private one it was published from (until the
      // fleet switches over).
      const expected =
        name === "origin"
          ? ["nuko-nova-dynamics/nukocodebot", "nuko-nova-dynamics/nuko"]
          : ["pingdotgg/t3code"];
      if (
        !["https://github.com/", "git@github.com:", "ssh://git@github.com/"].some((prefix) =>
          expected.some(
            (repoName) => url === prefix + repoName || url === prefix + repoName + ".git",
          ),
        )
      )
        throw new Error(`Expected ${name} to be ${expected.join(" or ")}.`);
    }
  }
}

type Status = "ok" | "failed" | "skipped";
export type Result = {
  id: string;
  night: string;
  at: string;
  status: Status;
  step: string | null;
  reason: string | null;
  logPath: string;
  commit: string | null;
  upstream: { main: string | null };
  botPaths?: string[] | undefined;
  threadId?: string | undefined;
  /** The catch-up cycle the run belongs to, from `catchUpCycle`. */
  cycle?: string | undefined;
  /** Paths the catch-up agent resolved by hand in the published merge. */
  handResolved?: string[] | undefined;
  /** The Codex review `publish` accepted for those paths. */
  review?: ResolutionReview | undefined;
};

export class Skip extends Error {}
class AlreadyFinished extends Error {}

/**
 * The catch-up cycle `date` falls in, such as "2026-12-02T01": one per local day, run by the
 * timer from 1 AM, and each cycle finishes at most once. The server's maintenanceStatus.ts
 * computes the same key.
 */
export const easternNight = (date: Date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);

export function catchUpCycle(date: Date) {
  const pad = (part: number) => String(part).padStart(2, "0");
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(pad).join("-");
  return `${day}T01`;
}

/** A start of the catch-up routine's agent by the fallback: its worker thread, or the server's refusal. */
export type AgentLaunch = { cycle: string; at: string; threadId?: string; error?: string };

/**
 * What the fallback does with a merge only an agent can finish: start the catch-up routine's
 * agent again, or stop with the reason the agents it started this cycle did not finish. `attempt`
 * is the last routine run's record. A run that skipped (lock held, thread busy) is retried.
 */
export function agentStep(
  launches: readonly AgentLaunch[],
  attempt: Result | undefined,
  cycle: string,
  maxLaunches = 4,
): { launch: true } | { launch: false; reason: string; quiet?: true } {
  const ours = launches.filter((launch) => launch.cycle === cycle);
  const last = ours.at(-1);
  if (!last) return { launch: true };
  // Only the worker the latest start launched answers it; another run's record does not.
  const answer =
    attempt?.cycle === cycle &&
    attempt.at > last.at &&
    last.threadId !== undefined &&
    attempt.threadId === last.threadId
      ? attempt
      : undefined;
  const prefix = "The merge needed an agent, and";
  // No agent failed, so the next cycle tries again without a failure.
  if (answer?.status === "skipped")
    return ours.length < maxLaunches
      ? { launch: true }
      : {
          launch: false,
          quiet: true,
          reason: `${prefix} the last of ${ours.length} agents started this cycle skipped it: ${answer.reason ?? "no reason recorded"}`,
        };
  if (answer?.status === "failed")
    return {
      launch: false,
      reason: `${prefix} the agent failed at "${answer.step ?? "an unknown step"}": ${answer.reason ?? "no reason recorded"}`,
    };
  if (answer)
    return { launch: false, reason: `${prefix} the agent prepared it but did not finish.` };
  if (ours.length >= maxLaunches)
    return {
      launch: false,
      reason: `${prefix} the catch-up routine did not start an agent after ${ours.length} tries${last.error ? `: ${last.error}` : "."}`,
    };
  return { launch: true };
}

export async function job(
  root: string,
  kind: "catch-up" | "update",
  task: (context: {
    result: Result;
    step: (name: string) => void;
    note: (message: string) => void;
    once: (key: string) => void;
    adopt: (request: string) => void;
  }) => Promise<void>,
  {
    alertOnFailure = true,
    record = () => true,
    observe,
    request,
    requeue,
    beforeLock,
  }: {
    alertOnFailure?: boolean;
    record?: (result: Result) => boolean;
    request?: string | undefined;
    observe?: (result: Result) => void;
    /** Returns a button request to its mailbox while another job holds the lock. */
    requeue?: () => void;
    beforeLock?: () => void;
  } = {},
) {
  const folder = NodePath.join(root, kind);
  NodeFS.mkdirSync(folder, { mode: 0o700, recursive: true });
  const date = new Date();
  const at = date.toISOString();
  const night = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  const id = request ?? NodeCrypto.randomUUID();
  // A scheduled run can take over a button request for the commit it is installing.
  let requestId = request;
  const logPath = NodePath.join(folder, `${at.replaceAll(":", "-")}-${id}.log`);
  const result: Result = {
    at,
    id,
    night,
    logPath,
    status: "ok",
    step: null,
    reason: null,
    commit: null,
    upstream: { main: null },
  };
  const note = (message: string) => NodeFS.appendFileSync(logPath, `${message}\n`, { mode: 0o600 });
  const completedFile = NodePath.join(folder, "completed.json");
  let completed = { night, keys: [] as string[] };
  let key: string | undefined;
  const fail = (error: unknown) => {
    result.status = error instanceof Skip ? "skipped" : "failed";
    // Subprocess output and provider responses can contain credentials.
    result.reason =
      error instanceof Error && (error.constructor === Error || error instanceof Skip)
        ? error.message
        : "See the last recorded step.";
    const details = commandLog(error);
    if (details) note(details);
    if (result.status === "failed") process.exitCode = 1;
  };

  try {
    beforeLock?.();
    // A waiting run would hold the updater past the button request it already skipped reading;
    // the next 10-minute run tries again instead.
    using lock = new NodeSqlite.DatabaseSync(NodePath.join(root, "maintenance.sqlite"), {
      timeout: 0,
    });
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      if (requeue) {
        // The server starts the job again once the other one ends.
        requeue();
        NodeFS.rmSync(logPath, { force: true });
        return;
      }
      throw new Skip("Another maintenance job is running.");
    }
    // The updater runs every 10 minutes, so its logs are kept for a week.
    if (kind === "update") {
      for (const name of NodeFS.readdirSync(folder)) {
        const file = NodePath.join(folder, name);
        if (
          name.endsWith(".log") &&
          date.getTime() - NodeFS.statSync(file).mtimeMs > 7 * 86_400_000
        )
          NodeFS.rmSync(file, { force: true });
      }
    }
    try {
      await task({
        result,
        note,
        step: (name) => {
          result.step = name;
          note(name);
          if (requestId)
            atomicJson(NodePath.join(folder, `${requestId}.progress.json`), { step: name });
        },
        adopt: (next) => {
          requestId = next;
          note(`Took over update request ${next}.`);
          if (result.step)
            atomicJson(NodePath.join(folder, `${next}.progress.json`), { step: result.step });
        },
        once: (target) => {
          if (NodeFS.existsSync(completedFile)) {
            const prior = json<typeof completed>(completedFile);
            if (prior.night === night) completed = prior;
          }
          if (completed.keys.includes(target)) throw new AlreadyFinished();
          key = target;
        },
      });
      result.step = null;
    } catch (error) {
      if (error instanceof AlreadyFinished) {
        NodeFS.rmSync(logPath, { force: true });
        return;
      }
      fail(error);
    }
    note(`${result.status}${result.reason ? `: ${result.reason}` : ""}`);
    observe?.(result);
    const persist = record(result);
    if (persist) atomicJson(NodePath.join(folder, "last.json"), result);
    if (requestId) atomicJson(NodePath.join(folder, `${requestId}.json`), result);
    if (
      persist &&
      alertOnFailure &&
      (result.status === "failed" ||
        (kind === "catch-up" && !result.threadId && result.botPaths?.length))
    ) {
      const pending = NodePath.join(root, "maintenance-failures");
      NodeFS.mkdirSync(pending, { mode: 0o700, recursive: true });
      atomicJson(NodePath.join(pending, `${id}.json`), { ...result, kind });
    }
    if (persist && key !== undefined && result.status !== "skipped") {
      completed.keys.push(key);
      atomicJson(completedFile, completed);
    }
  } catch (error) {
    fail(error);
    note(result.reason!);
    observe?.(result);
    if (requestId) atomicJson(NodePath.join(folder, `${requestId}.json`), result);
  }
  if (requestId)
    NodeFS.rmSync(NodePath.join(folder, `${requestId}.progress.json`), { force: true });
  if (result.reason) console.error([result.step, result.reason].filter(Boolean).join(": "));
  console.log(logPath);
}

export function worktree(repo: string, parent: string, commit: string) {
  NodeFS.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = NodeFS.mkdtempSync(NodePath.join(parent, "checkout-"));
  try {
    git(repo, "worktree", "add", "--detach", dir, commit);
    return NodeFS.realpathSync(dir);
  } catch (error) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function removeWorktree(repo: string, dir: string) {
  git(repo, "worktree", "remove", "--force", dir);
}

export function databasePath(root: string) {
  return NodePath.join(root, "userdata", "statev2.sqlite");
}

// An open task this thread delegated to another thread, which continues on its own and reports
// back (RestartContinuation.hasOpenAwaitedWork skips it).
const delegation = (item: string) => `(${item}.type = 'subagent'
      AND json_extract(${item}.payload_json, '$.origin') = 'app_owned'
      AND (json_extract(${item}.payload_json, '$.childThreadId') IS NOT NULL
        OR json_extract(${item}.payload_json, '$.remoteChild') IS NOT NULL))`;

const released = (
  id: string,
) => `EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads rp
        JOIN orchestration_v2_projection_provider_sessions rs
          ON rs.provider_session_id = rp.provider_session_id
        WHERE rp.provider_thread_id = ${id} AND rs.status IN ('stopped', 'error'))`;

// Work a restart would cut short: active or queued runs (a delegated worker is a thread with its
// own run), and background commands, monitors and subagents still open after their turn ended.
// A queue Stop held waits for the owner, and a restart keeps it. The background predicates match the
// server's restart recovery in ProjectionStore. `delegated` marks a delegation, which cuts nothing.
const busyWork = `WITH busy(thread_id, delegated) AS (
      SELECT thread_id, 0 FROM orchestration_v2_projection_runs
      WHERE status IN ('preparing', 'starting', 'running', 'waiting')
        OR (status = 'queued' AND CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.queueHeld') IS NOT 1 ELSE 1 END)
      UNION
      SELECT thread_id, 0 FROM orchestration_v2_projection_subagents
      WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
      UNION
      SELECT p.thread_id, 0 FROM orchestration_v2_projection_provider_threads p
      WHERE CASE WHEN json_valid(p.payload_json)
        THEN EXISTS (SELECT 1 FROM json_each(p.payload_json, '$.pendingBackgroundTasks') g
          WHERE NOT (json_extract(g.value, '$.kind') IN ('command', 'monitor')
            AND ${released("p.provider_thread_id")}))
        ELSE 0 END
      UNION
      SELECT thread_id, CASE WHEN json_valid(payload_json) THEN ${delegation("w")} ELSE 0 END
      FROM orchestration_v2_projection_turn_items w
      WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND status IN ('pending', 'running', 'waiting')
        AND NOT (type = 'command_execution' AND ${released(
          `coalesce(w.provider_thread_id, (SELECT wr.provider_thread_id
            FROM orchestration_v2_projection_runs wr WHERE wr.run_id = w.run_id))`,
        )})
    )`;

// The newest provider turn of run `r`'s attempt (latestProviderTurnForAttempt).
const lastTurn = (
  column: string,
) => `(SELECT l.${column} FROM orchestration_v2_projection_provider_turns l
      WHERE l.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
      ORDER BY l.ordinal DESC LIMIT 1)`;

// Background work open on provider thread `pt` that its finished turn awaits
// (RestartBackgroundNote.isAwaitedWork): not a plain background command or monitor.
const awaitedWork = `(EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(pt.payload_json) THEN pt.payload_json ELSE '{}' END,
        '$.pendingBackgroundTasks') g
      WHERE json_extract(g.value, '$.awaited') = 1
        OR json_extract(g.value, '$.parentTaskId') IS NOT NULL
        OR json_extract(g.value, '$.kind') NOT IN ('command', 'monitor'))
    OR EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
      LEFT JOIN orchestration_v2_projection_runs ir ON ir.run_id = i.run_id
      WHERE i.thread_id = t.thread_id AND i.status IN ('pending', 'running', 'waiting')
        AND pt.provider_thread_id = CASE
          WHEN i.type = 'subagent' AND json_extract(i.payload_json, '$.origin') = 'provider_native'
          THEN coalesce(ir.provider_thread_id, i.provider_thread_id)
          ELSE coalesce(i.provider_thread_id, ir.provider_thread_id) END
        AND CASE i.type
          WHEN 'subagent' THEN NOT ${delegation("i")}
          WHEN 'command_execution' THEN json_extract(i.payload_json, '$.completionWake') = 'always'
          WHEN 'dynamic_tool' THEN json_extract(i.payload_json, '$.input.persistent') IS NOT 1
          ELSE 0 END))`;

// Whether the server continues thread `t`'s newest started run after a restart: the checks of
// restartContinuationRun and restartContinuationBlocked (RestartContinuation.ts), apart from the
// project setting, which continuesAfterRestart reads.
const continued = `t.archived_at IS NULL
    AND json_valid(t.payload_json)
    AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
    AND (json_extract(t.payload_json, '$.snoozedUntil') IS NULL
      OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday('now'))
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests q
      WHERE q.thread_id = t.thread_id AND q.status = 'pending'
        AND q.kind NOT IN ('dynamic_tool_call', 'auth_refresh')
        AND json_extract(q.payload_json, '$.responseCapability.type') IS NOT 'message')
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
      WHERE i.thread_id = t.thread_id AND i.type = 'secret_request'
        AND json_extract(i.payload_json, '$.secretStatus') = 'pending')
    AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_provider_threads pt
        ON pt.provider_thread_id = r.provider_thread_id
      JOIN orchestration_v2_projection_provider_sessions s
        ON s.provider_session_id = pt.provider_session_id
      WHERE r.run_id = (SELECT n.run_id FROM orchestration_v2_projection_runs n
          WHERE n.thread_id = t.thread_id AND n.status <> 'queued'
            AND (json_extract(n.payload_json, '$.startedAt') IS NOT NULL
              OR json_extract(n.payload_json, '$.restartContinuationOfRunId') IS NOT NULL)
          ORDER BY n.completed_at IS NULL DESC, julianday(n.completed_at) DESC, n.ordinal DESC
          LIMIT 1)
        AND json_valid(r.payload_json) AND json_valid(pt.payload_json) AND json_valid(s.payload_json)
        AND ((r.status = 'running' AND pt.status = 'active' AND s.status NOT IN ('stopped', 'error')
            AND coalesce(${lastTurn("status")}, '') NOT IN ('completed', 'failed', 'interrupted')
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_turns u
              WHERE u.provider_thread_id = pt.provider_thread_id AND u.status = 'running'
                AND u.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')))
          OR (r.status = 'starting'
            AND json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
            AND coalesce(${lastTurn("status")}, '') NOT IN ('completed', 'failed', 'interrupted'))
          OR (r.status IN ('completed', 'waiting') AND s.status NOT IN ('stopped', 'error')
            AND ${awaitedWork}))
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests q
          WHERE q.thread_id = t.thread_id AND q.status IN ('expired', 'cancelled')
            AND q.kind NOT IN ('dynamic_tool_call', 'auth_refresh')
            AND json_extract(q.payload_json, '$.responseCapability.type') = 'not_resumable'
            AND q.provider_turn_id = ${lastTurn("provider_turn_id")})
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items c
          WHERE c.run_id = r.run_id AND c.type = 'secret_request'
            AND json_extract(c.payload_json, '$.secretStatus') = 'cancelled'
            AND julianday(json_extract(c.payload_json, '$.completedAt')) = julianday(r.completed_at))
        AND pt.thread_id = t.thread_id AND pt.owner_node_id IS NULL
        AND pt.status NOT IN ('closed', 'archived')
        AND json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
        AND json_extract(pt.payload_json, '$.nativeThreadRef.strength') = 'strong'
        AND json_extract(pt.payload_json, '$.nativeThreadRef.driver')
          = json_extract(pt.payload_json, '$.driver')
        AND json_extract(s.payload_json, '$.driver') = json_extract(pt.payload_json, '$.driver')
        AND json_extract(r.payload_json, '$.providerInstanceId')
          = json_extract(t.payload_json, '$.providerInstanceId')
        AND json_extract(pt.payload_json, '$.providerInstanceId')
          = json_extract(t.payload_json, '$.providerInstanceId')
        AND json_extract(s.payload_json, '$.providerInstanceId')
          = json_extract(t.payload_json, '$.providerInstanceId'))`;

/** Threads with work a restart would cut short, apart from `routineThread`, with their project
 * and whether the server would continue that work after a restart if the project allows it. */
export function busyThreads(root: string, routineThread?: string) {
  using db = new NodeSqlite.DatabaseSync(databasePath(root), { readOnly: true, timeout: 2_000 });
  return db
    .prepare(
      `${busyWork}
      SELECT t.project_id AS project, (min(b.delegated) = 1 OR (${continued})) AS continued
      FROM busy b JOIN orchestration_v2_projection_threads t ON t.thread_id = b.thread_id
      WHERE t.deleted_at IS NULL AND b.thread_id IS NOT ?
      GROUP BY t.thread_id ORDER BY t.thread_id`,
    )
    .all(routineThread ?? null)
    .map((row) => ({ project: String(row.project), continued: Number(row.continued) === 1 }));
}

/** Whether a thread has work a restart would cut short (see `busyWork`). */
function threadBusy(root: string, threadId: string) {
  using db = new NodeSqlite.DatabaseSync(databasePath(root), { readOnly: true, timeout: 2_000 });
  return (
    db.prepare(`${busyWork} SELECT 1 FROM busy WHERE thread_id = ? LIMIT 1`).get(threadId) !==
    undefined
  );
}

/**
 * Busy threads hold the catch-up back until the night's quiet time (NUKO_UPDATE_QUIET_TIME), since
 * it never restarts the server. The fallback's own agent (`worker`) holds it back at any time.
 * Returns how many threads were busy when it went ahead anyway.
 */
const catchUpLeaseTtlMs = 30 * 60_000;
const catchUpLeaseRenewMs = catchUpLeaseTtlMs / 3;
export const catchUpLeaseFile = (root: string) => NodePath.join(root, "catch-up", "agent.json");

type CatchUpLease = { cycle: string; action: string; at: string; pid?: number; start?: string };

function processStart(pid: number) {
  if (platform === "linux") {
    try {
      const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[19] === undefined ? undefined : `linux:${fields[19]}`;
    } catch {
      return undefined;
    }
  }
  const shown = NodeChildProcess.spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  const start = shown.status === 0 ? shown.stdout.trim() : "";
  return start ? `ps:${start}` : undefined;
}

function writeCatchUpLease(
  root: string,
  cycle: string,
  action: string,
  now: number,
  pid?: number,
  start?: string,
) {
  NodeFS.mkdirSync(NodePath.join(root, "catch-up"), { recursive: true, mode: 0o700 });
  atomicJson(catchUpLeaseFile(root), {
    cycle,
    action,
    at: new Date(now).toISOString(),
    ...(pid === undefined ? {} : { pid, ...(start === undefined ? {} : { start }) }),
  });
}

export function beginCatchUpLease(root: string, cycle: string, action: string, now = Date.now()) {
  const start = processStart(process.pid);
  const renew = (time: number) => {
    try {
      writeCatchUpLease(root, cycle, action, time, process.pid, start);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`Could not renew the catch-up lease: ${reason}`);
    }
  };
  renew(now);
  const timer = setInterval(() => renew(Date.now()), catchUpLeaseRenewMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function endCatchUpLease(
  root: string,
  cycle: string,
  action: string,
  clear: boolean,
  now = Date.now(),
) {
  const file = catchUpLeaseFile(root);
  let current: CatchUpLease;
  try {
    current = json<CatchUpLease>(file);
  } catch {
    return;
  }
  if (current.cycle !== cycle || current.pid !== process.pid) return;
  if (clear) {
    NodeFS.rmSync(file, { force: true });
    return;
  }
  writeCatchUpLease(root, cycle, action, now);
}

export function assertCatchUpLeaseIdle(root: string) {
  const file = catchUpLeaseFile(root);
  let lease: CatchUpLease;
  try {
    lease = json<CatchUpLease>(file);
  } catch {
    return;
  }
  if (typeof lease.pid === "number" && typeof lease.start === "string") {
    let alive = true;
    try {
      process.kill(lease.pid, 0);
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === "EPERM";
    }
    if (alive && processStart(lease.pid) === lease.start)
      throw new Skip("The catch-up agent is still working in the prepared worktree.");
  }
  NodeFS.rmSync(file, { force: true });
}

export function assertIdle(
  root: string,
  allowMissing: boolean,
  routineThread?: string,
  worker?: string,
  now = new Date(),
  env = process.env,
) {
  if (allowMissing && !NodeFS.existsSync(databasePath(root))) return 0;
  if (worker !== undefined && worker !== routineThread && threadBusy(root, worker))
    throw new Skip("The catch-up agent is still working.");
  const busy = busyThreads(root, routineThread).length;
  if (busy === 0) return 0;
  const quiet = nextQuietTime(new Date(now.getFullYear(), now.getMonth(), now.getDate()), env);
  if (now < quiet)
    throw new Skip(`A thread has an active or queued run (waiting until ${clock(quiet)}).`);
  return busy;
}

/** Until this hour of the cycle's day, a busy catch-up agent holds scheduled updates back. */
const catchUpHoldUntilHour = 12;

/**
 * Holds a scheduled update back while this cycle's catch-up agent has work a restart would cut
 * short, until noon: the timer starts agents until 7 AM, and an agent that is still busy at noon
 * no longer holds Nuko's updates. The update skips instead of waiting, because a waiting update
 * holds the maintenance lock the agent's `verify` and `publish` need.
 */
export function assertCatchUpAgentIdle(root: string, now = new Date()) {
  if (!NodeFS.existsSync(databasePath(root))) return;
  if (now.getHours() >= catchUpHoldUntilHour) return;
  const folder = NodePath.join(root, "catch-up");
  const read = <T>(name: string) => {
    try {
      return json<T>(NodePath.join(folder, name));
    } catch {
      return undefined;
    }
  };
  const cycle = catchUpCycle(now);
  const attempt = read<Result>("attempt.json");
  const agents = [
    read<{ launches: AgentLaunch[] }>("agents.json")
      ?.launches.filter((launch) => launch.cycle === cycle)
      .at(-1)?.threadId,
    attempt?.cycle === cycle ? attempt.threadId : undefined,
  ];
  if (agents.some((agent) => agent !== undefined && threadBusy(root, agent)))
    throw new Skip(
      `The catch-up agent is working (waiting until ${String(catchUpHoldUntilHour)}:00 at the latest).`,
    );
}

/** Whether the server continues these projects' runs after a restart (on unless turned off). */
export function continuesAfterRestart(root: string, projects: readonly string[]) {
  type Settings = {
    continueThreadsAfterServerUpdate?: boolean;
    projectSettingsOverrides?: Record<string, { continueThreadsAfterServerUpdate?: boolean }>;
  };
  let settings: Settings = {};
  try {
    settings = json<Settings>(NodePath.join(root, "userdata", "settings.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  const global = settings.continueThreadsAfterServerUpdate !== false;
  return projects.every(
    (project) =>
      settings.projectSettingsOverrides?.[project]?.continueThreadsAfterServerUpdate ?? global,
  );
}

const clock = (at: Date) =>
  `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;

export function waitingForThreads(threads: number, quietAt: Date) {
  const count = threads === 1 ? "1 running thread" : `${threads} running threads`;
  return `Waiting for ${count} to finish (restarting at ${clock(quietAt)} at the latest)`;
}

/**
 * The first NUKO_UPDATE_QUIET_TIME (HH:MM, host local time, 04:00 by default) at or after `from`.
 * A built update that is still waiting then restarts even while threads run.
 */
export function nextQuietTime(from: Date, env = process.env) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(env.NUKO_UPDATE_QUIET_TIME?.trim() ?? "");
  const [hour, minute] = match ? [Number(match[1]), Number(match[2])] : [4, 0];
  // Built from the date each time: a time a clock change skips moves an hour on that day only.
  const on = (day: number) =>
    new Date(from.getFullYear(), from.getMonth(), from.getDate() + day, hour, minute);
  const today = on(0);
  return today < from ? on(1) : today;
}

/** When the updater last switched the server to a new build, as an ISO time. */
export const releaseFile = (root: string) => NodePath.join(root, "update", "last-release");

/** The last release: its record, or when `current` last changed on a host that has none yet. */
export function lastRelease(root: string) {
  try {
    const recorded = new Date(NodeFS.readFileSync(releaseFile(root), "utf8").trim());
    if (Number.isFinite(recorded.getTime())) return recorded;
  } catch {
    // No record yet.
  }
  try {
    return NodeFS.lstatSync(NodePath.join(root, "current")).mtime;
  } catch {
    return undefined;
  }
}

/**
 * Whether a scheduled update may install a new main now. Releases go out in batches, like T3
 * Code's nightlies: NUKO_RELEASE_INTERVAL_HOURS (whole hours, 6 by default, 0 for every commit)
 * after the last one, or in the hour after a quiet time that came after it, whose run then
 * restarts at once like a build still waiting at the quiet time. A tap on Update installs at once.
 */
export function releaseWindow(
  { last, now, requested }: { last?: Date | undefined; now: Date; requested: boolean },
  env = process.env,
): { release: "now" | "quiet time" } | { release: "later"; due: Date } {
  if (requested || last === undefined) return { release: "now" };
  const setting = env.NUKO_RELEASE_INTERVAL_HOURS?.trim() ?? "";
  const gap = (/^\d+$/.test(setting) ? Number(setting) : 6) * 3_600_000;
  const quiet = nextQuietTime(new Date(now.getTime() - 3_600_000 + 1), env);
  if (quiet <= now && quiet > last) return { release: "quiet time" };
  if (now.getTime() >= last.getTime() + gap) return { release: "now" };
  const next = nextQuietTime(now, env);
  return { release: "later", due: new Date(Math.min(last.getTime() + gap, next.getTime())) };
}

export const easternTime = (at: Date) =>
  `${at.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;

/**
 * When a built update restarts the server: when nothing runs, when the server continues every
 * running thread (with or without a tap on Update), and at the quiet time regardless. Otherwise
 * it waits.
 */
export function restartMoment(state: {
  busy: number;
  resumable: boolean;
  requested: boolean;
  now: number;
  quietAt: number;
}) {
  if (state.busy === 0) return "idle" as const;
  if (state.resumable) return state.requested ? ("requested" as const) : ("resumable" as const);
  if (state.now >= state.quietAt) return "quiet time" as const;
  return "wait" as const;
}

/** Tells the server to start no routine or watcher runs while an update is about to restart it.
 * The pause ends by itself after `RESTART_PAUSE_MS`, so an update that dies cannot hold routines.
 * The server reads it in apps/server/src/nuko/restartPause.ts. */
export const restartPauseFile = (root: string) =>
  NodePath.join(root, "update", "restart-pending.json");
export const RESTART_PAUSE_MS = 2 * 60_000;

export function pauseLaunches(root: string, now = Date.now()) {
  NodeFS.mkdirSync(NodePath.dirname(restartPauseFile(root)), { recursive: true, mode: 0o700 });
  const until = now + RESTART_PAUSE_MS;
  atomicJson(restartPauseFile(root), { until });
  return until;
}

export function resumeLaunches(root: string) {
  NodeFS.rmSync(restartPauseFile(root), { force: true });
}

/** Waits for a moment `restartMoment` allows. Runs pause only from a check that finds one, and
 * the next check must agree, so a run launched as the pause began is seen; otherwise the pause
 * ends and routines keep running. Update gives up after `requestLimit`. The caller ends the
 * pause with `resumeLaunches`. */
export async function waitForIdle(
  root: string,
  step: (name: string) => void,
  {
    requested = () => false,
    quietAt = nextQuietTime(new Date()),
    poll = () => {},
    every = 5_000,
    requestLimit = 2 * 3_600_000,
  }: {
    requested?: () => boolean;
    quietAt?: Date;
    poll?: () => void;
    every?: number;
    requestLimit?: number;
  } = {},
) {
  let shown: string | undefined;
  let pausedUntil: number | undefined;
  let requestedAt: number | undefined;
  for (;;) {
    poll();
    const threads = busyThreads(root);
    const moment = restartMoment({
      busy: threads.length,
      resumable:
        threads.every((thread) => thread.continued) &&
        continuesAfterRestart(
          root,
          threads.map((thread) => thread.project),
        ),
      requested: requested(),
      now: Date.now(),
      quietAt: quietAt.getTime(),
    });
    if (moment !== "wait") {
      // A pause that lapsed while the host slept no longer proves no run started.
      const held = pausedUntil !== undefined && Date.now() < pausedUntil;
      pausedUntil = pauseLaunches(root);
      if (held) return moment;
    } else {
      if (pausedUntil !== undefined) resumeLaunches(root);
      pausedUntil = undefined;
      if (requested()) requestedAt ??= Date.now();
      if (requestedAt !== undefined && Date.now() - requestedAt >= requestLimit)
        throw new Skip("A thread still had an active or queued run after 2 hours.");
      const label = waitingForThreads(threads.length, quietAt);
      if (label !== shown) step(label);
      shown = label;
    }
    await NodeTimersPromises.setTimeout(every);
  }
}

/** The button request a launcher claimed: its mailbox, renamed so exactly one process owns it.
 * The launcher records a failure for it if its job dies without a result. */
export function claimFile(root: string, launcher: number) {
  return NodePath.join(root, "update", `claim-${launcher}`);
}

/** Claims the pending button request for `commit`, if there is one. */
export function takeRequest(root: string, commit: string, launcher: number) {
  const mailbox = NodePath.join(root, "update", "request");
  const claim = claimFile(root, launcher);
  if (NodeFS.existsSync(claim)) return undefined;
  try {
    NodeFS.renameSync(mailbox, claim);
  } catch {
    return undefined;
  }
  const [request, target] = NodeFS.readFileSync(claim, "utf8").split(/\r?\n/);
  if (request && /^nuko-[a-f0-9-]{36}$/.test(request) && target === commit) return request;
  // Another commit's request waits for the run that installs it.
  returnRequest(root, launcher);
  return undefined;
}

/** The commit a button request still in the mailbox asks for, if there is one. */
export function waitingRequestTarget(root: string) {
  try {
    return NodeFS.readFileSync(NodePath.join(root, "update", "request"), "utf8").split(/\r?\n/)[1];
  } catch {
    return undefined;
  }
}

/** Reads the mailbox while a built update for `commit` waits to restart: it takes over a tap for
 * the same commit, and gives way to a tap for a newer one, which runs once this job ends. */
export function requestWatch(
  root: string,
  commit: string,
  launcher: number,
  {
    adopted,
    adopt,
    note,
  }: { adopted: boolean; adopt: (request: string) => void; note: (message: string) => void },
) {
  let taken = adopted;
  return {
    requested: () => taken,
    poll: () => {
      if (taken) return;
      const next = takeRequest(root, commit, launcher);
      if (next !== undefined) {
        taken = true;
        adopt(next);
        return;
      }
      const waiting = waitingRequestTarget(root);
      if (waiting === undefined || waiting === commit) return;
      // Removing the build checkout afterwards can take minutes; the log shows why the job ends.
      note(`Giving way to the update request for ${waiting}.`);
      throw new Skip("An update request for a newer Nuko is waiting.");
    },
  };
}

/** Puts a claimed request back in the mailbox, unless a newer one is already there. */
export function returnRequest(root: string, launcher: number) {
  const mailbox = NodePath.join(root, "update", "request");
  const claim = claimFile(root, launcher);
  if (!NodeFS.existsSync(claim)) return "gone" as const;
  if (NodeFS.existsSync(mailbox)) return "replaced" as const;
  NodeFS.renameSync(claim, mailbox);
  return "returned" as const;
}

export const builtFiles = [serverEntry, "apps/server/dist/client/index.html"];

/**
 * The SSH destinations that build Nuko for this machine, in order, from NUKO_BUILD_HOSTS. Empty
 * means this machine builds Nuko itself.
 */
export function buildHosts(env = process.env) {
  const hosts = (env.NUKO_BUILD_HOSTS ?? "").split(/[\s,]+/).filter(Boolean);
  for (const host of hosts) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(host))
      throw new Error(`NUKO_BUILD_HOSTS names an invalid SSH destination: ${host}`);
  }
  return hosts;
}

export const buildHostWaitFile = (root: string) => NodePath.join(root, "update", "build-host-wait");

/** A build host answered, or none is set, so a later outage starts a new wait. */
export function stopWaitingForBuildHost(root: string) {
  NodeFS.rmSync(buildHostWaitFile(root), { force: true });
}

export function build(cwd: string) {
  const tools = toolchain(cwd);
  tools.vp(["i", "--frozen-lockfile"]);
  tools.vp(["run", "--filter", "t3", "build"]);
  for (const file of builtFiles) {
    if (!NodeFS.existsSync(NodePath.join(cwd, file)))
      throw new Error(`Build did not produce ${file}.`);
  }
}

type Runtime = { pid: number; port: number; startedAt: string };
export async function ready(
  root: string,
  matches: (runtime: Runtime) => boolean,
  {
    signal,
    port,
    idleMs = 45_000,
    limitMs = 30 * 60_000,
    now = Date.now,
    sleep = (ms: number) => NodeTimersPromises.setTimeout(ms),
  }: {
    signal?: AbortSignal;
    port?: number;
    idleMs?: number;
    limitMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
  } = {},
) {
  const started = now();
  let active = started;
  while (now() - active < idleMs && now() - started < limitMs) {
    if (signal?.aborted) break;
    let target = port;
    let accepted = false;
    try {
      const runtime = json<Runtime>(NodePath.join(root, "userdata", "server-runtime.json"));
      accepted = runtime.port > 0 && runtime.port !== 3773 && matches(runtime);
      if (accepted) target = runtime.port;
    } catch {
      // The runtime file and listener become available independently.
    }
    if (target !== undefined) {
      const response = await fetch(`http://127.0.0.1:${target}/.well-known/t3/environment`, {
        signal: AbortSignal.timeout(1_000),
      }).catch(() => undefined);
      if (accepted && response?.ok) return;
      const status = response?.status === 503 ? await response.json().catch(() => null) : null;
      if (status?.status === "starting") active = now();
    }
    await sleep(250);
  }
  throw new Error("The Nuko server did not become ready.");
}

export async function withServer(cwd: string, home: string, check: () => Promise<void>) {
  const { node, env } = toolchain(cwd);
  const server = NodeNet.createServer();
  const port = await new Promise<number>((accept, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error || !address || typeof address === "string")
          reject(new Error("Could not select a smoke-test port."));
        else accept(address.port);
      });
    });
  });
  const child = NodeChildProcess.spawn(
    node,
    [
      serverEntry,
      "serve",
      "--base-dir",
      home,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-browser",
    ],
    {
      cwd,
      env: {
        ...env,
        HOME: home,
        XDG_CONFIG_HOME: NodePath.join(home, "config"),
        XDG_DATA_HOME: NodePath.join(home, "data"),
      },
      stdio: "ignore",
    },
  );
  const closed = new Promise<void>((done) => {
    child.once("close", () => done());
    child.once("error", () => done());
  });
  const probing = new AbortController();
  try {
    await Promise.race([
      ready(home, (runtime) => runtime.pid === child.pid, { signal: probing.signal, port }),
      closed.then(() => {
        throw new Error("The smoke-test server exited before becoming ready.");
      }),
    ]);
    await check();
  } finally {
    probing.abort();
    if (child.exitCode === null) child.kill("SIGTERM");
    const timedOut = await Promise.race([
      closed.then(() => false),
      NodeTimersPromises.setTimeout(10_000, true, { ref: false }),
    ]);
    if (timedOut) {
      child.kill("SIGKILL");
      await closed;
    }
  }
}

function activeThreadIds(db: NodeSqlite.DatabaseSync) {
  return db
    .prepare("SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL")
    .all()
    .map((row) => row.thread_id);
}

/**
 * Copies a database that a running server may be writing to. SQLite's backup starts over from
 * the first page whenever another connection commits between two batches, so in the default
 * 100-page batches the copy of a busy database never finishes. One batch reads a single
 * snapshot; the database is in WAL mode, so the server keeps writing meanwhile.
 */
export async function copyDatabase(source: string, target: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      using db = new NodeSqlite.DatabaseSync(source, { readOnly: true, timeout: 5_000 });
      await NodeSqlite.backup(db, target, { rate: 2 ** 31 - 1 });
      return;
    } catch (error) {
      // A failed update is not tried again that day, so a busy (5) or locked (6) source gets two
      // more tries; extended codes such as busy-recovery (261) share that low byte, and Node
      // 26.13.1 reports the refusal as code 0 (nodejs/node#66760). Other failures report at once.
      const code = (error as { errcode?: unknown } | null | undefined)?.errcode;
      const kind = typeof code === "number" ? code & 0xff : undefined;
      if (attempt === 3 || !(code === 0 || kind === 5 || kind === 6)) throw error;
      await NodeTimersPromises.setTimeout(1_000);
    }
  }
}

/** Opens `database` with `build`'s own startup migrator, as its server would at boot. */
function openWithBuild(build: string, database: string) {
  const { node, env } = toolchain(build);
  checked(
    NodePath.join(build, "apps/server"),
    node,
    [
      "-e",
      `
        import * as NodeServices from "@effect/platform-node/NodeServices";
        import * as Effect from "effect/Effect";
        import * as Layer from "effect/Layer";
        import { layerFromPath } from "./src/persistence/Sqlite.ts";
        await Effect.runPromise(Effect.scoped(Layer.build(
          layerFromPath(process.argv[1]).pipe(Layer.provide(NodeServices.layer)),
        )));
      `,
      database,
    ],
    env,
  );
}

/**
 * Migrates a copy of the live database with the candidate build and checks the result. Each
 * build in `installed` must then reopen what the candidate migrated: a failed update switches
 * back to the installed build, and a build that refuses the migrated database would leave
 * nothing that starts.
 */
export async function upgradeProbe(
  cwd: string,
  root: string,
  oldDatabase: string,
  installed?: string | ReadonlyArray<string>,
) {
  const home = NodeFS.mkdtempSync(NodePath.join(root, "migration-"));
  NodeFS.mkdirSync(NodePath.join(home, "userdata"));
  try {
    const copy = databasePath(home);
    await copyDatabase(oldDatabase, copy);
    const prior = (() => {
      using db = new NodeSqlite.DatabaseSync(copy, { readOnly: true });
      return { threads: activeThreadIds(db), migrations: appliedMigrations(db) };
    })();
    openWithBuild(cwd, copy);
    {
      using db = new NodeSqlite.DatabaseSync(copy, { readOnly: true });
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
        throw new Error("Migrated database failed SQLite quick_check.");
      const actual = appliedMigrations(db);
      const manifest = migrations(NodeFS.readFileSync(NodePath.join(cwd, migrationFile), "utf8"));
      const candidate = new Map(manifest);
      if (
        manifest.some(([id, name]) => actual.get(id) !== name) ||
        [...prior.migrations].some(
          ([id, name]) =>
            actual.get(id) !== name &&
            // Only the upstream catch-up may rename, and only Nuko's 127 and 128 to upstream's.
            !(renamedMigration(id, name, actual.get(id)) && candidate.get(id) === actual.get(id)),
        )
      ) {
        throw new Error("The migrated database does not match the migration history.");
      }
      const threads = new Set(activeThreadIds(db));
      if (prior.threads.some((id) => !threads.has(id)))
        throw new Error("An existing thread was lost during migration.");
    }
    const rollbacks = [installed ?? []].flat();
    for (const [index, build] of rollbacks.entries()) {
      // Opening can write, so every build but the last gets its own copy of the migrated one.
      const trial = index === rollbacks.length - 1 ? copy : `${copy}.rollback-${index}`;
      if (trial !== copy) await copyDatabase(copy, trial);
      try {
        openWithBuild(build, trial);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const head = run(build, "git", ["rev-parse", "--short=10", "HEAD"]);
        const name = head.status === 0 ? head.stdout.trim() : NodePath.basename(build);
        throw new Error(
          `The installed build cannot open the database after this update's migrations, so a failed update could not roll back. Nothing was changed. Install an earlier Nuko main commit that it can reopen first, with update.sh --commit (docs/nuko/CATCHING-UP.md). (build ${name}: ${detail})`,
          { cause: error },
        );
      }
    }
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}

/**
 * The builds that must reopen this host's database after an update: `main`, the Nuko main from
 * before the candidate, and the build installed here when it is another commit.
 */
function rollbackBuilds(root: string, main: string | undefined) {
  const here = existingBuild(root, "current");
  // An installed build whose commit cannot be read is checked too.
  const head = (build: string) => {
    const found = run(build, "git", ["rev-parse", "HEAD"]);
    return found.status === 0 ? found.stdout.trim() : undefined;
  };
  const same = here !== undefined && main !== undefined && head(here) === head(main);
  return [...(main ? [main] : []), ...(here && !(same && head(here) !== undefined) ? [here] : [])];
}

/**
 * Builds the candidate in `cwd` and the builds a host runs before it, then checks that the
 * candidate upgrades their databases and that a failed update could roll back. `rollback` is the
 * Nuko main a host runs before the candidate, null for none. With `root`, that Nuko home's
 * database and installed build are checked too; a box has none.
 */
export async function verifyUpgrade(options: {
  repo: string;
  cwd: string;
  scratch: string;
  base: string;
  rollback: string | null;
  root?: string | undefined;
}) {
  const { repo, cwd, scratch, base, rollback, root } = options;
  build(cwd);
  let old: string | undefined = worktree(repo, scratch, base);
  const home = NodeFS.mkdtempSync(NodePath.join(scratch, "old-home-"));
  let before: string | undefined;
  let seeded: string | undefined;
  try {
    build(old);
    await withServer(old, home, async () => {});
    // A failed update rolls a host back to the build it ran: Nuko main before this build, or
    // the older build installed here. Each must reopen the database this build migrates,
    // or no host could install it. The updater makes the same check, too late.
    if (rollback !== null && rollback !== base) {
      // Only `home`'s database is read from here on, so the base build goes before the rollback
      // build is checked out: a test box's data disk holds two builds, not three.
      removeWorktree(repo, old);
      old = undefined;
      before = worktree(repo, scratch, rollback);
      build(before);
    }
    const main = rollback === null ? undefined : (before ?? old);
    if (before) {
      // The rollback build gets a database it created itself: one from the older baseline
      // can hold migrations that this build would skip on a host.
      seeded = NodeFS.mkdtempSync(NodePath.join(scratch, "main-home-"));
      await withServer(before, seeded, async () => {});
      await upgradeProbe(cwd, scratch, databasePath(home));
    }
    await upgradeProbe(cwd, scratch, databasePath(seeded ?? home), main);
    if (root !== undefined && NodeFS.existsSync(databasePath(root)))
      await upgradeProbe(cwd, scratch, databasePath(root), rollbackBuilds(root, main));
    if (main) {
      // The same rollback with real servers, on the empty home: this build migrates it, then
      // the Nuko main from before has to start on it.
      await withServer(cwd, seeded ?? home, async () => {});
      await withServer(main, seeded ?? home, async () => {});
    }
  } finally {
    if (before) removeWorktree(repo, before);
    if (old) removeWorktree(repo, old);
    if (seeded) NodeFS.rmSync(seeded, { force: true, recursive: true });
    NodeFS.rmSync(home, { force: true, recursive: true });
  }
}

/**
 * The part of `verifyUpgrade` that reads this host's database, for when boxes do the rest. A
 * build opens a database with its dependencies installed, so nothing is built here.
 */
export async function verifyLiveUpgrade(options: {
  repo: string;
  cwd: string;
  scratch: string;
  rollback: string | null;
  root: string;
}) {
  const { repo, cwd, scratch, rollback, root } = options;
  toolchain(cwd).vp(["i", "--frozen-lockfile"]);
  const main = rollback === null ? undefined : worktree(repo, scratch, rollback);
  try {
    if (main) toolchain(main).vp(["i", "--frozen-lockfile"]);
    await upgradeProbe(cwd, scratch, databasePath(root), rollbackBuilds(root, main));
  } finally {
    if (main) removeWorktree(repo, main);
  }
}

export const migrationFile = "apps/server/src/persistence/Migrations.ts";

/**
 * Nuko's migrations 127 and 128, whose ids upstream later took, and upstream's migration at each
 * id. The upstream catch-up releases Nuko's two ledger rows at startup and runs upstream's
 * instead. These are the only renames a merge or an update may make.
 */
const renamedMigrations: ReadonlyMap<number, { retired: string; replacement: string }> = new Map([
  [127, { retired: "ManualContinuationLookup", replacement: "ScheduledRunPromptIndex" }],
  [128, { retired: "DropUnusedNukoAuditTables", replacement: "RunRestartContinuationIndex" }],
]);
export const renamedMigration = (id: number, retired: string, replacement: string | undefined) => {
  const renamed = renamedMigrations.get(id);
  return renamed?.retired === retired && renamed.replacement === replacement;
};
export function migrations(text: string): Array<[number, string]> {
  const entries = Array.from(
    text.matchAll(/^\s*\[\s*(\d+),\s*"([^"]+)"/gm),
    ([, id, name]) => [Number(id), name!] as [number, string],
  );
  if (
    entries.length === 0 ||
    entries.some(([id], index) => index > 0 && id <= entries[index - 1]![0])
  ) {
    throw new Error("Migration manifest has missing, duplicate, or unordered entries.");
  }
  return entries;
}

function appliedMigrations(db: NodeSqlite.DatabaseSync) {
  return new Map(
    db
      .prepare("SELECT migration_id, name FROM effect_sql_migrations")
      .all()
      .map(({ migration_id, name }) => [migration_id as number, name as string]),
  );
}

export function existingBuild(
  root: string,
  name: string,
  filePointer = windows,
  goneTargetIsAbsent = false,
) {
  const file = NodePath.join(root, name);
  const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
  try {
    const stat = NodeFS.lstatSync(file);
    if (filePointer ? !stat.isFile() : !stat.isSymbolicLink())
      throw new Error(`${name} has an invalid Nuko build pointer.`);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  let target: string;
  try {
    target = NodeFS.realpathSync(filePointer ? json<string>(file) : file);
  } catch (error) {
    if (goneTargetIsAbsent && missing(error)) return undefined;
    throw error;
  }
  if (NodePath.dirname(target) !== NodePath.join(root, "builds"))
    throw new Error(`${name} must point to a build under the Nuko home.`);
  return target;
}
