// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone entry point runs before dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  acceptanceRefspec,
  fetchUpstream,
  firstAccepted,
  newestPassed,
  readAcceptance,
  reportRedCatchUp,
  upstreamUrl,
  verifyUpdate,
} from "./acceptance.ts";
import { installCatchUpRoutine } from "./install-routine.ts";
import {
  args,
  Skip,
  buildHosts,
  missingMaintenanceFiles,
  stopWaitingForBuildHost,
  assertCatchUpAgentIdle,
  assertRemote,
  atomicJson,
  build,
  checked,
  databasePath,
  easternTime,
  existingBuild,
  git,
  gitFetch,
  job,
  loadWindowsServiceEnv,
  json,
  lastRelease,
  nukoPort,
  pointLink,
  ready,
  refspec,
  releaseFile,
  releaseWindow,
  refreshMaintenance,
  refreshUserUnit,
  removeWorktree,
  resumeLaunches,
  returnRequest,
  run,
  requestWatch,
  waitingRequestTarget,
  worktree,
  upgradeProbe,
  waitForIdle,
} from "./maintenance.ts";

const [action] = process.argv.splice(2, 1);
if (action !== "install" && action !== "update") throw new Error("Use install or update.");
const options = args();
const { root, repo, dryRun, sandbox } = options;
const { request, target, commit: pinned } = options.values;
if (
  (request !== undefined || target !== undefined) &&
  (!request ||
    action !== "update" ||
    !/^nuko-[a-f0-9-]{36}$/.test(request) ||
    !target ||
    !/^[a-f0-9]{40}$/.test(target))
) {
  throw new Error("Invalid Nuko update request.");
}
// --commit installs an earlier commit of Nuko main first, for an installed build that cannot
// reopen the database main's tip migrates. The next run continues to the tip.
if (
  pinned !== undefined &&
  (action !== "update" || request !== undefined || !/^[a-f0-9]{40}$/.test(pinned))
) {
  throw new Error("Use update --commit with a full commit id and no update request.");
}
const current = NodePath.join(root, "current");
const previous = NodePath.join(root, "previous");
const service = "com.nukonova.nuko.server";
// oxlint-disable-next-line t3code/no-global-process-runtime -- This script runs before Effect dependencies are installed.
const platform = process.platform;

// Pair the process with its start time: a replacement can start in the same millisecond.
const runtimeIdentity = (state: unknown): string | undefined => {
  if (
    typeof state !== "object" ||
    state === null ||
    !("pid" in state) ||
    typeof state.pid !== "number" ||
    !Number.isSafeInteger(state.pid) ||
    state.pid <= 0 ||
    !("startedAt" in state) ||
    typeof state.startedAt !== "string"
  )
    return undefined;
  const start = Date.parse(state.startedAt);
  return Number.isFinite(start) ? `${state.pid}:${start}` : undefined;
};

function windowsTask(action: "Install" | "Restart" | "Remove") {
  checked(repo, "powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    NodePath.join(root, "maintenance", "windows-task.ps1"),
    "-Action",
    action,
    "-Root",
    root,
  ]);
}

function activate(restart: boolean) {
  if (platform === "win32") {
    windowsTask("Restart");
    return;
  }
  if (platform === "linux") {
    checked(repo, "systemctl", ["--user", restart ? "restart" : "start", "nuko.service"]);
  } else {
    const domain = `gui/${process.getuid!()}`;
    checked(repo, "launchctl", ["kickstart", ...(restart ? ["-k"] : []), `${domain}/${service}`]);
  }
}

const systemdFolder = () =>
  NodePath.join(
    process.env.XDG_CONFIG_HOME ?? NodePath.join(NodeOS.homedir(), ".config"),
    "systemd/user",
  );
const launchAgents = () => NodePath.join(NodeOS.homedir(), "Library/LaunchAgents");

