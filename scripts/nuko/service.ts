// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off - Standalone entry point runs before dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  acceptanceRefspec,
  fetchUpstream,
  firstAccepted,
  readAcceptance,
  upstreamUrl,
  verifyUpdate,
} from "./acceptance.ts";
import { installCatchUpRoutine } from "./install-routine.ts";
import {
  args,
  Skip,
  assertRemote,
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
  removeDatabaseSnapshot,
  removeWorktree,
  restoreDatabase,
  resumeLaunches,
  returnRequest,
  run,
  requestWatch,
  snapshotDatabase,
  worktree,
  upgradeProbe,
  waitForIdle,
} from "./maintenance.ts";

const [action] = process.argv.splice(2, 1);
if (action !== "install" && action !== "update") throw new Error("Use install or update.");
const options = args();
const { root, repo, dryRun, sandbox } = options;
const { request, target } = options.values;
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
const current = NodePath.join(root, "current");
const previous = NodePath.join(root, "previous");
const service = "com.nukonova.nuko.server";
/** Written while an update has stopped Nuko, so a run that dies before starting it again is finished by the next. */
const activationPending = (home: string) => NodePath.join(home, "update", "activation-pending");
/** `rollback` names the copy a rollback still has to put back before the old build starts. */
type PendingActivation =
  | { readonly phase: "update" }
  | { readonly phase: "rollback"; readonly snapshot: string };
function markPending(home: string, pending: PendingActivation) {
  NodeFS.mkdirSync(NodePath.dirname(activationPending(home)), { recursive: true });
  NodeFS.writeFileSync(activationPending(home), `${JSON.stringify(pending)}\n`, { mode: 0o600 });
}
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

function windowsTask(action: "Install" | "Restart" | "Stop" | "Remove") {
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
    // A server `stopServer` unloaded is loaded again, and its RunAtLoad starts it; a kickstart
    // -k now would kill that fresh start. A job someone else unloaded stays unloaded.
    if (unloadedServer) {
      checked(repo, "launchctl", [
        "bootstrap",
        domain,
        NodePath.join(launchAgents(), `${service}.plist`),
      ]);
      unloadedServer = false;
      return;
    }
    checked(repo, "launchctl", ["kickstart", ...(restart ? ["-k"] : []), `${domain}/${service}`]);
  }
}

let unloadedServer = false;

