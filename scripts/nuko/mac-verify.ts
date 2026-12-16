// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Standalone maintenance tooling that runs with Node built-ins only.
// Runs the heavy catch-up checks in a Linux container on a Mac over SSH when the Mac is reachable
// and idle; catch-up.ts falls back to instabox (remote-verify.ts) when it is not, or when a check
// fails there. See "Checks on a Mac" in scripts/nuko/README.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  validateConfig,
  type CheckStep,
  type Config,
  type Probe,
  type Status,
  type Step,
} from "./mac-worker.ts";
import {
  baselineScript,
  buildScript,
  header,
  hostScriptFiles,
  keepLogs,
  probeHostDatabase,
  probesHostDatabase,
  regressionScript,
  type RemoteVerifyOptions,
} from "./remote-verify.ts";
import { extractVitePlusPin, makeBundle, snapshotKey } from "./shard-tests.ts";

/** The files the Mac runs: this host's copies, so a candidate cannot change its own checks. */
const sent = ["mac-worker.ts", ...hostScriptFiles];
const runnerHome = ".nuko/catch-up-runner";
/** Bump when the container image's setup in mac-worker.ts changes. */
const imageRecipe = "r6";
/**
 * The container's platform. x86-64 by default, as the instabox boxes and the Linux hosts run;
 * Docker Desktop runs it under Rosetta. NUKO_MAC_PLATFORM=linux/arm64 runs natively and several
 * times faster, but does not catch a regression only x86-64 has.
 */
export function macPlatform(env: NodeJS.ProcessEnv) {
  const value = env.NUKO_MAC_PLATFORM?.trim() || "linux/amd64";
  if (value !== "linux/amd64" && value !== "linux/arm64")
    throw new Error("NUKO_MAC_PLATFORM must be linux/amd64 or linux/arm64.");
  return value;
}
/** Where the container holds this host's scripts, owned by root. */
const containerScripts = "/opt/nuko-host/scripts/nuko";

export type MacLimits = {
  /** Highest 5-minute load average per core at which the Mac still takes the run. */
  maxLoadPerCore: number;
  /** Minutes without keyboard, mouse or trackpad input before the Mac counts as unused. */
  minIdleMinutes: number;
  minFreeGB: number;
};