/** Writes a launchd job from `jobs`, reloading it when its schedule changed. */
function placeLaunchAgent(jobs: string, label: string) {
  const folder = launchAgents();
  NodeFS.mkdirSync(folder, { recursive: true });
  const home = NodeOS.homedir()
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const domain = `gui/${process.getuid!()}`;
  const file = `${label}.plist`;
  const target = NodePath.join(folder, file);
  const content = NodeFS.readFileSync(NodePath.join(jobs, "launchd", file), "utf8").replaceAll(
    "@HOME@",
    home,
  );
  // Reloading the server would stop it; its plist does not change with schedules.
  const refresh =
    label !== service &&
    NodeFS.existsSync(target) &&
    NodeFS.readFileSync(target, "utf8") !== content;
  const loaded = () => run(repo, "launchctl", ["print", `${domain}/${label}`]).status === 0;
  const previous = refresh && loaded() ? NodeFS.readFileSync(target, "utf8") : undefined;
  if (previous !== undefined) {
    checked(repo, "launchctl", ["bootout", `${domain}/${label}`]);
    // bootout returns before launchd forgets the job, and bootstrap fails until it does.
    for (let i = 0; i < 10 && loaded(); i++) run(repo, "sleep", ["1"]);
    // The old plist stays on disk, so running the installer again retries the reload.
    if (loaded()) throw new Error(`launchd did not unload ${label}. Run the installer again.`);
  }
  NodeFS.writeFileSync(target, content);
  if (loaded()) return;
  try {
    checked(repo, "launchctl", ["bootstrap", domain, target]);
  } catch (error) {
    // Load the job it replaced again, so the next update still sees it loaded and retries.
    if (previous !== undefined) {
      NodeFS.writeFileSync(target, previous);
      run(repo, "launchctl", ["bootstrap", domain, target]);
    }
    throw error;
  }
}

/** Brings an installed catch-up schedule up to `build`'s, so an update can change it. */
function refreshCatchUpSchedule(build: string) {
  if (platform === "linux") {
    refreshUserUnit(systemdFolder(), build, "nuko-catch-up.timer", () => {
      checked(repo, "systemctl", ["--user", "daemon-reload"]);
      // A timer someone stopped stays stopped.
      checked(repo, "systemctl", ["--user", "try-restart", "nuko-catch-up.timer"]);
    });
  } else if (platform === "darwin") {
    const label = "com.nukonova.nuko.catch-up";
    const domain = `gui/${process.getuid!()}`;
    // A job someone unloaded stays unloaded; the installer loads it.
    if (run(repo, "launchctl", ["print", `${domain}/${label}`]).status === 0)
      placeLaunchAgent(NodePath.join(build, "scripts", "nuko"), label);
  }
}

function placeJobs(build: string) {
  refreshMaintenance(root, build, repo);
  const jobs = NodePath.join(build, "scripts", "nuko");
  const nightly = options.values["catch-up"];
  if (platform === "win32") {
    windowsTask("Install");
  } else if (platform === "linux") {
    const folder = systemdFolder();
    NodeFS.mkdirSync(folder, { recursive: true });
    const units = ["nuko.service", "nuko-update.service", "nuko-update.timer"];
    if (nightly) units.push("nuko-catch-up.service", "nuko-catch-up.timer");
    for (const unit of units)
      NodeFS.copyFileSync(NodePath.join(jobs, "systemd", unit), NodePath.join(folder, unit));
    checked(repo, "systemctl", ["--user", "daemon-reload"]);
    checked(repo, "systemctl", [
      "--user",
      "enable",
      "--now",
      "nuko.service",
      "nuko-update.timer",
      ...(nightly ? ["nuko-catch-up.timer"] : []),
    ]);
  } else {
    for (const label of [
      service,
      "com.nukonova.nuko.update",
      ...(nightly ? ["com.nukonova.nuko.catch-up"] : []),
    ])
      placeLaunchAgent(jobs, label);
  }
}

/** Refreshes the installed maintenance scripts and catch-up schedule from `build`. */
/** A reload applies `build`'s server unit settings, such as its oomd preference, to the running server. */
function refreshServerUnit(build: string, note: (message: string) => void) {
  if (platform !== "linux") return;
  try {
    refreshUserUnit(systemdFolder(), build, "nuko.service", () =>
      checked(repo, "systemctl", ["--user", "daemon-reload"]),
    );
  } catch (error) {
    note(`Could not refresh the server unit: ${error instanceof Error ? error.message : error}`);
  }
}

