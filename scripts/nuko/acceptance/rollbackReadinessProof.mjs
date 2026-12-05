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

for (const mode of ["unpublished", "published", "observed-then-unreadable", "same-millisecond"]) {
  NodeTest.test(`rollback waits for its own runtime with candidate metadata ${mode}`, async (t) => {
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
    const seen = [];
    let restarts = 0;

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
        existingBuild: (folder, name) => maintenance.existingBuild(folder, name, true),
        pointLink: (file, target) => maintenance.pointLink(file, target, true),
        assertRemote: noop,
        gitFetch: noop,
        refspec: noop,
        git: (folder) => (folder === root ? candidate : NodePath.basename(folder)),
        run: () => ({ status: 0 }),
        job: (_root, _name, perform) => perform({ result: {}, step: noop, note: noop, once: noop }),
        worktree: () => NodePath.join(root, "builds", candidate),
        databasePath: () => database,
        build: noop,
        upgradeProbe: noop,
        waitForIdle: noop,
        requestWatch: noop,
        loadWindowsServiceEnv: noop,
        resumeLaunches: noop,
        removeWorktree: noop,
        checked: () => {
          restarts++;
          NodeAssert.equal(currentBuild(), restarts === 1 ? candidate : original);
          if (restarts === 1 && mode !== "unpublished") writeRuntime(2);
          if (restarts === 2 && mode === "observed-then-unreadable") writeRuntime(2);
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
      return new Response(null, { status: 200 });
    });
    const argv = process.argv;
    t.after(() => {
      process.argv = argv;
    });
    process.argv = [argv[0], argv[1], "update"];
    await NodeAssert.rejects(
      import(`../service.ts?candidate-metadata=${mode}`),
      (error) => error === candidateFailure,
    );
    NodeAssert.equal(currentBuild(), original);
    NodeAssert.equal(restarts, 2);
    NodeAssert.equal(probes, 1);
    NodeAssert.deepEqual(seen, [
      [mode === "unpublished" ? 7001 : 7002, false],
      [7003, true],
    ]);
  });
}