export function macLimits(env: NodeJS.ProcessEnv): MacLimits {
  const number = (name: string, fallback: number) => {
    const value = env[name];
    if (value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a number >= 0.`);
    return parsed;
  };
  return {
    maxLoadPerCore: number("NUKO_MAC_MAX_LOAD", 0.5),
    minIdleMinutes: number("NUKO_MAC_MIN_IDLE_MINUTES", 15),
    minFreeGB: number("NUKO_MAC_MIN_FREE_GB", 40),
  };
}

/** Why the Mac should not take tonight's checks, or undefined when it should. */
export function busyReason(probe: Probe, limits: MacLimits) {
  if (probe.running) return `another catch-up run (${probe.running}) is using it`;
  if (!probe.docker) return "Docker Desktop is not installed";
  if (probe.onAC === false) return "it is on battery";
  if (probe.idleSeconds !== null && probe.idleSeconds < limits.minIdleMinutes * 60)
    return `someone used it ${Math.floor(probe.idleSeconds / 60)} min ago (it must be idle ${limits.minIdleMinutes} min)`;
  const perCore = probe.load[1] / probe.cores;
  if (perCore > limits.maxLoadPerCore)
    return `its 5-minute load is ${probe.load[1].toFixed(1)} on ${probe.cores} cores (limit ${(limits.maxLoadPerCore * probe.cores).toFixed(1)})`;
  if (probe.memoryPressure !== null && probe.memoryPressure > 1)
    return `macOS reports memory pressure level ${probe.memoryPressure}`;
  if (probe.freeGB < limits.minFreeGB)
    return `it has ${probe.freeGB} GB free (needs ${limits.minFreeGB})`;
  const [major = 0, minor = 0] = probe.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18))
    return `its Node ${probe.node} cannot run TypeScript scripts (needs 22.18 or later)`;
  return undefined;
}

/** A one-line table of step results for the run's log. */
export function describeSteps(steps: readonly Step[]) {
  return steps.map((step) => `${step.name} ${step.status} (${step.seconds} s)`).join("; ");
}

type Ran = { code: number; stdout: string; stderr: string };

function ssh(host: string, command: string, input?: Buffer | string, timeoutMs = 120_000) {
  return new Promise<Ran>((resolve) => {
    const child = NodeChildProcess.spawn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=4",
        host,
        command,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 255, stdout, stderr: String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 255, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const last = (ran: Ran) =>
  (ran.stderr || ran.stdout).trim().split("\n").at(-1) ?? `exit ${ran.code}`;

export type MacVerifyOptions = RemoteVerifyOptions & {
  /** How often to ask the Mac for progress; tests shorten it. */
  readonly pollMs?: number;
};

/** Quotes one argument for the remote shell. */
const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The JSON object on the last line of a command's output; login shells can print before it. */
export function lastJson<T>(stdout: string): T | undefined {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  try {
    const value = JSON.parse(line) as unknown;
    return value !== null && typeof value === "object" ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

/** The checks, in the order catch-up.ts runs them on its host. */
export const macSteps = [
  "install",
  "i18n:check",
  "rebrand test",
  "regression suite",
  "upstream baseline",
  "check:changed",
  "Bot and Nuko tests",
  "t3 tests",
  "build and database upgrade",
] as const;

/**
 * The scripts the container runs for `macSteps`, built from the instabox box scripts. Test steps
 * use CI's umask 022, as the instabox shards and check:changed do.
 */
export function checkSteps(input: {
  base: string;
  rollback: string | null;
  upstreamMain: string;
  botsAndNuko: readonly string[];
  t3Tests: readonly string[];
  nukoMain: string;
  umask: number;
  timeoutSeconds: number;
}): CheckStep[] {
  const { base, rollback, upstreamMain, botsAndNuko, t3Tests, nukoMain, umask, timeoutSeconds } =
    input;
  const plain = header(umask);
  const tests = header(0o022);
  const vitestJson = `--reporter=default --reporter=json "--outputFile.json=$NUKO_VITEST_REPORTS/$$.json"`;
  const allowed = `node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("/tmp/nuko-allowance.json", "utf8")).join("\\n"))'`;
  // As on the host: the files the upstream baseline excused do not run, and no regression test is
  // ever excused. A list that cannot be read fails the step; it never runs zero tests.
  const excusedTests = (
    list: string,
    files: readonly string[],
  ) => `${tests}cat > /tmp/${list}.json <<'JSON'
${JSON.stringify(files)}
JSON
node -e 'const fs = require("fs"); const excused = new Set(JSON.parse(fs.readFileSync("/tmp/nuko-allowance.json", "utf8")).filter((file) => !/\\.regression\\.test\\.[cm]?[jt]sx?$/.test(file))); for (const file of JSON.parse(fs.readFileSync("/tmp/${list}.json", "utf8"))) if (!excused.has(file)) console.log(file)' > /tmp/${list}.txt || exit 1
mapfile -t files < /tmp/${list}.txt
if [ \${#files[@]} -gt 0 ]; then vp test run "\${files[@]}" ${vitestJson}; fi
`;
  const steps: CheckStep[] = [
    {
      name: "install",
      script: `${plain}set -e
CI=1 vp i --frozen-lockfile
node apps/web/node_modules/playwright/cli.js install --only-shell chromium
node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium
`,
      timeoutSeconds: 1800,
    },
    { name: "i18n:check", script: `${plain}vp run i18n:check\n`, timeoutSeconds: 1800 },
    {
      name: "rebrand test",
      script: `${tests}vp test run scripts/lib/nuko/rebrand.test.ts ${vitestJson}\n`,
      timeoutSeconds: 1800,
    },
    {
      name: "regression suite",
      script: regressionScript(nukoMain, containerScripts),
      timeoutSeconds: 2 * 3600,
    },
    {
      name: "upstream baseline",
      script: baselineScript(umask, upstreamMain, containerScripts),
      timeoutSeconds,
    },
    {
      name: "check:changed",
      script: `${plain}export NUKO_VERIFIED_UPSTREAM_FAILURES="$(${allowed})"
bin=node_modules/.bin
mv $bin/vp $bin/vp.nuko-real
cat > $bin/vp <<'SHIM'
#!/bin/sh
real="$(dirname "$0")/vp.nuko-real"
if [ "$1" = test ] && [ "$2" = run ]; then exec "$real" "$@" ${vitestJson}; fi
exec "$real" "$@"
SHIM
chmod +x $bin/vp
CHECK_CHANGED_TIMEOUT=${timeoutSeconds} CI=nuko-nightly-${upstreamMain} vp run check:changed ${base}
status=$?
mv -f $bin/vp.nuko-real $bin/vp
exit $status
`,
      timeoutSeconds: 4 * 3600,
    },
    {
      name: "Bot and Nuko tests",
      script: excusedTests("nuko-bots", botsAndNuko),
      timeoutSeconds: 2 * 3600,
    },
    { name: "t3 tests", script: excusedTests("nuko-t3", t3Tests), timeoutSeconds: 2 * 3600 },
    {
      name: "build and database upgrade",
      script: buildScript(umask, base, rollback, containerScripts),
      timeoutSeconds,
    },
  ];
  return steps;
}