function refreshJobs(build: string, note: (message: string) => void) {
  const rules = NodePath.join(build, "scripts/nuko/acceptance.ts");
  if (NodeFS.existsSync(rules) && !NodeFS.readFileSync(rules, "utf8").includes("newestPassed"))
    note("Kept the installed maintenance scripts: this build's would install unchecked commits.");
  else refreshMaintenance(root, build, repo);
  refreshServerUnit(build, note);
  try {
    refreshCatchUpSchedule(build);
  } catch (error) {
    note(
      `Could not refresh the catch-up schedule: ${error instanceof Error ? error.message : error}`,
    );
  }
}

const stateFile = NodePath.join(root, "userdata", "server-runtime.json");
const switchFile = NodePath.join(root, "update", "switch.json");
type Switching = { kept: boolean; restoreUnconfirmed: boolean };
type Release = { at: string; clearCompleted: boolean };

async function restartOn(
  candidate: string,
  from: string | undefined,
  older: string | undefined,
  release: Release,
  step: (name: string) => void,
  switching: Switching,
) {
  const originalRuntime = NodeFS.existsSync(stateFile)
    ? runtimeIdentity(json<unknown>(stateFile))
    : undefined;
  const beforeRollback = new Set([originalRuntime]);
  if (from) atomicJson(switchFile, { from, to: candidate, older: older ?? null, release });
  pointLink(current, candidate);
  switching.kept = true;
  try {
    if (sandbox === undefined) {
      if (action === "install") placeJobs(candidate);
      activate(true);
      await ready(
        root,
        (state) => {
          if (state.port !== nukoPort) return false;
          const identity = runtimeIdentity(state);
          // Record candidates observed before the endpoint check, even if it is not ready.
          beforeRollback.add(identity);
          return identity !== undefined && identity !== originalRuntime;
        },
        { port: nukoPort },
      );
    }
  } catch (error) {
    if (from) {
      try {
        pointLink(current, from);
        switching.kept = false;
        NodeFS.rmSync(switchFile, { force: true });
        // A candidate may publish after its last poll. Snapshot the record before restarting
        // so an HTTP response from that generation cannot confirm the rollback.
        try {
          beforeRollback.add(runtimeIdentity(json<unknown>(stateFile)));
        } catch {
          // A missing or unreadable file must not prevent a rollback restart.
        }
        activate(true);
        await ready(
          root,
          (state) => {
            const identity = runtimeIdentity(state);
            return (
              state.port === nukoPort && identity !== undefined && !beforeRollback.has(identity)
            );
          },
          { port: nukoPort },
        );
      } catch {
        switching.restoreUnconfirmed = true;
        // This reason is copied into the maintenance notice. Do not attach command output.
        step("Restore the previous Nuko build");
        throw new Error("The update failed, and the previous build was not confirmed ready.");
      }
    } else {
      if (platform === "win32" && !sandbox) windowsTask("Remove");
      NodeFS.unlinkSync(current);
      switching.kept = false;
    }
    throw error;
  }
}

function settleSwitch(from: string | undefined, older: string | undefined, release: Release) {
  NodeFS.writeFileSync(releaseFile(root), `${release.at}\n`, { mode: 0o600 });
  if (release.clearCompleted)
    NodeFS.rmSync(NodePath.join(root, "update", "completed.json"), { force: true });
  if (from) pointLink(previous, from);
  if (older && older !== from && NodeFS.existsSync(older)) removeWorktree(repo, older);
  NodeFS.rmSync(switchFile, { force: true });
}

function cleanUpSwitch(candidate: string, switching: Switching, note: (message: string) => void) {
  const cleanup = (perform: () => void, failure: string) => {
    try {
      perform();
    } catch (error) {
      if (!switching.restoreUnconfirmed) throw error;
      // Keep the unconfirmed rollback as the outcome; this extra fault is local-only.
      try {
        note(failure);
      } catch {
        // A failed log write must not replace the rollback outcome either.
      }
    }
  };
  if (action === "update")
    cleanup(() => resumeLaunches(root), "Could not resume launches after the unconfirmed restore.");
  if (!switching.kept)
    cleanup(
      () => removeWorktree(repo, candidate),
      "Could not remove the candidate build after the unconfirmed restore.",
    );
}