/** Stops the server without starting another, so nothing writes while its database is copied. */
function stopServer() {
  if (platform === "win32") {
    windowsTask("Stop");
    return;
  }
  if (platform === "linux") {
    checked(repo, "systemctl", ["--user", "stop", "nuko.service"]);
    return;
  }
  // launchd would start a server that exits on SIGTERM with a failure again; unload it instead.
  const domain = `gui/${process.getuid!()}`;
  const loaded = () => run(repo, "launchctl", ["print", `${domain}/${service}`]).status === 0;
  if (!loaded()) return;
  checked(repo, "launchctl", ["bootout", `${domain}/${service}`]);
  unloadedServer = true;
  for (let i = 0; i < 30 && loaded(); i++) run(repo, "sleep", ["1"]);
  if (loaded()) throw new Error("launchd did not stop the Nuko server.");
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
  const jobs = NodePath.join(build, "scripts", "nuko");
  if (platform === "linux") {
    const timer = NodePath.join(systemdFolder(), "nuko-catch-up.timer");
    if (!NodeFS.existsSync(timer)) return;
    const previous = NodeFS.readFileSync(timer, "utf8");
    const next = NodeFS.readFileSync(NodePath.join(jobs, "systemd", "nuko-catch-up.timer"), "utf8");
    if (previous === next) return;
    NodeFS.writeFileSync(timer, next);
    try {
      checked(repo, "systemctl", ["--user", "daemon-reload"]);
      // A timer someone stopped stays stopped.
      checked(repo, "systemctl", ["--user", "try-restart", "nuko-catch-up.timer"]);
    } catch (error) {
      // The old file makes the next update try again.
      NodeFS.writeFileSync(timer, previous);
      throw error;
    }
  } else if (platform === "darwin") {
    const label = "com.nukonova.nuko.catch-up";
    const domain = `gui/${process.getuid!()}`;
    // A job someone unloaded stays unloaded; the installer loads it.
    if (run(repo, "launchctl", ["print", `${domain}/${label}`]).status === 0)
      placeLaunchAgent(jobs, label);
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
function refreshJobs(build: string, note: (message: string) => void) {
  refreshMaintenance(root, build, repo);
  try {
    refreshCatchUpSchedule(build);
  } catch (error) {
    note(
      `Could not refresh the catch-up schedule: ${error instanceof Error ? error.message : error}`,
    );
  }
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

await job(
  root,
  "update",
  async ({ result, step, note, once, adopt }) => {
    // An update that died with Nuko stopped left it stopped; finish that first, before anything
    // here (a fetch, a moved request, the release window) can end this run early.
    if (
      action === "update" &&
      !dryRun &&
      !sandbox &&
      NodeFS.existsSync(activationPending(root)) &&
      existingBuild(root, "current")
    ) {
      const pending = json<PendingActivation>(activationPending(root));
      if (pending.phase === "rollback") {
        step("Restore the database from before the update");
        stopServer();
        await restoreDatabase(root, pending.snapshot);
      }
      step("Start Nuko after an interrupted update");
      // On macOS that update had unloaded the server job.
      if (platform === "darwin")
        unloadedServer =
          run(repo, "launchctl", ["print", `gui/${process.getuid!()}/${service}`]).status !== 0;
      activate(true);
      NodeFS.rmSync(activationPending(root), { force: true });
    }
    step("Fetch Nuko main");
    assertRemote(repo, "origin", sandbox);
    gitFetch(repo, "--no-tags", "--prune", "origin", refspec("main"), acceptanceRefspec);
    const commit = git(repo, "rev-parse", "origin/main");
    result.commit = commit;
    if (request && commit !== target) throw new Skip("Nuko main changed. Check for updates again.");
    const active = existingBuild(root, "current");
    const older = existingBuild(root, "previous");
    if (action === "install" && active && !dryRun && !sandbox) {
      step("Install service and timers");
      placeJobs(repo);
      if (options.values["catch-up"]) await installCatchUpRoutine(repo, root);
      return;
    }
    if (action === "update" && !active && !dryRun) throw new Error("Install Nuko before updating.");
    if (action === "update" && active && git(active, "rev-parse", "HEAD") === commit) {
      if (!dryRun) {
        step("Refresh installed maintenance scripts");
        if (sandbox) refreshMaintenance(root, active, repo);
        else refreshJobs(active, note);
      }
      note("Nuko main is already installed.");
      return;
    }
    if (
      action === "update" &&
      active &&
      run(repo, "git", ["merge-base", "--is-ancestor", git(active, "rev-parse", "HEAD"), commit])
        .status !== 0
    ) {
      throw new Error("Nuko main was rewritten. Inspect the installed build before updating.");
    }
    let quietRun = false;
    if (action === "update" && !dryRun) {
      const gate = releaseWindow({
        last: lastRelease(root),
        now: new Date(),
        requested: request !== undefined,
      });
      if (gate.release === "later") {
        batched = true;
        const message = `batched: next release after ${easternTime(gate.due)}`;
        console.log(message);
        throw new Skip(message);
      }
      quietRun = gate.release === "quiet time";
    }
    step("Check accepted upstream history");
    const hasRemote = run(repo, "git", ["remote", "get-url", "upstream"]).status === 0;
    if (hasRemote) assertRemote(repo, "upstream", sandbox);
    if (sandbox && !hasRemote) throw new Error("Configure a sandbox upstream bare clone.");
    const tips = fetchUpstream(repo, hasRemote ? "upstream" : upstreamUrl);
    result.upstream = tips;
    verifyUpdate(repo, commit, tips, readAcceptance(repo, root).record?.upstream ?? firstAccepted);
    if (action === "update" && !request) once(commit);
    const candidate = worktree(repo, NodePath.join(root, "builds"), commit);
    let keep = false;
    let restoreUnconfirmed = false;
    try {
      step("Build server and web app");
      build(candidate);
      let rewritesHistory = false;
      if (NodeFS.existsSync(databasePath(root))) {
        step("Test migration on a copy of the database");
        rewritesHistory =
          (await upgradeProbe(candidate, root, databasePath(root)))?.rewritesHistory === true;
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
        const moment = await waitForIdle(root, step, {
          ...requestWatch(root, commit, process.ppid, {
            adopted: request !== undefined,
            adopt,
            note,
          }),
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
      step("Restarting Nuko on the new build");
      const stateFile = NodePath.join(root, "userdata", "server-runtime.json");
      const originalRuntime = NodeFS.existsSync(stateFile)
        ? runtimeIdentity(json<unknown>(stateFile))
        : undefined;
      const beforeRollback = new Set([originalRuntime]);
      // The previous build refuses a database whose recorded migrations the candidate renamed, so
      // a rollback puts back the database as it was. Both copies are made with the server stopped,
      // or a write between the copy and the restart would be lost.
      let snapshot: string | undefined;
      const stopsFirst = rewritesHistory && active !== undefined && sandbox === undefined;
      try {
        if (stopsFirst) {
          step("Stop Nuko to copy its database");
          markPending(root, { phase: "update" });
          stopServer();
          snapshot = await snapshotDatabase(root);
        }
        pointLink(current, candidate);
      } catch (error) {
        // Nothing switched yet: start the installed build again before reporting the failure.
        if (stopsFirst) {
          activate(true);
          NodeFS.rmSync(activationPending(root), { force: true });
        }
        throw error;
      }
      keep = true;
      try {
        if (sandbox === undefined) {
          if (action === "install") placeJobs(candidate);
          else activate(true);
          NodeFS.rmSync(activationPending(root), { force: true });
          await ready(root, (state) => {
            if (state.port !== nukoPort) return false;
            const identity = runtimeIdentity(state);
            // Record candidates observed before the endpoint check, even if it is not ready.
            beforeRollback.add(identity);
            return identity !== undefined && identity !== originalRuntime;
          });
        }
      } catch (error) {
        if (active) {
          try {
            // Marked before the pointer moves back: a run that dies anywhere from here restores first.
            if (snapshot !== undefined) markPending(root, { phase: "rollback", snapshot });
            pointLink(current, active);
            keep = false;
            if (snapshot !== undefined) {
              step("Restore the database from before the update");
              stopServer();
              await restoreDatabase(root, snapshot);
            }
            // A candidate may publish after its last poll. Snapshot the record before restarting
            // so an HTTP response from that generation cannot confirm the rollback.
            try {
              beforeRollback.add(runtimeIdentity(json<unknown>(stateFile)));
            } catch {
              // A missing or unreadable file must not prevent a rollback restart.
            }
            activate(true);
            NodeFS.rmSync(activationPending(root), { force: true });
            await ready(root, (state) => {
              const identity = runtimeIdentity(state);
              return (
                state.port === nukoPort && identity !== undefined && !beforeRollback.has(identity)
              );
            });
          } catch {
            restoreUnconfirmed = true;
            // This reason is copied into the maintenance notice. Do not attach command output.
            step("Restore the previous Nuko build");
            throw new Error("The update failed, and the previous build was not confirmed ready.");
          }
        } else {
          if (platform === "win32" && !sandbox) windowsTask("Remove");
          NodeFS.unlinkSync(current);
          keep = false;
        }
        throw error;
      }
      NodeFS.writeFileSync(releaseFile(root), `${new Date().toISOString()}\n`, { mode: 0o600 });
      if (snapshot !== undefined) removeDatabaseSnapshot(root);
      if (active) pointLink(previous, active);
      if (older && older !== active) removeWorktree(repo, older);
      if (action === "install" && options.values["catch-up"] && !sandbox)
        await installCatchUpRoutine(repo, root);
      if (action === "update" || sandbox) {
        step("Refresh installed maintenance scripts");
        if (sandbox) refreshMaintenance(root, candidate, repo);
        else refreshJobs(candidate, note);
      }
      note(`Active build ${commit}`);
    } finally {
      const cleanup = (perform: () => void, failure: string) => {
        try {
          perform();
        } catch (error) {
          if (!restoreUnconfirmed) throw error;
          // Keep the unconfirmed rollback as the outcome; this extra fault is local-only.
          try {
            note(failure);
          } catch {
            // A failed log write must not replace the rollback outcome either.
          }
        }
      };
      if (action === "update")
        cleanup(
          () => resumeLaunches(root),
          "Could not resume launches after the unconfirmed restore.",
        );
      if (!keep)
        cleanup(
          () => removeWorktree(repo, candidate),
          "Could not remove the candidate build after the unconfirmed restore.",
        );
    }
  },
  {
    request,
    alertOnFailure: action === "update",
    // last.json keeps the last real outcome instead of a batched run every 10 minutes.
    record: () => !dryRun && !batched,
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