/**
 * Whether a finished run passed: every step in `macSteps` reported, in order, and passed. A
 * missing, extra or reordered step is not a pass.
 */
export function macPassed(status: Pick<Status, "steps" | "setupError">) {
  return (
    status.setupError === undefined &&
    status.steps.length === macSteps.length &&
    status.steps.every((item, index) => item.name === macSteps[index] && item.status === "passed")
  );
}

export type MacResult = {
  /** The Mac passed every check. Otherwise instabox decides, with its rerun of timed-out tests. */
  readonly passed: boolean;
  /** The checks that failed on the Mac, when it ran them. */
  readonly failed?: string;
  /** This host's database copy was upgraded during the Mac's run, so instabox need not repeat it. */
  readonly hostProbed: boolean;
};

/**
 * Verifies the candidate in an x86-64 Linux container on NUKO_MAC_HOST. Not passed when the Mac
 * cannot take the run, setup fails on either side, or a check failed there. Throws when this
 * host's own database upgrade fails.
 */
export async function verifyOnMac(options: MacVerifyOptions): Promise<MacResult> {
  const { repo, cwd, base, rollback, upstreamMain, selected, botsAndNuko, home, env, step, note } =
    options;
  const { t3Tests, nukoMain } = options;
  const log = (line: string) => {
    console.log(`[mac-verify ${new Date().toISOString().slice(11, 19)}] ${line}`);
    note(line);
  };
  const host = env.NUKO_MAC_HOST?.trim();
  let hostProbed = false;
  if (!host) return { passed: false, hostProbed };
  const skip = (why: string): MacResult => {
    log(`not using the Mac ${host}: ${why}`);
    return { passed: false, hostProbed };
  };
  const git = (...args: string[]) =>
    NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (git("status", "--porcelain").stdout.trim() !== "")
    return skip("the checkout has uncommitted changes");
  const commit = git("rev-parse", "HEAD").stdout.trim();
  // A bad setting or local trouble before the run sends the checks to instabox, too.
  let limits: MacLimits;
  let scripts: string;
  let tar: Buffer;
  let scratch: string;
  try {
    limits = macLimits(env);
    // Scripts go to a folder named by their contents, so a run never changes under another.
    const hash = NodeCrypto.createHash("sha256");
    for (const name of sent)
      hash.update(NodeFS.readFileSync(NodePath.join(import.meta.dirname, name)));
    scripts = `${runnerHome}/scripts-${hash.digest("hex").slice(0, 12)}`;
    const packed = NodeChildProcess.spawnSync(
      "tar",
      ["-C", import.meta.dirname, "-cf", "-", ...sent],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    if (packed.status !== 0) throw new Error(`tar of the maintenance scripts: ${packed.stderr}`);
    tar = packed.stdout;
    scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-mac-"));
  } catch (error) {
    return skip(`setup failed here: ${error instanceof Error ? error.message : String(error)}`);
  }
  /** Removes the local scratch folder; a disk error there never stops the fallback. */
  const removeScratch = () => {
    try {
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    } catch {}
  };
  const worker = (...args: string[]) =>
    `cd ${scripts} && node mac-worker.ts ${args.map(quote).join(" ")}`;
  const copied = await ssh(host, `mkdir -p ${scripts} && tar -C ${scripts} -xf -`, tar);
  if (copied.code !== 0) {
    removeScratch();
    return skip(`unreachable (${last(copied)})`);
  }

  const probed = await ssh(host, worker("probe"));
  const probe = probed.code === 0 ? lastJson<Probe>(probed.stdout) : undefined;
  const busy = probe ? busyReason(probe, limits) : `its probe failed (${last(probed)})`;
  if (!probe || busy) {
    removeScratch();
    return skip(busy!);
  }

  step("Verify on the Mac");
  const started = Date.now();
  const runId = `mac-${new Date().toISOString().replace(/\D/g, "").slice(2, 12)}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;
  log(
    `run ${runId} on ${host}: load ${probe.load[1].toFixed(1)} on ${probe.cores} cores, idle ${probe.idleSeconds === null ? "unknown" : `${Math.floor(probe.idleSeconds / 60)} min`}, ${probe.freeGB} GB free`,
  );
  // This host's database never leaves it; its copy upgrades here while the Mac works.
  const liveProbe = probesHostDatabase(home, env)
    ? probeHostDatabase({
        repo,
        cwd,
        hostScratch: options.hostScratch,
        rollback,
        home,
        env,
        scratch,
        runId,
      }).then(() => {
        hostProbed = true;
        log(
          `the candidate upgraded a copy of this host's database, and the earlier builds reopened it (${elapsed()})`,
        );
      })
    : Promise.resolve();
  liveProbe.catch(() => {});
  let startedWorker = false;
  /** Gives up on the Mac: ends its run, and waits for this host's probe, whose failure stands. */
  const abandon = async (why: string) => {
    if (startedWorker) await ssh(host, worker("stop", runId));
    await liveProbe;
    return skip(why);
  };
  try {
    // The origin URL without credentials. The Mac fetches upstream itself; Nuko's private history
    // reaches it in the bundle when it cannot fetch that.
    const origin = git("remote", "get-url", "origin")
      .stdout.trim()
      .replace(/\/\/[^@/]+@/, "//");
    const refs = await ssh(host, worker("refs", origin), undefined, 30 * 60_000);
    if (refs.code !== 0) return await abandon(`its clone could not fetch (${last(refs)})`);
    const known = refs.stdout
      .split("\n")
      .filter(
        (sha) =>
          /^[0-9a-f]{40}$/.test(sha) && git("cat-file", "-e", `${sha}^{commit}`).status === 0,
      );
    const bundle = makeBundle(cwd, scratch, [...new Set(known)].sort());
    if (bundle) {
      const received = await ssh(
        host,
        worker("receive", runId),
        NodeFS.readFileSync(bundle),
        30 * 60_000,
      );
      if (received.code !== 0)
        return await abandon(`the candidate did not reach it (${last(received)})`);
      log(
        `sent the candidate as a ${(NodeFS.statSync(bundle).size / 2 ** 20).toFixed(1)} MiB bundle`,
      );
    }
    const key = snapshotKey(cwd);
    const platform = macPlatform(env);
    const arch = platform.slice("linux/".length);
    // A new image installs the base's dependencies when its lockfile is the candidate's, so the
    // candidate's install hooks run only in its own container.
    // The image may come from the base only when it pins the same toolchain and lockfile. The
    // lockfile is compared by blob id: it is larger than spawnSync's default output buffer.
    const pinsAt = (at: string) => {
      const show = (file: string) => git("show", `${at}:${file}`).stdout;
      const lock = git("rev-parse", "--verify", "-q", `${at}:pnpm-lock.yaml`).stdout.trim();
      try {
        const manifest = JSON.parse(show("package.json")) as {
          engines?: { node?: string };
          packageManager?: string;
        };
        const vitePlus = extractVitePlusPin(show("pnpm-workspace.yaml"));
        return JSON.stringify([manifest.engines?.node, manifest.packageManager, vitePlus, lock]);
      } catch {
        return undefined;
      }
    };
    const basePins = pinsAt(base);
    const imageFrom = basePins !== undefined && basePins === pinsAt(commit) ? base : commit;
    const config: Config = validateConfig({
      commit,
      base,
      rollback,
      upstreamMain,
      node: key.node,
      vitePlus: key.vitePlus,
      baseImage: `nuko-catch-up-base:${key.toolchain}-${arch}-${imageRecipe}`,
      image: `nuko-catch-up:${key.toolchain}-${key.lock}-${arch}-${imageRecipe}`,
      imageFrom,
      platform,
      selected: [...selected],
      steps: checkSteps({
        base,
        rollback,
        upstreamMain,
        botsAndNuko,
        t3Tests,
        nukoMain,
        umask: process.umask(),
        timeoutSeconds: Number(env.CHECK_CHANGED_TIMEOUT ?? 7200),
      }),
      tz: env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    // From here the worker may run even when the reply is lost, so every exit stops it.
    startedWorker = true;
    const startedRun = await ssh(host, worker("start", runId), JSON.stringify(config));
    if (startedRun.code !== 0)
      return await abandon(`the checks did not start (${last(startedRun)})`);
    log(`the checks started on ${host} (pid ${startedRun.stdout.trim().split("\n").at(-1)})`);

    // The Mac runs on its own; this host asks for progress and gives up only after a long silence.
    const pollMs = options.pollMs ?? 20_000;
    const silenceMs = 10 * 60_000;
    const deadline = Date.now() + 6 * 3_600_000;
    let heard = Date.now();
    let reported = 0;
    let unstarted = 0;
    type Polled = Status & { alive?: boolean; missing?: boolean; running?: boolean };
    let status: Polled | undefined;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      const asked = await ssh(host, worker("status", runId));
      const polled = asked.code === 0 ? lastJson<Polled>(asked.stdout) : undefined;
      if (!polled) {
        if (Date.now() - heard > silenceMs)
          return await abandon(
            `lost contact for ${Math.round(silenceMs / 60_000)} min (${last(asked)})`,
          );
        continue;
      }
      heard = Date.now();
      status = polled;
      for (const done of status.steps?.slice(reported) ?? []) {
        if (done.status === "running") break;
        log(`${done.name}: ${done.status} in ${done.seconds} s`);
        reported += 1;
      }
      if (status.done) break;
      // A worker that died before its first status, or after one without finishing.
      if (status.missing && !status.running) unstarted += 1;
      if (unstarted >= 3 || (!status.missing && status.alive === false))
        return await abandon("the checks stopped before they finished");
      if (Date.now() > deadline) return await abandon("the checks did not finish in 6 hours");
    }
    NodeFS.writeFileSync(NodePath.join(scratch, "mac-status.log"), JSON.stringify(status, null, 2));
    await liveProbe;
    if (status.setupError) return skip(`the checks could not start: ${status.setupError}`);
    log(
      `the Mac finished in ${elapsed()} (setup ${status.setupSeconds} s${status.builtImage ? ", built the image" : ""}; all ${status.seconds} s): ${describeSteps(status.steps)}`,
    );
    if (!macPassed(status)) {
      for (const item of status.steps.filter((entry) => entry.status === "failed"))
        log(`${item.name} failed on the Mac:\n${(item.detail ?? "").trimEnd()}`);
      const failed = status.steps.filter((entry) => entry.status === "failed");
      return {
        ...skip("a check failed there; instabox decides on the fleet's platform"),
        failed: `The Mac failed ${failed.map((entry) => entry.name).join(", ") || "a check"}.`,
      };
    }

    log(`Mac verification passed in ${elapsed()}`);
    return { passed: true, hostProbed };
  } catch (error) {
    // Setup trouble on this side (a full disk, a broken bundle): the Mac's run is ended and
    // instabox runs the checks. Only this host's own database upgrade is a verdict.
    if (startedWorker) await ssh(host, worker("stop", runId));
    await liveProbe;
    return skip(`setup failed here: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    keepLogs(scratch, runId, env);
    removeScratch();
  }
}