async function finishInterruptedSwitch(
  step: (name: string) => void,
  note: (message: string) => void,
) {
  if (!NodeFS.existsSync(switchFile)) return;
  const { from, to, older, release } = json<{
    from: string;
    to: string;
    older: string | null;
    release: Release;
  }>(switchFile);
  const builds = NodePath.join(root, "builds");
  if ([from, to, older ?? NodePath.join(builds, "-")].some((b) => NodePath.dirname(b) !== builds))
    throw new Error("update/switch.json must name builds under the Nuko home.");
  const installed = existingBuild(root, "current");
  if (installed !== to) {
    if (NodeFS.existsSync(to)) removeWorktree(repo, to);
    NodeFS.rmSync(switchFile, { force: true });
    return;
  }
  step("Confirm Nuko started on the installed build");
  if (sandbox === undefined) {
    const switchedAt = NodeFS.lstatSync(current).mtimeMs;
    try {
      await ready(
        root,
        (state) => state.port === nukoPort && Date.parse(state.startedAt) >= switchedAt,
        { port: nukoPort },
      );
    } catch {
      note("The last update stopped before Nuko was confirmed ready on its build.");
      const switching = { kept: true, restoreUnconfirmed: false };
      try {
        await waitForIdle(root, step, {
          requested: () =>
            request !== undefined ||
            pinned !== undefined ||
            waitingRequestTarget(root) !== undefined,
          poll: () => {
            if (request !== undefined || pinned !== undefined) return;
            const waiting = waitingRequestTarget(root);
            if (waiting === undefined) return;
            note(`Giving way to the update request for ${waiting}.`);
            throw new Skip("An update request is waiting for this switch.");
          },
        });
        step("Restarting Nuko on the new build");
        await restartOn(to, from, older ?? undefined, release, step, switching);
      } finally {
        cleanUpSwitch(to, switching, note);
      }
    }
  }
  settleSwitch(from, older ?? undefined, release);
  note(`Confirmed the switch to ${NodePath.basename(to)} that the last update started.`);
}

if (platform !== "darwin" && platform !== "linux" && platform !== "win32")
  throw new Error("Nuko user services support macOS, Linux, and Windows.");
if (platform === "win32" && options.values["catch-up"])
  throw new Error("Use a macOS or Linux host for upstream catch-up.");
if (action === "update" && options.values["catch-up"])
  throw new Error("--catch-up is an install option.");

if (action === "install" && options.values["catch-up"]) {
  if (run(repo, "git", ["remote", "get-url", "upstream"]).status !== 0) {
    console.error(
      "Add the upstream remote with: git remote add upstream https://github.com/pingdotgg/t3code.git",
    );
    process.exit(1);
  }
  assertRemote(repo, "upstream", sandbox);
}
if (action === "install" && !dryRun) {
  NodeFS.mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    NodeFS.writeFileSync(
      NodePath.join(root, "service.env"),
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "service.env.example")),
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

if (platform === "win32" && !sandbox && !dryRun) loadWindowsServiceEnv(root);
let batched = false;
/** Set when a scheduled run gives way to the catch-up agent; like a batched run, not recorded. */
let deferred = false;

