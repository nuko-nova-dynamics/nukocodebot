// Real updater rollback branch + readiness poller; no service, network, git or build subprocess.
// node --experimental-test-module-mocks --test scripts/nuko/acceptance/rollbackReadinessProof.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as maintenance from "../maintenance.ts";

const original = "a".repeat(40);
const candidate = "b".repeat(40);
const noop = () => {};

for (const mode of [
  "unpublished",
  "published",
  "observed-then-unreadable",
  "same-millisecond",
  "restore-not-ready",
  "restore-restart-fails",
  "restore-unready-cleanup-fails",
  "restore-unready-resume-fails",
  "restored-with-cleanup-failure",
  "rewrites-history",
  "rewrites-history-copy-fails",
  "interrupted-update",
]) {
  NodeTest.test(`rollback waits for its own runtime with candidate metadata ${mode}`, async (t) => {
    const restoreUnready = mode === "restore-not-ready" || mode.startsWith("restore-unready-");
    const restoreFailed = restoreUnready || mode === "restore-restart-fails";
    const removalFails =
      mode === "restore-unready-cleanup-fails" || mode === "restored-with-cleanup-failure";
    const resumeFails = mode === "restore-unready-resume-fails";
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-rollback-readiness-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    NodeFS.mkdirSync(NodePath.join(root, "userdata"));
    for (const sha of [original, candidate])
      NodeFS.mkdirSync(NodePath.join(root, "builds", sha), { recursive: true });
    const current = NodePath.join(root, "current");
    const stateFile = NodePath.join(root, "userdata", "server-runtime.json");
    const database = NodePath.join(root, "userdata", "fixture.db");
    NodeFS.writeFileSync(database, "");
    const writeRuntime = (generation) =>
      maintenance.atomicJson(stateFile, {
        pid: 7000 + generation,
        port: maintenance.nukoPort,
        startedAt: new Date(
          (mode === "same-millisecond" && generation === 3 ? 2 : generation) * 1_000,
        ).toISOString(),
      });
    const currentBuild = () => NodePath.basename(maintenance.existingBuild(root, "current", true));
    maintenance.pointLink(current, NodePath.join(root, "builds", original), true);
    writeRuntime(1);
    const candidateFailure = new Error("fixture: candidate did not become ready");
    const fixtureOutput = "fixture-subprocess-output-not-for-the-result";
    const restoreFailure = new Error(fixtureOutput, { cause: { commandLog: fixtureOutput } });
    const cleanupOutput = "fixture-cleanup-output-not-for-the-result";
    const cleanupFailure = new Error(cleanupOutput, { cause: { commandLog: cleanupOutput } });
    const seen = [];
    let restarts = 0;
    let removalAttempts = 0;
    let resumeAttempts = 0;
    // A candidate that renamed recorded migrations: the database is copied and put back stopped.
    const rewritesHistory = mode.startsWith("rewrites-history");
    const copyFails = mode === "rewrites-history-copy-fails";
    const copyFailure = new Error("fixture: the database copy failed");
    const events = [];
    // A previous update died with Nuko stopped; this run starts it before anything else.
    const interrupted = mode === "interrupted-update";
    const pending = NodePath.join(root, "update", "activation-pending");
    let recovered = !interrupted;
    // launchd answers `print` for a loaded job only.
    let unloaded = false;

    // All side-effecting imports fail closed unless explicitly replaced with a local fixture.
    const blocked = (name) => () => {
      throw new Error(`unexpected maintenance call: ${name}`);
    };
    const standIns = Object.fromEntries(
      Object.keys(maintenance).map((name) => [name, blocked(name)]),
    );
    t.mock.module(new URL("../maintenance.ts", import.meta.url), {
      exports: {
        ...standIns,
        args: () => ({ root, repo: root, values: {}, dryRun: false }),
        nukoPort: maintenance.nukoPort,
        json: maintenance.json,
        releaseFile: maintenance.releaseFile,
        releaseWindow: maintenance.releaseWindow,
        // The fixture's fresh `current` link would otherwise read as a release moments ago.
        lastRelease: () => undefined,
        existingBuild: (folder, name) => maintenance.existingBuild(folder, name, true),
        pointLink: (file, target) => maintenance.pointLink(file, target, true),
        assertRemote: noop,
        gitFetch: noop,
        refspec: noop,
        git: (folder) => (folder === root ? candidate : NodePath.basename(folder)),
        run: (_cwd, command, commandArgs) => ({
          status: command === "launchctl" && commandArgs?.[0] === "print" && unloaded ? 1 : 0,
        }),
        job: restoreFailed
          ? maintenance.job
          : (_root, _name, perform) => perform({ result: {}, step: noop, note: noop, once: noop }),
        worktree: () => NodePath.join(root, "builds", candidate),
        databasePath: () => database,
        build: noop,
        upgradeProbe: async () => (rewritesHistory ? { rewritesHistory: true } : undefined),
        snapshotDatabase: async () => {
          events.push("snapshot");
          if (copyFails) throw copyFailure;
          return NodePath.join(root, "userdata", "snapshot.sqlite");
        },
        restoreDatabase: async () => void events.push("restore"),
        removeDatabaseSnapshot: blocked("removeDatabaseSnapshot"),
        waitForIdle: noop,
        requestWatch: noop,
        loadWindowsServiceEnv: noop,
        resumeLaunches: () => {
          resumeAttempts++;
          if (resumeFails) throw cleanupFailure;
        },
        removeWorktree: (_checkout, target) => {
          NodeAssert.equal(NodePath.basename(target), candidate);
          removalAttempts++;
          if (removalFails) throw cleanupFailure;
        },
        checked: (_cwd, _command, commandArgs = []) => {
          // systemd's stop, Windows' Stop task action, or unloading the launchd job.
          if (["stop", "Stop", "bootout"].some((verb) => commandArgs.includes(verb))) {
            if (commandArgs.includes("bootout")) unloaded = true;
            events.push("stop");
            return;
          }
          if (commandArgs.includes("bootstrap")) unloaded = false;
          if (!recovered) {
            recovered = true;
            NodeAssert.equal(currentBuild(), original);
            events.push("recover original");
            return;
          }
          events.push(`restart ${currentBuild() === candidate ? "candidate" : "original"}`);
          restarts++;
          NodeAssert.equal(currentBuild(), restarts === 1 && !copyFails ? candidate : original);
          if (restarts === 1 && mode !== "unpublished") writeRuntime(2);
          if (restarts === 2 && mode === "observed-then-unreadable") writeRuntime(2);
          if (restarts === 2 && restoreUnready) writeRuntime(3);
          if (restarts === 2 && mode === "restore-restart-fails") throw restoreFailure;
        },
        ready: async (folder, accepts) => {
          if (restarts === 1) {
            if (mode === "observed-then-unreadable") {
              // The candidate was seen by a poll, but lost or unreadable at rollback.
              NodeAssert.equal(accepts(maintenance.json(stateFile)), true);
              NodeFS.writeFileSync(stateFile, "{unreadable");
            }
            throw candidateFailure;
          }
          NodeAssert.equal(restarts, 2);
          if (restoreUnready) return maintenance.ready(folder, accepts, undefined, 200);
          // Drive the real poller deterministically: C's runtime metadata only becomes visible
          // on the following poll. A/B metadata can still exist when the HTTP endpoint is OK.
          return maintenance.ready(
            folder,
            (runtime) => {
              const accepted = accepts(runtime);
              seen.push([runtime.pid, accepted]);
              if (seen.length === 1) writeRuntime(3);
              return accepted;
            },
            undefined,
            2_000,
          );
        },
      },
    });
    t.mock.module(new URL("../acceptance.ts", import.meta.url), {
      exports: {
        acceptanceRefspec: "",
        firstAccepted: {},
        upstreamUrl: "",
        fetchUpstream: noop,
        readAcceptance: () => ({}),
        verifyUpdate: noop,
      },
    });
    t.mock.module(new URL("../install-routine.ts", import.meta.url), {
      exports: { installCatchUpRoutine: blocked("install") },
    });
    let probes = 0;
    t.mock.method(globalThis, "fetch", async (url) => {
      NodeAssert.equal(url, `http://127.0.0.1:${maintenance.nukoPort}/.well-known/t3/environment`);
      probes++;
      return new Response(null, { status: restoreUnready ? 503 : 200 });
    });
    const argv = process.argv;
    t.after(() => {
      process.argv = argv;
    });
    process.argv = [argv[0], argv[1], "update"];
    if (interrupted) {
      NodeFS.mkdirSync(NodePath.dirname(pending), { recursive: true });
      NodeFS.writeFileSync(pending, JSON.stringify({ phase: "update" }));
    }
    if (restoreFailed) {
      const exitCode = process.exitCode;
      t.after(() => {
        process.exitCode = exitCode;
      });
      await import(`../service.ts?candidate-metadata=${mode}`);
      NodeAssert.equal(process.exitCode, 1);
      NodeAssert.equal(currentBuild(), original);
      NodeAssert.equal(restarts, 2);
      NodeAssert.equal(probes, restoreUnready ? 1 : 0);
      const result = maintenance.json(NodePath.join(root, "update", "last.json"));
      const failure = maintenance.json(
        NodePath.join(root, "maintenance-failures", `${result.id}.json`),
      );
      NodeAssert.equal(result.status, "failed");
      NodeAssert.deepEqual(failure, { ...result, kind: "update" });
      NodeAssert.deepEqual(
        { step: result.step, reason: result.reason },
        {
          step: "Restore the previous Nuko build",
          reason: "The update failed, and the previous build was not confirmed ready.",
        },
      );
      const log = NodeFS.readFileSync(result.logPath, "utf-8");
      NodeAssert.doesNotMatch(log, /fixture-(?:subprocess|cleanup)-output/);
      if (removalFails)
        NodeAssert.match(
          log,
          /Could not remove the candidate build after the unconfirmed restore\./,
        );
      if (resumeFails)
        NodeAssert.match(log, /Could not resume launches after the unconfirmed restore\./);
      NodeAssert.equal(resumeAttempts, 1);
      NodeAssert.equal(removalAttempts, 1);
      return;
    }
    if (copyFails) {
      // The candidate never ran: the installed build starts again and the copy's error is reported.
      await NodeAssert.rejects(
        import(`../service.ts?candidate-metadata=${mode}`),
        (error) => error === copyFailure,
      );
      NodeAssert.equal(currentBuild(), original);
      NodeAssert.deepEqual(events, ["stop", "snapshot", "restart original"]);
      return;
    }
    await NodeAssert.rejects(
      import(`../service.ts?candidate-metadata=${mode}`),
      (error) => error === (removalFails ? cleanupFailure : candidateFailure),
    );
    NodeAssert.equal(currentBuild(), original);
    NodeAssert.equal(restarts, 2);
    NodeAssert.equal(probes, 1);
    NodeAssert.equal(resumeAttempts, 1);
    NodeAssert.equal(removalAttempts, 1);
    NodeAssert.deepEqual(seen, [
      [mode === "unpublished" ? 7001 : 7002, false],
      [7003, true],
    ]);
    NodeAssert.deepEqual(
      events,
      rewritesHistory
        ? ["stop", "snapshot", "restart candidate", "stop", "restore", "restart original"]
        : [...(interrupted ? ["recover original"] : []), "restart candidate", "restart original"],
    );
    NodeAssert.equal(NodeFS.existsSync(pending), false);
  });
}

