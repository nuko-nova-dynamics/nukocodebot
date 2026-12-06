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
  // nuko: a build that renamed recorded migrations is not rolled back; see below.
  "renamed-migrations",
  "renamed-migrations-no-disk",
]) {
  NodeTest.test(`rollback waits for its own runtime with candidate metadata ${mode}`, async (t) => {
    const restoreUnready = mode === "restore-not-ready" || mode.startsWith("restore-unready-");
    // nuko: every other mode is an update that keeps recorded migrations, and must roll back
    // exactly as before: it takes no backup, and its restarts and results are unchanged.
    const renamed = mode.startsWith("renamed-migrations");
    const noDisk = mode === "renamed-migrations-no-disk";
    const noDiskFailure = new Error("fixture: not enough free disk for the backup");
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
    const backupPath = NodePath.join(root, "userdata", "statev2.pre-update-bbbbbbbbbbbb.sqlite");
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
        run: () => ({ status: 0 }),
        job: restoreFailed
          ? maintenance.job
          : (_root, _name, perform) => perform({ result: {}, step: noop, note: noop, once: noop }),
        worktree: () => NodePath.join(root, "builds", candidate),
        databasePath: () => database,
        build: noop,
        upgradeProbe: async () => ({ rewritesHistory: renamed }),
        backupDatabase: async (_root, label) => {
          NodeAssert.equal(renamed, true, "an update that keeps its migrations takes no backup");
          NodeAssert.equal(label, candidate.slice(0, 12));
          NodeAssert.equal(restarts, 0);
          if (noDisk) throw noDiskFailure;
          return backupPath;
        },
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
        checked: () => {
          restarts++;
          NodeAssert.equal(currentBuild(), restarts === 1 ? candidate : original);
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
    if (renamed) {
      if (noDisk) {
        // Nothing switched or restarted: the update stops before touching the installed build.
        await NodeAssert.rejects(
          import(`../service.ts?candidate-metadata=${mode}`),
          (error) => error === noDiskFailure,
        );
        NodeAssert.equal(currentBuild(), original);
        NodeAssert.equal(restarts, 0);
        NodeAssert.equal(removalAttempts, 1);
      } else {
        // The candidate stays installed; the old build is never started on the renamed ledger.
        await NodeAssert.rejects(
          import(`../service.ts?candidate-metadata=${mode}`),
          (error) =>
            error.message.includes("did not become ready") && error.message.includes(backupPath),
        );
        NodeAssert.equal(currentBuild(), candidate);
        NodeAssert.equal(restarts, 1);
        NodeAssert.equal(removalAttempts, 0);
      }
      NodeAssert.equal(resumeAttempts, 1);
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
  });
}