await job(
  root,
  "update",
  async ({ result, step, note, once, adopt }) => {
    // The updater that installed this build was the previous build's, which did not refresh the
    // server unit. Every run does it first, so it lands on the next scheduled run.
    const installed = existingBuild(root, "current");
    if (action === "update" && installed && !dryRun && !sandbox) refreshServerUnit(installed, note);
    // A wait from when build hosts were set must not carry over to when they are set again.
    if (buildHosts().length === 0 && !dryRun) stopWaitingForBuildHost(root);
    if (action === "update" && !dryRun) await finishInterruptedSwitch(step, note);
    step("Fetch Nuko main");
    assertRemote(repo, "origin", sandbox);
    gitFetch(repo, "--no-tags", "--prune", "origin", refspec("main"), acceptanceRefspec);
    if (action === "update" && !dryRun && !sandbox) {
      try {
        reportRedCatchUp(root, repo, result);
      } catch (error) {
        note(`Could not read GitHub's result for the last catch-up: ${String(error)}`);
      }
    }
    let tip = git(repo, "rev-parse", "origin/main");
    // The checks below also require it to follow the installed build and hold accepted upstream.
    if (
      pinned !== undefined &&
      run(repo, "git", ["merge-base", "--is-ancestor", pinned, tip]).status !== 0
    ) {
      throw new Error("--commit must name a commit in Nuko main.");
    }
    let commit = pinned ?? tip;
    result.commit = commit;
    if (request && commit !== target) throw new Skip("Nuko main changed. Check for updates again.");
    const active = existingBuild(root, "current");
    const older = existingBuild(root, "previous", undefined, true);
    if (action === "install" && active && !dryRun && !sandbox) {
      step("Install service and timers");
      placeJobs(repo);
      if (options.values["catch-up"]) await installCatchUpRoutine(repo, root);
      return;
    }
    if (action === "update" && !active && !dryRun) throw new Error("Install Nuko before updating.");
    if (action === "update" && active && git(active, "rev-parse", "HEAD") === commit) {
      if (!dryRun) {
        // An earlier commit installed on the way to the tip keeps the updater that continues there.
        if (commit === tip) {
          step("Refresh installed maintenance scripts");
          if (sandbox) refreshMaintenance(root, active, repo);
          else refreshJobs(active, note);
        }
      }
      // A --commit run that stopped after the switch left today's failed tip on record.
      if (pinned && commit !== tip && !dryRun)
        NodeFS.rmSync(NodePath.join(root, "update", "completed.json"), { force: true });
      note(pinned ? "That commit is already installed." : "Nuko main is already installed.");
      return;
    }
    if (
      action === "update" &&
      active &&
      run(repo, "git", ["merge-base", "--is-ancestor", git(active, "rev-parse", "HEAD"), commit])
        .status !== 0
    ) {
      throw new Error(
        pinned
          ? "--commit must name a commit after the installed build."
          : "Nuko main was rewritten. Inspect the installed build before updating.",
      );
    }
    let quietRun = false;
    if (action === "update" && !dryRun) {
      const gate = releaseWindow({
        last: lastRelease(root),
        now: new Date(),
        // Someone asked for this commit by name, like a tap on Update.
        requested: request !== undefined || pinned !== undefined,
      });
      if (gate.release === "later") {
        batched = true;
        const message = `batched: next release after ${easternTime(gate.due)}`;
        console.log(message);
        throw new Skip(message);
      }
      quietRun = gate.release === "quiet time";
    }
    if (action === "update" && request === undefined && !pinned && !sandbox) {
      step("Find the newest Nuko main whose checks passed");
      const passed = newestPassed(repo, active && git(active, "rev-parse", "HEAD"));
      if (passed.reason) note(passed.reason);
      if (passed.commit === undefined) {
        deferred = true;
        throw new Skip(passed.reason);
      }
      tip = commit = result.commit = passed.commit;
    }
    // A scheduled run gives way to the catch-up agent before it builds; a tap on Update does not.
    const scheduled = action === "update" && !dryRun && request === undefined && !pinned;
    const holdForCatchUp = () => {
      if (!scheduled) return;
      try {
        assertCatchUpAgentIdle(root);
      } catch (error) {
        if (error instanceof Skip) deferred = true;
        throw error;
      }
    };
    holdForCatchUp();
    step("Check accepted upstream history");
    const hasRemote = run(repo, "git", ["remote", "get-url", "upstream"]).status === 0;
    if (hasRemote) assertRemote(repo, "upstream", sandbox);
    if (sandbox && !hasRemote) throw new Error("Configure a sandbox upstream bare clone.");
    const tips = fetchUpstream(repo, hasRemote ? "upstream" : upstreamUrl);
    result.upstream = tips;
    verifyUpdate(repo, commit, tips, readAcceptance(repo, root).record?.upstream ?? firstAccepted);
    if (action === "update" && !request && !pinned) once(commit);
    const candidate = worktree(repo, NodePath.join(root, "builds"), commit);
    const switching = { kept: false, restoreUnconfirmed: false };
    try {
      const hosts = buildHosts();
      // An older updater installed this build's scripts without files it added; install them
      // before this run needs remote-build.ts.
      const missing = active && !sandbox && !dryRun ? missingMaintenanceFiles(root, active) : [];
      if (hosts.length > 0 && missing.length > 0) {
        note(`Installing maintenance files an older updater left out: ${missing.join(", ")}.`);
        refreshMaintenance(root, active!, repo);
      }
      if (hosts.length === 0) {
        step("Build server and web app");
        build(candidate);
      } else {
        // This machine runs Bots; another one builds, and this one checks and installs the copy.
        step("Copy the build from a build host");
        // Loaded only here: an updater installed without it still runs where no host is set.
        const { NoBuildHost, remoteBuild, waitForBuildHost } = await import("./remote-build.ts");
        const asked = new Date();
        try {
          remoteBuild({
            hosts,
            candidate,
            commit,
            origin: git(repo, "remote", "get-url", "origin"),
            active,
            note,
          });
        } catch (error) {
          if (!(error instanceof NoBuildHost)) {
            stopWaitingForBuildHost(root);
            throw error;
          }
          throw waitForBuildHost(root, error, asked);
        }
        stopWaitingForBuildHost(root);
      }
      if (NodeFS.existsSync(databasePath(root))) {
        step("Test migration on a copy of the database");
        // A failed update switches back to the installed build, so it must open the result too.
        await upgradeProbe(candidate, root, databasePath(root), active);
      } else if (action === "update" && !dryRun) {
        throw new Error("The installed database is missing.");
      }
      if (dryRun) {
        note("Dry run finished before switching builds, removing builds, or restarting Nuko.");
        return;
      }
      if (action === "update") {
        // The tested build restarts once the server continues every running thread. A thread it
        // would not continue holds the restart until the quiet time.
        // A tap on Update asks for main's tip; a --commit run neither takes it over nor yields.
        // Someone is waiting on it all the same, so it gives up after the same two hours.
        const watch = pinned
          ? { requested: () => true, poll: () => {} }
          : requestWatch(root, commit, process.ppid, {
              adopted: request !== undefined,
              adopt,
              note,
            });
        const moment = await waitForIdle(root, step, {
          requested: watch.requested,
          // An agent the catch-up started during the build holds the restart too, unless this
          // run took over a tap on Update.
          poll: () => {
            watch.poll();
            if (!watch.requested()) holdForCatchUp();
          },
          // The quiet-time run built after the quiet time; it must not wait for the next one.
          ...(quietRun ? { quietAt: new Date(0) } : {}),
        });
        if (moment === "requested")
          note("Restarting for Update while threads run; the server continues them.");
        if (moment === "resumable")
          note("Restarting while threads run; the server continues them.");
        if (moment === "quiet time")
          note("Restarting at the quiet time while threads run; the server continues what it can.");
      }
      // An earlier commit installed on the way to the tip is not a release. The next scheduled
      // run continues to the tip: it keeps the release time from before (a host without a
      // record reads the time `current` changed), and forgets a tip it failed to install today.
      const release = {
        at: (commit === tip ? new Date() : (lastRelease(root) ?? new Date(0))).toISOString(),
        clearCompleted: commit !== tip,
      };
      step("Restarting Nuko on the new build");
      await restartOn(candidate, active, older, release, step, switching);
      settleSwitch(active, older, release);
      if (action === "install" && options.values["catch-up"] && !sandbox)
        await installCatchUpRoutine(repo, root);
      if (action === "update" || sandbox) {
        // An earlier commit installed on the way to the tip can predate maintenance files this
        // updater uses; the updater that continues to the tip stays.
        if (commit !== tip) note("Kept the installed maintenance scripts for the run to the tip.");
        else {
          step("Refresh installed maintenance scripts");
          if (sandbox) refreshMaintenance(root, candidate, repo);
          else refreshJobs(candidate, note);
        }
      }
      note(`Active build ${commit}`);
    } finally {
      cleanUpSwitch(candidate, switching, note);
    }
  },
  {
    request,
    alertOnFailure: action === "update",
    // last.json keeps the last real outcome instead of a batched run every 10 minutes.
    record: (result) => !dryRun && !batched && !(deferred && result.status === "skipped"),
    ...(request && !sandbox
      ? {
          requeue: () => {
            if (returnRequest(root, process.ppid) !== "replaced") return;
            NodeFS.writeFileSync(
              NodePath.join(root, "update", `${request}.json`),
              JSON.stringify({
                status: "skipped",
                commit: null,
                step: null,
                reason: "A newer update request replaced this one.",
              }),
              { mode: 0o600 },
            );
          },
        }
      : {}),
  },
);
