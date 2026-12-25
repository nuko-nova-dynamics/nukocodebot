// Real updater rollback branch + readiness poller; no service, network, git or build subprocess.
// node --experimental-test-module-mocks --test scripts/nuko/acceptance/rollbackReadinessProof.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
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
]) {
  NodeTest.test(`rollback waits for its own runtime with candidate metadata ${mode}`, async (t) => {
    const restoreUnready = mode === "restore-not-ready" || mode.startsWith("restore-unready-");
    const restoreFailed = restoreUnready || mode === "restore-restart-fails";
    const removalFails =
      mode === "restore-unready-cleanup-fails" || mode === "restored-with-cleanup-failure";
    const resumeFails = mode === "restore-unready-resume-fails";
    // realpath: macOS tmpdir is a symlink, and existingBuild compares resolved paths.
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-rollback-readiness-")),
    );
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    NodeFS.mkdirSync(NodePath.join(root, "userdata"));
    NodeFS.mkdirSync(NodePath.join(root, "update"));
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
        atomicJson: maintenance.atomicJson,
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
        buildHosts: () => [],
        missingMaintenanceFiles: () => [],
        stopWaitingForBuildHost: noop,
        upgradeProbe: noop,
        waitForIdle: noop,
        requestWatch: () => ({ requested: () => false, poll: noop }),
        assertCatchUpAgentIdle: noop,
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
          if (restoreUnready) return maintenance.ready(folder, accepts, { idleMs: 200 });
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
            { idleMs: 2_000 },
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
        newestPassed: () => ({ commit: "new", reason: "" }),
        reportRedCatchUp: () => {},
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

for (const mode of ["already-ready", "ready-after-restart", "never-ready"]) {
  NodeTest.test(
    `the next run finishes a switch whose run died before readiness: ${mode}`,
    async (t) => {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-interrupted-switch-")),
      );
      t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
      const [from, to, older] = ["a", "b", "c"].map((letter) => {
        const build = NodePath.join(root, "builds", letter.repeat(40));
        NodeFS.mkdirSync(build, { recursive: true });
        return build;
      });
      NodeFS.mkdirSync(NodePath.join(root, "userdata"));
      NodeFS.mkdirSync(NodePath.join(root, "update"));
      const stateFile = NodePath.join(root, "userdata", "server-runtime.json");
      const writeRuntime = (pid, startedAt) =>
        maintenance.atomicJson(stateFile, {
          pid,
          port: maintenance.nukoPort,
          startedAt: startedAt.toISOString(),
        });
      const later = new Date(Date.now() + 60_000);
      maintenance.pointLink(NodePath.join(root, "previous"), older, true);
      maintenance.pointLink(NodePath.join(root, "current"), to, true);
      maintenance.atomicJson(NodePath.join(root, "update", "switch.json"), {
        from,
        to,
        older,
        release: { at: "2026-12-16T12:00:00.000Z", clearCompleted: false },
      });
      writeRuntime(1, mode === "already-ready" ? later : new Date(0));
      const build = (name) => maintenance.existingBuild(root, name, true);
      const removed = [];
      let restarts = 0;
      let idle;
      const blocked = (name) => () => {
        throw new Error(`unexpected maintenance call: ${name}`);
      };
      t.mock.module(new URL("../maintenance.ts", import.meta.url), {
        exports: {
          ...Object.fromEntries(Object.keys(maintenance).map((name) => [name, blocked(name)])),
          args: () => ({ root, repo: root, values: {}, dryRun: false }),
          nukoPort: maintenance.nukoPort,
          json: maintenance.json,
          atomicJson: maintenance.atomicJson,
          job: maintenance.job,
          releaseFile: maintenance.releaseFile,
          existingBuild: (folder, name) => maintenance.existingBuild(folder, name, true),
          pointLink: (file, target) => maintenance.pointLink(file, target, true),
          refreshUserUnit: noop,
          refreshMaintenance: noop,
          buildHosts: () => [],
          stopWaitingForBuildHost: noop,
          assertRemote: noop,
          gitFetch: noop,
          refspec: noop,
          git: (folder) => (folder === root ? NodePath.basename(to) : NodePath.basename(folder)),
          run: () => ({ status: 0 }),
          waitForIdle: (_root, _step, options) => {
            idle = options;
          },
          waitingRequestTarget: maintenance.waitingRequestTarget,
          resumeLaunches: noop,
          removeWorktree: (_repo, target) => {
            removed.push(target);
            NodeFS.rmSync(target, { recursive: true });
          },
          checked: () => {
            restarts++;
            if (mode === "ready-after-restart" || restarts === 2) writeRuntime(1 + restarts, later);
          },
          ready: async (_root, accepts) => {
            if (!accepts(maintenance.json(stateFile))) throw new Error("fixture: not ready");
          },
        },
      });
      t.mock.module(new URL("../acceptance.ts", import.meta.url), {
        exports: {
          acceptanceRefspec: "",
          firstAccepted: {},
          upstreamUrl: "",
          fetchUpstream: noop,
          newestPassed: () => ({ commit: "new", reason: "" }),
          reportRedCatchUp: () => {},
          readAcceptance: () => ({}),
          verifyUpdate: noop,
        },
      });
      t.mock.module(new URL("../install-routine.ts", import.meta.url), {
        exports: { installCatchUpRoutine: blocked("install") },
      });
      const argv = process.argv;
      const exitCode = process.exitCode;
      t.after(() => {
        process.argv = argv;
        process.exitCode = exitCode;
      });
      process.argv = [argv[0], argv[1], "update"];
      await import(`../service.ts?interrupted-switch=${mode}`);
      const result = maintenance.json(NodePath.join(root, "update", "last.json"));
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(root, "update", "switch.json")), false);
      if (mode !== "already-ready") {
        NodeAssert.equal(idle.requested(), false);
        NodeFS.writeFileSync(
          NodePath.join(root, "update", "request"),
          `nuko-00000000-0000-0000-0000-000000000000\n${"d".repeat(40)}\n`,
        );
        NodeAssert.equal(idle.requested(), true);
      }
      if (mode === "never-ready") {
        NodeAssert.equal(result.status, "failed");
        NodeAssert.equal(result.reason, "fixture: not ready");
        NodeAssert.equal(build("current"), from);
        NodeAssert.equal(build("previous"), older);
        NodeAssert.deepEqual(removed, [to]);
        NodeAssert.equal(restarts, 2);
        return;
      }
      NodeAssert.equal(result.status, "ok", result.reason);
      NodeAssert.equal(build("current"), to);
      NodeAssert.equal(build("previous"), from);
      NodeAssert.deepEqual(removed, [older]);
      NodeAssert.equal(restarts, mode === "already-ready" ? 0 : 1);
      NodeAssert.match(NodeFS.readFileSync(result.logPath, "utf8"), /already installed/);
      NodeAssert.equal(
        NodeFS.readFileSync(maintenance.releaseFile(root), "utf8"),
        "2026-12-16T12:00:00.000Z\n",
      );
    },
  );
}

