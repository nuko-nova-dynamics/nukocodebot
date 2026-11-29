// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone entry point runs before dependencies are installed.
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
  assertIdle,
  assertRemote,
  atomicJson,
  build,
  checked,
  databasePath,
  existingBuild,
  git,
  job,
  loadWindowsServiceEnv,
  json,
  nukoPort,
  pointLink,
  ready,
  refspec,
  removeWorktree,
  run,
  worktree,
  upgradeProbe,
} from "./maintenance.ts";

const [action] = process.argv.splice(2, 1);
if (action !== "install" && action !== "update") throw new Error("Use install or update.");
const options = args();
const { root, repo, dryRun, sandbox } = options;
const current = NodePath.join(root, "current");
const previous = NodePath.join(root, "previous");
const service = "com.nukonova.nuko.server";
// oxlint-disable-next-line t3code/no-global-process-runtime -- This script runs before Effect dependencies are installed.
const platform = process.platform;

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

function placeJobs() {
  const maintenance = NodePath.join(root, "maintenance");
  NodeFS.mkdirSync(maintenance, { recursive: true, mode: 0o700 });
  const files = [
    "serve.sh",
    "runtime.sh",
    "nightly.sh",
    "update.sh",
    "service.ts",
    "maintenance.ts",
    "catch-up.ts",
    "merge.ts",
    "acceptance.ts",
    "install-routine.ts",
    "test-baseline.ts",
    "upstream-test-failures.json",
  ];
  if (platform === "win32")
    files.push(
      "windows-task.ps1",
      "windows-launch.ps1",
      "windows-serve.ts",
      "windows-shutdown.mjs",
    );
  for (const file of files)
    NodeFS.copyFileSync(NodePath.join(import.meta.dirname, file), NodePath.join(maintenance, file));
  NodeFS.copyFileSync(
    NodePath.join(repo, "package.json"),
    NodePath.join(maintenance, "package.json"),
  );
  atomicJson(NodePath.join(maintenance, "config.json"), { repo });
  const nightly = options.values["catch-up"];
  if (platform === "win32") {
    windowsTask("Install");
  } else if (platform === "linux") {
    const folder = NodePath.join(
      process.env.XDG_CONFIG_HOME ?? NodePath.join(NodeOS.homedir(), ".config"),
      "systemd/user",
    );
    NodeFS.mkdirSync(folder, { recursive: true });
    const units = ["nuko.service", "nuko-update.service", "nuko-update.timer"];
    if (nightly) units.push("nuko-catch-up.service", "nuko-catch-up.timer");
    for (const unit of units)
      NodeFS.copyFileSync(
        NodePath.join(import.meta.dirname, "systemd", unit),
        NodePath.join(folder, unit),
      );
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
    const folder = NodePath.join(NodeOS.homedir(), "Library/LaunchAgents");
    NodeFS.mkdirSync(folder, { recursive: true });
    const home = NodeOS.homedir()
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    const domain = `gui/${process.getuid!()}`;
    for (const label of [
      service,
      "com.nukonova.nuko.update",
      ...(nightly ? ["com.nukonova.nuko.catch-up"] : []),
    ]) {
      const file = `${label}.plist`;
      const target = NodePath.join(folder, file);
      const content = NodeFS.readFileSync(
        NodePath.join(import.meta.dirname, "launchd", file),
        "utf8",
      ).replaceAll("@HOME@", home);
      const refresh =
        label === "com.nukonova.nuko.catch-up" &&
        NodeFS.existsSync(target) &&
        NodeFS.readFileSync(target, "utf8") !== content;
      NodeFS.writeFileSync(target, content);
      if (refresh && run(repo, "launchctl", ["print", `${domain}/${label}`]).status === 0)
        checked(repo, "launchctl", ["bootout", `${domain}/${label}`]);
      if (run(repo, "launchctl", ["print", `${domain}/${label}`]).status !== 0) {
        checked(repo, "launchctl", ["bootstrap", domain, target]);
      }
    }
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

await job(
  root,
  "update",
  async ({ result, step, note, once }) => {
    step("Fetch Nuko main");
    assertRemote(repo, "origin", sandbox);
    git(repo, "fetch", "--no-tags", "--prune", "origin", refspec("main"), acceptanceRefspec);
    const commit = git(repo, "rev-parse", "origin/main");
    result.commit = commit;
    const active = existingBuild(root, "current");
    const older = existingBuild(root, "previous");
    if (action === "install" && active && !dryRun && !sandbox) {
      step("Install service and timers");
      placeJobs();
      if (options.values["catch-up"]) await installCatchUpRoutine(repo, root);
      return;
    }
    if (action === "update" && !active && !dryRun) throw new Error("Install Nuko before updating.");
    if (action === "update" && active && git(active, "rev-parse", "HEAD") === commit) {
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
    step("Check accepted upstream history");
    const hasRemote = run(repo, "git", ["remote", "get-url", "upstream"]).status === 0;
    if (hasRemote) assertRemote(repo, "upstream", sandbox);
    if (sandbox && !hasRemote) throw new Error("Configure a sandbox upstream bare clone.");
    const tips = fetchUpstream(repo, hasRemote ? "upstream" : upstreamUrl);
    result.upstream = tips;
    verifyUpdate(repo, commit, tips, readAcceptance(repo, root).record?.upstream ?? firstAccepted);
    if (action === "update") once(commit);
    step("Check for running threads");
    if (action === "update") assertIdle(root, dryRun);
    const candidate = worktree(repo, NodePath.join(root, "builds"), commit);
    let keep = false;
    try {
      step("Build server and web app");
      build(candidate);
      if (NodeFS.existsSync(databasePath(root))) {
        step("Test migration on a copy of the database");
        await upgradeProbe(candidate, root, databasePath(root));
      } else if (action === "update" && !dryRun) {
        throw new Error("The installed database is missing.");
      }
      if (dryRun) {
        note("Dry run finished before switching builds, removing builds, or restarting Nuko.");
        return;
      }
      step("Switch Nuko build");
      if (action === "update") assertIdle(root, false);
      const stateFile = NodePath.join(root, "userdata", "server-runtime.json");
      const startedAt = NodeFS.existsSync(stateFile)
        ? json<{ startedAt: string }>(stateFile).startedAt
        : null;
      pointLink(current, candidate);
      keep = true;
      try {
        if (sandbox === undefined) {
          const waitForServer = () =>
            ready(root, (state) => state.port === nukoPort && state.startedAt !== startedAt);
          if (action === "install") placeJobs();
          else activate(true);
          await waitForServer();
        }
      } catch (error) {
        if (active) pointLink(current, active);
        else {
          if (platform === "win32" && !sandbox) windowsTask("Remove");
          NodeFS.unlinkSync(current);
        }
        keep = false;
        if (active) {
          activate(true);
          await ready(root, (state) => state.port === nukoPort && state.startedAt !== startedAt);
        }
        throw error;
      }
      if (active) pointLink(previous, active);
      if (older && older !== active) removeWorktree(repo, older);
      if (action === "install" && options.values["catch-up"] && !sandbox)
        await installCatchUpRoutine(repo, root);
      note(`Active build ${commit}`);
    } finally {
      if (!keep) removeWorktree(repo, candidate);
    }
  },
  { alertOnFailure: action === "update", record: () => !dryRun },
);