// An update that died with Nuko stopped: the next run finishes it before a fetch, a moved request
// or the release window can end that run early.
for (const phase of ["update", "rollback"]) {
  NodeTest.test(`a run after an update died in its ${phase} starts Nuko first`, async (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-interrupted-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    NodeFS.mkdirSync(NodePath.join(root, "userdata"));
    for (const sha of [original, candidate])
      NodeFS.mkdirSync(NodePath.join(root, "builds", sha), { recursive: true });
    const current = NodePath.join(root, "current");
    // An update phase died after switching to the candidate; a rollback after switching back.
    const crashedOn = phase === "update" ? candidate : original;
    maintenance.pointLink(current, NodePath.join(root, "builds", crashedOn), true);
    const snapshot = NodePath.join(root, "userdata", "snapshot.sqlite");
    const pending = NodePath.join(root, "update", "activation-pending");
    NodeFS.mkdirSync(NodePath.dirname(pending), { recursive: true });
    NodeFS.writeFileSync(
      pending,
      JSON.stringify(phase === "update" ? { phase } : { phase, snapshot }),
    );
    const events = [];
    // The dead run had unloaded the launchd job, so `print` fails until it is loaded again.
    let unloaded = true;
    let usedLaunchd = false;
    const blocked = (name) => () => {
      throw new Error(`unexpected maintenance call: ${name}`);
    };
    const standIns = Object.fromEntries(
      Object.keys(maintenance).map((name) => [name, blocked(name)]),
    );
    const moved = new maintenance.Skip("fixture: the request's target moved");
    t.mock.module(new URL("../maintenance.ts", import.meta.url), {
      exports: {
        ...standIns,
        Skip: maintenance.Skip,
        args: () => ({
          root,
          repo: root,
          values: { request: "nuko-00000000-0000-4000-8000-000000000001", target: "c".repeat(40) },
          dryRun: false,
        }),
        nukoPort: maintenance.nukoPort,
        json: maintenance.json,
        existingBuild: (folder, name) => maintenance.existingBuild(folder, name, true),
        loadWindowsServiceEnv: noop,
        job: (_root, _name, perform) =>
          perform({ result: {}, step: noop, note: noop, once: noop, adopt: noop }),
        restoreDatabase: async (_root, copy) =>
          void events.push(`restore ${NodePath.basename(copy)}`),
        run: (_cwd, command, commandArgs) => ({
          status: command === "launchctl" && commandArgs?.[0] === "print" && unloaded ? 1 : 0,
        }),
        checked: (_cwd, command, commandArgs = []) => {
          if (command === "launchctl") usedLaunchd = true;
          if (["stop", "Stop", "bootout"].some((verb) => commandArgs.includes(verb))) {
            events.push("stop");
            return;
          }
          if (commandArgs.includes("bootstrap")) unloaded = false;
          events.push(
            `start ${NodePath.basename(maintenance.existingBuild(root, "current", true))}`,
          );
        },
        assertRemote: noop,
        gitFetch: noop,
        refspec: noop,
        // origin/main is not the request's target, so the run ends right after recovery.
        git: () => {
          throw moved;
        },
      },
    });
    t.mock.module(new URL("../acceptance.ts", import.meta.url), {
      exports: {
        acceptanceRefspec: "",
        firstAccepted: {},
        upstreamUrl: "",
        fetchUpstream: blocked("fetchUpstream"),
        readAcceptance: blocked("readAcceptance"),
        verifyUpdate: blocked("verifyUpdate"),
      },
    });
    t.mock.module(new URL("../install-routine.ts", import.meta.url), {
      exports: { installCatchUpRoutine: blocked("install") },
    });
    const argv = process.argv;
    t.after(() => {
      process.argv = argv;
    });
    process.argv = [argv[0], argv[1], "update"];
    await NodeAssert.rejects(
      import(`../service.ts?interrupted=${phase}`),
      (error) => error === moved,
    );
    // launchd has nothing to stop for a job the dead run already unloaded.
    NodeAssert.deepEqual(
      events.filter((event) => event !== "stop"),
      phase === "update"
        ? [`start ${candidate}`]
        : ["restore snapshot.sqlite", `start ${original}`],
    );
    NodeAssert.equal(NodeFS.existsSync(pending), false);
    // A job the dead run unloaded is loaded again; systemd and Windows never unload it.
    if (usedLaunchd) NodeAssert.equal(unloaded, false);
  });
}