NodeTest.test(
  "switch recovery yields to a late Update request behind a busy thread and keeps the switch",
  async (t) => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-interrupted-yield-")),
    );
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const [from, to, older] = ["a", "b", "c"].map((letter) => {
      const build = NodePath.join(root, "builds", letter.repeat(40));
      NodeFS.mkdirSync(build, { recursive: true });
      return build;
    });
    NodeFS.mkdirSync(NodePath.join(root, "userdata"));
    NodeFS.mkdirSync(NodePath.join(root, "update"));
    NodeFS.writeFileSync(
      NodePath.join(root, "userdata", "settings.json"),
      JSON.stringify({ continueThreadsAfterServerUpdate: false }),
    );
    const db = new NodeSqlite.DatabaseSync(NodePath.join(root, "userdata", "statev2.sqlite"));
    t.after(() => db.close());
    const native = (id) =>
      JSON.stringify({
        driver: "codex",
        providerInstanceId: "codex",
        nativeThreadRef: { driver: "codex", nativeId: id, strength: "strong" },
      });
    db.exec(`CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads
        (thread_id TEXT, project_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER,
        provider_thread_id TEXT, status TEXT, completed_at TEXT, payload_json TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_subagents (thread_id TEXT, origin TEXT, status TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads (provider_thread_id TEXT,
        thread_id TEXT, owner_node_id TEXT, provider_session_id TEXT, status TEXT, payload_json TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_sessions
        (provider_session_id TEXT, status TEXT, payload_json TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_turns (provider_turn_id TEXT,
        provider_thread_id TEXT, run_attempt_id TEXT, ordinal INTEGER, status TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runtime_requests
        (thread_id TEXT, kind TEXT, status TEXT, payload_json TEXT, provider_turn_id TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_turn_items (thread_id TEXT, type TEXT, status TEXT,
        payload_json TEXT, run_id TEXT, provider_thread_id TEXT);
      INSERT INTO orchestration_v2_projection_threads VALUES
        ('one', 'p1', NULL, NULL, '{"providerInstanceId":"codex"}');
      INSERT INTO orchestration_v2_projection_runs VALUES
        ('r1', 'one', 1, 'pt1', 'running', NULL,
          '{"providerInstanceId":"codex","startedAt":"2026-12-03T10:00:00Z","activeAttemptId":"a1"}');
      INSERT INTO orchestration_v2_projection_provider_threads VALUES
        ('pt1', 'one', NULL, 's1', 'active', '${native("n1")}');
      INSERT INTO orchestration_v2_projection_provider_sessions VALUES
        ('s1', 'ready', '{"driver":"codex","providerInstanceId":"codex"}');
      INSERT INTO orchestration_v2_projection_provider_turns VALUES
        ('u1', 'pt1', 'a1', 1, 'running');`);
    const stateFile = NodePath.join(root, "userdata", "server-runtime.json");
    const switchFile = NodePath.join(root, "update", "switch.json");
    const mailbox = NodePath.join(root, "update", "request");
    const requestId = "nuko-00000000-0000-0000-0000-000000000009";
    const requestTarget = "d".repeat(40);
    const writeRuntime = (pid, startedAt) =>
      maintenance.atomicJson(stateFile, {
        pid,
        port: maintenance.nukoPort,
        startedAt: startedAt.toISOString(),
      });
    const later = new Date(Date.now() + 60_000);
    const switchRecord = {
      from,
      to,
      older,
      release: { at: "2026-12-16T12:00:00.000Z", clearCompleted: false },
    };
    maintenance.pointLink(NodePath.join(root, "previous"), older, true);
    maintenance.pointLink(NodePath.join(root, "current"), to, true);
    maintenance.atomicJson(switchFile, switchRecord);
    writeRuntime(1, new Date(0));
    const build = (name) => maintenance.existingBuild(root, name, true);
    const removed = [];
    let restarts = 0;
    let polls = 0;
    let lateRequest = true;
    let lastIdle;
    const blocked = (name) => () => {
      throw new Error(`unexpected maintenance call: ${name}`);
    };
    t.mock.module(new URL("../maintenance.ts", import.meta.url), {
      exports: {
        ...Object.fromEntries(Object.keys(maintenance).map((name) => [name, blocked(name)])),
        args: () => ({ root, repo: root, values: {}, dryRun: false }),
        nukoPort: maintenance.nukoPort,
        Skip: maintenance.Skip,
        json: maintenance.json,
        atomicJson: maintenance.atomicJson,
        job: maintenance.job,
        releaseFile: maintenance.releaseFile,
        existingBuild: (folder, name) => maintenance.existingBuild(folder, name, true),
        pointLink: (file, target) => maintenance.pointLink(file, target, true),
        refreshUserUnit: noop,
        refreshMaintenance: noop,
        buildHosts: () => [],
        stopWaitingForBuildHost: noop,
        assertRemote: noop,
        gitFetch: noop,
        refspec: noop,
        git: (folder) => (folder === root ? NodePath.basename(to) : NodePath.basename(folder)),
        run: () => ({ status: 0 }),
        waitForIdle: (folder, step, options = {}) => {
          lastIdle = options;
          return maintenance.waitForIdle(folder, step, {
            ...options,
            quietAt: later,
            every: 1,
            requestLimit: 100,
            poll: () => {
              polls++;
              if (lateRequest && polls === 2)
                NodeFS.writeFileSync(mailbox, `${requestId}\n${requestTarget}\n`);
              options.poll?.();
            },
          });
        },
        waitingRequestTarget: maintenance.waitingRequestTarget,
        resumeLaunches: noop,
        removeWorktree: (_repo, target) => {
          removed.push(target);
          NodeFS.rmSync(target, { recursive: true });
        },
        checked: () => {
          restarts++;
          writeRuntime(1 + restarts, later);
        },
        ready: async (_root, accepts) => {
          if (!accepts(maintenance.json(stateFile))) throw new Error("fixture: not ready");
        },
      },
    });
    t.mock.module(new URL("../acceptance.ts", import.meta.url), {
      exports: {
        acceptanceRefspec: "",
        firstAccepted: {},
        upstreamUrl: "",
        fetchUpstream: noop,
        newestPassed: () => ({ commit: "new", reason: "" }),
        reportRedCatchUp: () => {},
        readAcceptance: () => ({}),
        verifyUpdate: noop,
      },
    });
    t.mock.module(new URL("../install-routine.ts", import.meta.url), {
      exports: { installCatchUpRoutine: blocked("install") },
    });
    const argv = process.argv;
    const exitCode = process.exitCode;
    t.after(() => {
      process.argv = argv;
      process.exitCode = exitCode;
    });
    process.argv = [argv[0], argv[1], "update"];
    await import("../service.ts?interrupted-yield=first");
    const first = maintenance.json(NodePath.join(root, "update", "last.json"));
    NodeAssert.equal(first.status, "skipped");
    NodeAssert.match(first.reason, /waiting for this switch/);
    NodeAssert.equal(lastIdle.requested(), true);
    NodeAssert.deepEqual(maintenance.json(switchFile), switchRecord);
    NodeAssert.equal(build("current"), to);
    NodeAssert.equal(build("previous"), older);
    NodeAssert.equal(NodeFS.existsSync(to), true);
    NodeAssert.deepEqual(removed, []);
    NodeAssert.equal(restarts, 0);
    NodeAssert.equal(NodeFS.readFileSync(mailbox, "utf8"), `${requestId}\n${requestTarget}\n`);

    lateRequest = false;
    polls = 0;
    NodeFS.rmSync(mailbox, { force: true });
    db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed'");
    process.argv = [argv[0], argv[1], "update"];
    await import("../service.ts?interrupted-yield=next");
    const next = maintenance.json(NodePath.join(root, "update", "last.json"));
    NodeAssert.equal(next.status, "ok", next.reason);
    NodeAssert.equal(NodeFS.existsSync(switchFile), false);
    NodeAssert.equal(build("current"), to);
    NodeAssert.equal(build("previous"), from);
    NodeAssert.deepEqual(removed, [older]);
    NodeAssert.equal(restarts, 1);
  },
);
