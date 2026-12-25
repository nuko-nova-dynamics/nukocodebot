import * as NodeAssert from "node:assert";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import {
  acceptCommand,
  acceptanceRef,
  acceptanceRefspec,
  containedUpstream,
  publishAcceptance,
  publishCatchUp,
  readAcceptance,
  verifyUpdate,
} from "./acceptance.ts";
import {
  RESTART_PAUSE_MS,
  Skip,
  agentStep,
  assertCatchUpAgentIdle,
  assertIdle,
  assertCatchUpLeaseIdle,
  beginCatchUpLease,
  busyThreads,
  catchUpCycle,
  catchUpLeaseFile,
  endCatchUpLease,
  commandLog,
  continuesAfterRestart,
  copyDatabase,
  existingBuild,
  git,
  gitFetch,
  job,
  json,
  maskSecrets,
  nextQuietTime,
  pointLink,
  refreshMaintenance,
  refreshUserUnit,
  releaseWindow,
  requestWatch,
  restartMoment,
  restartPauseFile,
  resumeLaunches,
  run,
  takeRequest,
  upgradeProbe,
  waitForIdle,
  worktree,
  removeWorktree,
  buildHosts,
  missingMaintenanceFiles,
  stopWaitingForBuildHost,
  easternNight,
} from "./maintenance.ts";
import { NoBuildHost, remoteBuild, waitForBuildHost } from "./remote-build.ts";
import { mergeCatalog, unstaged, verifyMigrations } from "./merge.ts";
import {
  collectHandEdits,
  handResolvedAt,
  parseReview,
  recordResolution,
  reviewRefusal,
} from "./resolution-review.ts";
import { regressionRunner, runRegressionSuite } from "./regression-check.ts";
import { comparisonError, excusableFiles } from "./test-baseline.ts";
import { runExit } from "./acceptance/runExit.ts";

const catchUpScript = NodePath.join(import.meta.dirname, "catch-up.ts");

function withTempDir(prefix, fn) {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  const done = () => NodeFS.rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    if (result && typeof result.then === "function") return result.finally(done);
    done();
    return result;
  } catch (error) {
    done();
    throw error;
  }
}

function initGitRepo(dir, bare = false) {
  NodeFS.mkdirSync(dir, { recursive: true });
  if (bare) {
    git(dir, "init", "--bare", "-b", "main");
    return dir;
  }
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Nuko Test");
  git(dir, "config", "user.email", "nuko@example.test");
  git(dir, "config", "commit.gpgSign", "false");
  return dir;
}

function commitFile(cwd, rel, text, message = `${rel}: ${text.trim()}`) {
  const target = NodePath.join(cwd, rel);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, text);
  git(cwd, "add", rel);
  git(cwd, "commit", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function cloneOrigin(sandbox, origin, upstream, accepted) {
  const repo = NodePath.join(sandbox, "checkout");
  git(sandbox, "clone", origin, repo);
  git(repo, "config", "user.name", "Nuko Test");
  git(repo, "config", "user.email", "nuko@example.test");
  git(repo, "remote", "add", "upstream", upstream);
  NodeFS.mkdirSync(NodePath.join(sandbox, "catch-up"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(sandbox, "catch-up", "accepted.json"),
    JSON.stringify(accepted),
  );
  return repo;
}

function spawnCatchUp(sandbox, repo, phaseName, extraArgs = [], extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.T3CODE_THREAD_ID;
  if ("T3CODE_THREAD_ID" in extraEnv) env.T3CODE_THREAD_ID = extraEnv.T3CODE_THREAD_ID;
  return NodeChildProcess.spawnSync(
    process.execPath,
    [catchUpScript, phaseName, "--sandbox", sandbox, "--repo", repo, ...extraArgs],
    { encoding: "utf8", env },
  );
}

/** A bare origin, a checkout whose worktree holds a verified catch-up merge, and a pusher. */
function publishSandbox(sandbox) {
  const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
  const repo = initGitRepo(NodePath.join(sandbox, "checkout"));
  const pusher = initGitRepo(NodePath.join(sandbox, "pusher"));
  for (const dir of [repo, pusher]) git(dir, "remote", "add", "origin", origin);
  const base = commitFile(repo, "shared.txt", "nuko\n");
  git(repo, "push", "origin", "main");
  const upstreamMain = commitFile(repo, "upstream.txt", "upstream\n");
  git(repo, "reset", "--hard", base);
  git(repo, "merge", "--no-ff", "--no-edit", upstreamMain);
  const merged = git(repo, "rev-parse", "HEAD");
  git(pusher, "fetch", "origin");
  git(pusher, "reset", "--hard", "origin/main");
  const land = (file, text) => {
    const tip = commitFile(pusher, file, text);
    git(pusher, "push", "origin", "main");
    return tip;
  };
  const tip = () => git(origin, "rev-parse", "refs/heads/main");
  return { sandbox, origin, repo, base, upstreamMain, merged, land, tip };
}

const publishOptions = (box, absorb) => ({
  cwd: box.repo,
  commit: box.merged,
  base: box.base,
  upstreamMain: box.upstreamMain,
  night: "2026-12-15",
  acceptance: undefined,
  moves: 0,
  maxMoves: 3,
  beforePush: () => {},
  absorb,
});

function catchUpSandbox(sandbox, { conflict, diverge = false }) {
  const work = initGitRepo(NodePath.join(sandbox, "work"));
  // The merge checks the migration manifest before it commits.
  if (diverge) commitFile(work, "apps/server/src/persistence/Migrations.ts", '  [1, "Init"],\n');
  const base = commitFile(work, "file.txt", "base\n");
  const upstreamTip = conflict
    ? commitFile(work, "file.txt", "upstream\n")
    : diverge
      ? commitFile(work, "upstream.txt", "upstream\n")
      : base;
  git(work, "reset", "--hard", base);
  const mainTip = commitFile(work, "file.txt", "nuko\n");
  const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
  const upstream = initGitRepo(NodePath.join(sandbox, "upstream.git"), true);
  git(work, "push", origin, `${mainTip}:refs/heads/main`);
  git(work, "push", upstream, `${upstreamTip}:refs/heads/main`);
  const repo = cloneOrigin(sandbox, origin, upstream, { commit: base, upstream: { main: base } });
  const phase = (name, extraEnv = {}) =>
    spawnCatchUp(sandbox, repo, name, [], { NUKO_CATCH_UP_LOCK_WAIT_MS: "200", ...extraEnv });
  return {
    sandbox,
    repo,
    phase,
    fallback: () => phase("fallback"),
    cycle: () => catchUpCycle(new Date()),
  };
}

function busyDatabase(root) {
  NodeFS.mkdirSync(NodePath.join(root, "userdata"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "update"), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(root, "userdata", "statev2.sqlite"));
  const native = (id) =>
    JSON.stringify({
      driver: "codex",
      providerInstanceId: "codex",
      nativeThreadRef: { driver: "codex", nativeId: id, strength: "strong" },
    });
  const runJson = (attempt) =>
    JSON.stringify({
      providerInstanceId: "codex",
      startedAt: "2026-12-03T10:00:00Z",
      activeAttemptId: attempt,
    });
  db.exec(`CREATE TABLE orchestration_v2_projection_threads
      (thread_id TEXT, project_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INTEGER,
      provider_thread_id TEXT, status TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, origin TEXT, status TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT,
      thread_id TEXT, owner_node_id TEXT, provider_session_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_sessions
      (provider_session_id TEXT, status TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT,
      provider_thread_id TEXT, run_attempt_id TEXT, ordinal INTEGER, status TEXT);
    CREATE TABLE orchestration_v2_projection_runtime_requests
      (thread_id TEXT, kind TEXT, status TEXT, payload_json TEXT, provider_turn_id TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, type TEXT, status TEXT,
      payload_json TEXT, run_id TEXT, provider_thread_id TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('one', 'p1', NULL, NULL, '{"providerInstanceId":"codex"}'),
      ('two', 'p2', NULL, NULL, '{"providerInstanceId":"codex"}'),
      ('three', 'p1', NULL, NULL, '{"providerInstanceId":"codex"}');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('r1', 'one', 1, 'pt1', 'running', NULL, '${runJson("a1")}'),
      ('r2', 'one', 2, 'pt1', 'queued', NULL, '{}'),
      ('r3', 'two', 1, 'pt2', 'running', NULL, '${runJson("a3")}'),
      ('r4', 'three', 1, 'pt3', 'completed', '2026-12-03T10:05:00Z', '${runJson("a4")}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES
      ('pt1', 'one', NULL, 's1', 'active', '${native("n1")}'),
      ('pt2', 'two', NULL, 's2', 'active', '${native("n2")}'),
      ('pt3', 'three', NULL, 's3', 'idle', '${native("n3")}');
    INSERT INTO orchestration_v2_projection_provider_sessions VALUES
      ('s1', 'ready', '{"driver":"codex","providerInstanceId":"codex"}'),
      ('s2', 'running', '{"driver":"codex","providerInstanceId":"codex"}'),
      ('s3', 'ready', '{"driver":"codex","providerInstanceId":"codex"}');
    INSERT INTO orchestration_v2_projection_provider_turns VALUES
      ('u1', 'pt1', 'a1', 1, 'running'), ('u2', 'pt2', 'a3', 1, 'running'),
      ('u3', 'pt3', 'a4', 1, 'completed');`);
  return db;
}

const stopContinuing = (root) =>
  NodeFS.writeFileSync(
    NodePath.join(root, "userdata", "settings.json"),
    JSON.stringify({ continueThreadsAfterServerUpdate: false }),
  );

NodeTest.test(
  "maskSecrets redacts Authorization headers idempotently without touching ordinary JSON",
  () => {
    for (const [input, expected] of [
      ["authorization: Bearer fixture-token\nnext line", "authorization: Bearer ***\nnext line"],
      [
        '{"headers":{"authorization":"Bearer fixture-token","accept":"application/json"}}',
        '{"headers":{"authorization":"Bearer ***","accept":"application/json"}}',
      ],
      [
        '{ "Authorization" : "Basic Zml4dHVyZQ==", "status": "failed" }',
        '{ "Authorization" : "Basic ***", "status": "failed" }',
      ],
      [
        '{"headers":{"AUTHORIZATION":"Token fixture-token"},"body":"retry later"}',
        '{"headers":{"AUTHORIZATION":"Token ***"},"body":"retry later"}',
      ],
      [
        '{"headers":{"x-authorization-status":"Bearer documentation"}}',
        '{"headers":{"x-authorization-status":"Bearer documentation"}}',
      ],
    ]) {
      const redacted = maskSecrets(input);
      NodeAssert.strict.equal(redacted, expected);
      NodeAssert.strict.equal(maskSecrets(redacted), redacted);
    }
  },
);

NodeTest.test("the fallback starts the routine's agent until one it started fails", () => {
  const cycle = "2026-12-02T00";
  const launch = (at, error) => ({ cycle, at, ...(error ? { error } : { threadId: "thread-1" }) });
  const attempt = (fields) => ({
    id: "a",
    night: "2026-12-02",
    cycle,
    at: "2026-12-02T04:10:00.000Z",
    status: "ok",
    step: null,
    reason: null,
    logPath: "/tmp/a.log",
    commit: "c92c9064b3",
    upstream: { main: null },
    threadId: "thread-1",
    ...fields,
  });
  const started = [launch("2026-12-02T04:00:00.000Z")];
  NodeAssert.deepStrictEqual(agentStep([], attempt({ status: "failed" }), cycle), { launch: true });
  NodeAssert.deepStrictEqual(
    agentStep(
      started,
      attempt({ status: "skipped", reason: "Another maintenance job is running." }),
      cycle,
    ),
    { launch: true },
  );
  NodeAssert.match(
    agentStep(
      started,
      attempt({ status: "failed", step: "Run changed-file checks", reason: "exit 1" }),
      cycle,
    ).reason,
    /agent failed at "Run changed-file checks": exit 1/,
  );
  NodeAssert.match(agentStep(started, attempt({}), cycle).reason, /prepared it but did not finish/);
  NodeAssert.deepStrictEqual(
    agentStep(started, attempt({ status: "failed", at: "2026-12-02T03:00:00.000Z" }), cycle),
    { launch: true },
  );
  NodeAssert.deepStrictEqual(
    agentStep(started, attempt({ status: "failed", cycle: "2026-12-01T18" }), cycle),
    { launch: true },
  );
  const refused = ["04:00", "04:30", "05:00", "05:30"].map((time) =>
    launch(`2026-12-02T${time}:00.000Z`, "The Nuko catch-up routine is paused."),
  );
  NodeAssert.deepStrictEqual(agentStep(refused.slice(0, 3), undefined, cycle), { launch: true });
  NodeAssert.match(
    agentStep(refused, undefined, cycle).reason,
    /did not start an agent after 4 tries: The Nuko catch-up routine is paused\./,
  );
  const skippedAgain = attempt({
    status: "skipped",
    at: "2026-12-02T05:40:00.000Z",
    reason: "Another maintenance job is running.",
  });
  const skippedLast = [...refused.slice(0, 3), launch("2026-12-02T05:30:00.000Z")];
  NodeAssert.deepStrictEqual(agentStep(skippedLast.slice(0, 3), skippedAgain, cycle), {
    launch: true,
  });
  NodeAssert.match(agentStep(refused, skippedAgain, cycle).reason, /did not start an agent/);
  NodeAssert.deepStrictEqual(agentStep(skippedLast, skippedAgain, cycle), {
    launch: false,
    quiet: true,
    reason:
      "The merge needed an agent, and the last of 4 agents started this cycle skipped it: Another maintenance job is running.",
  });
  NodeAssert.deepStrictEqual(agentStep(refused, undefined, "2026-12-02T06"), { launch: true });
});

NodeTest.test(
  "publishCatchUp publishes with lease, absorbs moved main, hands back conflicts, and caps moves",
  async () => {
    await withTempDir("nuko-publish-lease-", async (dir) => {
      const box = publishSandbox(dir);
      const published = await publishCatchUp(
        publishOptions(box, () => NodeAssert.fail("Main did not move.")),
      );
      NodeAssert.deepStrictEqual(published.base, box.base);
      NodeAssert.strict.equal(box.tip(), box.merged);
    });

    await withTempDir("nuko-publish-absorb-", async (dir) => {
      const box = publishSandbox(dir);
      const landed = box.land("worker.txt", "merged by a worker\n");
      let raced;
      const absorbed = [];
      const published = await publishCatchUp({
        ...publishOptions(box, async (main, moves) => {
          absorbed.push({ main, moves });
          git(box.repo, "merge", "--no-ff", "--no-commit", main);
          NodeAssert.deepStrictEqual(unstaged(box.repo), []);
          git(box.repo, "commit", "--no-edit");
          return { commit: git(box.repo, "rev-parse", "HEAD") };
        }),
        beforePush: () => {
          raced ??= box.land("second.txt", "merged by another worker\n");
        },
      });
      NodeAssert.deepStrictEqual(absorbed, [
        { main: landed, moves: 1 },
        { main: raced, moves: 2 },
      ]);
      NodeAssert.strict.equal(published.base, raced);
      NodeAssert.strict.equal(box.tip(), published.commit);
      for (const parent of [landed, raced, box.merged])
        git(box.repo, "merge-base", "--is-ancestor", parent, published.commit);
    });

    await withTempDir("nuko-publish-conflict-", async (dir) => {
      const box = publishSandbox(dir);
      const landed = box.land("upstream.txt", "a worker's version\n");
      const published = await publishCatchUp(
        publishOptions(box, async (main) => {
          NodeChildProcess.spawnSync(
            "git",
            ["-c", "rerere.enabled=false", "merge", "--no-ff", "--no-commit", main],
            { cwd: box.repo },
          );
          return { conflicts: unstaged(box.repo) };
        }),
      );
      NodeAssert.deepStrictEqual(published, { conflicts: ["upstream.txt"], base: landed });
      NodeAssert.strict.equal(box.tip(), landed);
      git(box.repo, "merge", "--abort");
      await NodeAssert.rejects(
        publishCatchUp({ ...publishOptions(box, () => NodeAssert.fail("Past limit.")), moves: 3 }),
        /Nuko main moved 4 times while this catch-up verified/,
      );
      NodeAssert.strict.equal(box.tip(), landed);
    });
  },
);

NodeTest.test("translation catalogs merge by key without hand edits", () => {
  const base = {
    kept: "Hallo",
    both: "Alt",
    nukoDropped: "T3 Code öffnen",
    upstreamDropped: "Weg",
  };
  const ours = {
    kept: "Hallo",
    both: "Nukos Text",
    upstreamDropped: "Geändert",
    nukoOnly: "Nur Nuko",
    rebrand: "Nuko starten",
    entry: [{ c: "Nuko" }],
    brandedEntry: ["Nuko ", { c: "starten" }],
  };
  const theirs = {
    kept: "Hallo",
    both: "Upstreams Text",
    nukoDropped: "T3 Code jetzt öffnen",
    upstreamOnly: "Neu",
    rebrand: "T3 Code starten",
    entry: [{ c: "Upstream" }, { c: "Teil" }],
    brandedEntry: ["T3 Code ", { c: "starten" }],
  };
  NodeAssert.deepStrictEqual(mergeCatalog(base, ours, theirs), {
    kept: "Hallo",
    both: "Upstreams Text",
    nukoDropped: "T3 Code jetzt öffnen",
    upstreamOnly: "Neu",
    rebrand: "Nuko starten",
    entry: [{ c: "Upstream" }, { c: "Teil" }],
    brandedEntry: ["Nuko ", { c: "starten" }],
    upstreamDropped: "Geändert",
    nukoOnly: "Nur Nuko",
  });
});

NodeTest.test(
  "fallback escalates conflicts to agent (failing after 4 refused starts) and skips when up to date",
  (t) => {
    withTempDir("nuko-catch-up-conflict-", (dir) => {
      const { sandbox, fallback, cycle } = catchUpSandbox(dir, { conflict: true });
      const started = cycle();
      const folder = NodePath.join(sandbox, "catch-up");
      for (let tries = 1; tries <= 4; tries++) {
        const res = fallback();
        NodeAssert.strict.equal(res.status, 1, res.stderr);
        NodeAssert.match(res.stderr, /Could not start the catch-up agent/);
        const { launches } = json(NodePath.join(folder, "agents.json"));
        NodeAssert.strict.equal(launches.length, tries);
        NodeAssert.ok(launches.at(-1).error);
        NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(folder, "last.json")), false);
      }
      const res = fallback();
      if (cycle() !== started) return t.skip("The run crossed into the next catch-up cycle.");
      NodeAssert.strict.equal(res.status, 1);
      const last = json(NodePath.join(folder, "last.json"));
      NodeAssert.strict.equal(last.status, "failed");
      NodeAssert.strict.equal(last.cycle, started);
      NodeAssert.match(last.reason, /did not start an agent after 4 tries/);
      NodeAssert.strict.equal(
        NodeFS.readdirSync(NodePath.join(sandbox, "maintenance-failures")).length,
        1,
      );
      fallback();
      NodeAssert.strict.equal(json(NodePath.join(folder, "last.json")).gaveUp, true);
    });

    withTempDir("nuko-catch-up-clean-", (dir) => {
      const { sandbox, fallback, cycle } = catchUpSandbox(dir, { conflict: false });
      const started = cycle();
      const first = fallback();
      NodeAssert.strict.equal(first.status, 0, first.stderr);
      NodeAssert.match(first.stdout, /Nothing to merge/);
      if (cycle() !== started) return t.skip("The run crossed into the next catch-up cycle.");
      const last = json(NodePath.join(sandbox, "catch-up", "last.json"));
      NodeAssert.strict.equal(last.status, "ok");
      NodeAssert.strict.equal(last.cycle, started);
      NodeAssert.match(fallback().stderr, /This cycle's catch-up already finished \(ok\)/);
    });
  },
);

NodeTest.test("fallback continues a cycle the server recorded as skipped after a restart", (t) => {
  withTempDir("nuko-catch-up-restart-", (dir) => {
    const { sandbox, fallback, cycle } = catchUpSandbox(dir, { conflict: true });
    const started = cycle();
    const folder = NodePath.join(sandbox, "catch-up");
    NodeFS.mkdirSync(folder, { recursive: true });
    // What the server writes when a restart cuts the agent's run while its verify skipped.
    NodeFS.writeFileSync(
      NodePath.join(folder, "last.json"),
      JSON.stringify({
        id: "2a5c1f0e-7b1d-4f3a-9c2e-5d4b3a2f1e0d",
        night: started.slice(0, 10),
        cycle: started,
        at: new Date().toISOString(),
        threadId: "catch-up-worker",
        status: "skipped",
        step: null,
        reason: "The server restarted or stopped the catch-up agent while it waited.",
        logPath: NodePath.join(folder, "verify.log"),
        commit: null,
        upstream: { main: null },
      }),
    );
    const res = fallback();
    if (cycle() !== started) return t.skip("The run crossed into the next catch-up cycle.");
    NodeAssert.doesNotMatch(res.stdout, /already finished/);
    NodeAssert.match(res.stderr, /Could not start the catch-up agent/);
    NodeAssert.strict.equal(json(NodePath.join(folder, "agents.json")).launches.length, 1);
  });
});

NodeTest.test(
  "a scheduled fallback skips while the agent's verify holds the prepared worktree",
  { skip: NodePath.sep === "\\" },
  async () => {
    await withTempDir("nuko-catch-up-collision-", async (dir) => {
      const { sandbox, work, baseUpstream, binDir } = verifiableCatchUpSandbox(dir);
      const upstreamTip = commitFile(work, "up.txt", "upstream\n");
      git(work, "reset", "--hard", baseUpstream);
      const mainTip = commitFile(work, "nuko.txt", "nuko\n");
      const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
      const upstream = initGitRepo(NodePath.join(sandbox, "upstream.git"), true);
      git(work, "push", origin, `${mainTip}:refs/heads/main`);
      git(work, "push", upstream, `${upstreamTip}:refs/heads/main`);
      const repo = cloneOrigin(sandbox, origin, upstream, {
        commit: baseUpstream,
        upstream: { main: baseUpstream },
      });
      const runTool = (phaseName, extraEnv = {}) =>
        spawnCatchUp(sandbox, repo, phaseName, [], {
          VITE_PLUS_BIN_DIR: binDir,
          NUKO_NODE: process.execPath,
          ...extraEnv,
        });
      const prepared = runTool("prepare");
      NodeAssert.strict.equal(prepared.status, 0, prepared.stderr);
      const ready = NodePath.join(sandbox, "verify-started");
      const release = NodePath.join(sandbox, "release-verify");
      const hook = NodePath.join(sandbox, "hold-verify.sh");
      NodeFS.writeFileSync(
        hook,
        `#!/bin/bash\nset -euo pipefail\ntouch ${JSON.stringify(ready)}\nwhile [[ ! -f ${JSON.stringify(release)} ]]; do sleep 0.05; done\n`,
        { mode: 0o700 },
      );
      const env = {
        ...process.env,
        VITE_PLUS_BIN_DIR: binDir,
        NUKO_NODE: process.execPath,
        ON_CHECK_CHANGED_HOOK: hook,
      };
      delete env.T3CODE_THREAD_ID;
      const child = NodeChildProcess.spawn(
        process.execPath,
        [catchUpScript, "verify", "--sandbox", sandbox, "--repo", repo],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => (stdout += data));
      child.stderr.on("data", (data) => (stderr += data));
      const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
      let code;
      try {
        const deadline = Date.now() + 30_000;
        while (!NodeFS.existsSync(ready)) {
          if (Date.now() > deadline)
            throw new Error(`verify never reached check:changed: ${stderr}`);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const fallback = runTool("fallback");
        NodeAssert.strict.equal(fallback.status, 0, fallback.stderr);
        NodeAssert.match(
          fallback.stderr,
          /catch-up agent is still working in the prepared worktree/,
        );
        NodeAssert.strict.equal(
          NodeFS.existsSync(NodePath.join(sandbox, "catch-up", "last.json")),
          false,
        );
      } finally {
        NodeFS.writeFileSync(release, "");
        code = await exited;
      }
      if (code !== 0) throw new Error(`verify failed (${code}): ${stdout}\n${stderr}`);
    });
  },
);

NodeTest.test(
  "a fresh catch-up lease of a live same-start process blocks",
  { skip: NodePath.sep === "\\" },
  () => {
    withTempDir("nuko-catch-up-lease-live-", (root) => {
      const stop = beginCatchUpLease(root, "cycle-1", "verify");
      try {
        NodeAssert.throws(
          () => assertCatchUpLeaseIdle(root),
          /catch-up agent is still working in the prepared worktree/,
        );
      } finally {
        stop();
      }
      endCatchUpLease(root, "cycle-1", "verify", true);
      NodeAssert.strict.equal(NodeFS.existsSync(catchUpLeaseFile(root)), false);
    });
  },
);

NodeTest.test(
  "a failed catch-up lease renewal keeps the job running and retries",
  { skip: NodePath.sep === "\\" },
  async (t) => {
    await withTempDir("nuko-catch-up-lease-renew-", async (root) => {
      const blocked = NodePath.join(root, "catch-up");
      NodeFS.writeFileSync(blocked, "not a directory");
      const errors = [];
      t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
      t.mock.timers.enable({ apis: ["setInterval"] });
      const stop = beginCatchUpLease(root, "cycle-1", "verify");
      try {
        NodeAssert.equal(errors.length, 1);
        t.mock.timers.tick(10 * 60_000);
        NodeAssert.equal(errors.length, 2);
        NodeAssert.equal(NodeFS.existsSync(catchUpLeaseFile(root)), false);
        NodeFS.rmSync(blocked, { force: true });
        t.mock.timers.tick(10 * 60_000);
        const lease = json(catchUpLeaseFile(root));
        NodeAssert.equal(lease.cycle, "cycle-1");
        NodeAssert.equal(lease.pid, process.pid);
        NodeAssert.equal(errors.length, 2);
      } finally {
        stop();
      }
    });
  },
);

NodeTest.test(
  "an expired catch-up lease whose same process is alive is not deleted",
  { skip: NodePath.sep === "\\" },
  () => {
    withTempDir("nuko-catch-up-lease-same-process-", (root) => {
      const stop = beginCatchUpLease(root, "cycle-1", "verify");
      stop();
      const lease = json(catchUpLeaseFile(root));
      NodeFS.writeFileSync(
        catchUpLeaseFile(root),
        JSON.stringify({ ...lease, at: new Date(Date.now() - 31 * 60_000).toISOString() }),
      );
      NodeAssert.throws(
        () => assertCatchUpLeaseIdle(root),
        /catch-up agent is still working in the prepared worktree/,
      );
      NodeAssert.strict.equal(NodeFS.existsSync(catchUpLeaseFile(root)), true);
    });
  },
);

NodeTest.test(
  "an expired catch-up lease with a dead or reused PID is deleted",
  { skip: NodePath.sep === "\\" },
  async () => {
    await withTempDir("nuko-catch-up-lease-expired-dead-", async (root) => {
      const child = NodeChildProcess.spawn(process.execPath, ["-e", "process.exit(0)"], {
        stdio: "ignore",
      });
      await NodeEvents.once(child, "exit");
      const expired = new Date(Date.now() - 31 * 60_000).toISOString();
      NodeFS.mkdirSync(NodePath.join(root, "catch-up"), { recursive: true });
      NodeFS.writeFileSync(
        catchUpLeaseFile(root),
        JSON.stringify({
          cycle: "cycle-1",
          action: "verify",
          at: expired,
          pid: child.pid,
          start: "linux:1",
        }),
      );
      NodeAssert.doesNotThrow(() => assertCatchUpLeaseIdle(root));
      NodeAssert.strict.equal(NodeFS.existsSync(catchUpLeaseFile(root)), false);
      NodeFS.writeFileSync(
        catchUpLeaseFile(root),
        JSON.stringify({
          cycle: "cycle-1",
          action: "verify",
          at: expired,
          pid: process.pid,
          start: "different-start",
        }),
      );
      NodeAssert.doesNotThrow(() => assertCatchUpLeaseIdle(root));
      NodeAssert.strict.equal(NodeFS.existsSync(catchUpLeaseFile(root)), false);
    });
  },
);

NodeTest.test(
  "an expired catch-up lease with a live unrelated PID does not block",
  { skip: NodePath.sep === "\\" },
  async () => {
    await withTempDir("nuko-catch-up-lease-expired-", async (root) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore" },
      );
      try {
        NodeFS.mkdirSync(NodePath.join(root, "catch-up"), { recursive: true });
        NodeFS.writeFileSync(
          catchUpLeaseFile(root),
          JSON.stringify({
            cycle: "cycle-1",
            action: "verify",
            at: new Date(Date.now() - 31 * 60_000).toISOString(),
            pid: child.pid,
            start: "stale-start",
          }),
        );
        NodeAssert.doesNotThrow(() => assertCatchUpLeaseIdle(root));
        NodeAssert.strict.equal(NodeFS.existsSync(catchUpLeaseFile(root)), false);
      } finally {
        child.kill();
      }
    });
  },
);

NodeTest.test(
  "a crashed catch-up agent's fresh lease does not block",
  { skip: NodePath.sep === "\\" },
  async () => {
    await withTempDir("nuko-catch-up-lease-crashed-", async (root) => {
      const child = NodeChildProcess.spawn(process.execPath, ["-e", "process.exit(0)"], {
        stdio: "ignore",
      });
      await NodeEvents.once(child, "exit");
      NodeFS.mkdirSync(NodePath.join(root, "catch-up"), { recursive: true });
      NodeFS.writeFileSync(
        catchUpLeaseFile(root),
        JSON.stringify({
          cycle: "cycle-1",
          action: "verify",
          at: new Date().toISOString(),
          pid: child.pid,
          start: "linux:1",
        }),
      );
      NodeAssert.doesNotThrow(() => assertCatchUpLeaseIdle(root));
      NodeAssert.strict.equal(NodeFS.existsSync(catchUpLeaseFile(root)), false);
    });
  },
);

NodeTest.test(
  "a fresh catch-up lease with a reused PID and different start time does not block",
  { skip: NodePath.sep === "\\" },
  () => {
    withTempDir("nuko-catch-up-lease-reused-", (root) => {
      NodeFS.mkdirSync(NodePath.join(root, "catch-up"), { recursive: true });
      NodeFS.writeFileSync(
        catchUpLeaseFile(root),
        JSON.stringify({
          cycle: "cycle-1",
          action: "verify",
          at: new Date().toISOString(),
          pid: process.pid,
          start: "different-start",
        }),
      );
      NodeAssert.doesNotThrow(() => assertCatchUpLeaseIdle(root));
      NodeAssert.strict.equal(NodeFS.existsSync(catchUpLeaseFile(root)), false);
    });
  },
);

NodeTest.test("a scheduled update gives way to a busy catch-up agent until noon", () => {
  withTempDir("nuko-update-catch-up-", (root) => {
    const db = busyDatabase(root);
    try {
      const at = (hour, minute) => new Date(2026, 11, 12, hour, minute);
      const cycle = catchUpCycle(at(2, 40));
      const folder = NodePath.join(root, "catch-up");
      NodeFS.mkdirSync(folder, { recursive: true });
      const launch = (threadId) =>
        NodeFS.writeFileSync(
          NodePath.join(folder, "agents.json"),
          JSON.stringify({ launches: [{ cycle, at: at(1, 0).toISOString(), threadId }] }),
        );
      // No agent this cycle, or one with nothing running: the update goes ahead.
      assertCatchUpAgentIdle(root, at(2, 40));
      launch("three");
      assertCatchUpAgentIdle(root, at(2, 40));
      launch("one");
      NodeAssert.throws(
        () => assertCatchUpAgentIdle(root, at(2, 40)),
        (error) =>
          error instanceof Skip &&
          /catch-up agent is working \(waiting until 12:00 at the latest\)/.test(error.message),
      );
      // The thread that last recorded an attempt this cycle counts as the agent too.
      launch("three");
      NodeFS.writeFileSync(
        NodePath.join(folder, "attempt.json"),
        JSON.stringify({ cycle, threadId: "one", status: "skipped" }),
      );
      NodeAssert.throws(() => assertCatchUpAgentIdle(root, at(11, 59)), Skip);
      // From noon the update restarts by its usual rules.
      assertCatchUpAgentIdle(root, at(12, 0));
    } finally {
      db.close();
    }
  });
});

NodeTest.test(
  "fallback hands a merge whose checks fail to the agent instead of ending the night",
  (t) => {
    withTempDir("nuko-catch-up-failed-check-", (dir) => {
      // The upstream change merges cleanly, and the sandbox checkout cannot pass verification.
      const { sandbox, fallback, cycle } = catchUpSandbox(dir, { conflict: false, diverge: true });
      const started = cycle();
      const folder = NodePath.join(sandbox, "catch-up");
      const res = fallback();
      if (cycle() !== started) return t.skip("The run crossed into the next catch-up cycle.");
      NodeAssert.strict.equal(res.status, 1, res.stderr);
      NodeAssert.match(res.stderr, /Could not start the catch-up agent/);
      const { launches } = json(NodePath.join(folder, "agents.json"));
      NodeAssert.strict.equal(launches.length, 1);
      NodeAssert.strict.equal(launches[0].cycle, started);
      const log = NodeFS.readFileSync(res.stdout.trim().split("\n").at(-1), "utf8");
      NodeAssert.match(log, /Starting the catch-up routine's agent for the failed check "/);
      // The cycle stays open, so the agent's own prepare, verify and publish can finish it.
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(folder, "last.json")), false);
    });
  },
);

NodeTest.test("build pointers, acceptance check, and missing maintenance script guard", () => {
  withTempDir("nuko-pointer-", (root) => {
    const active = NodePath.join(root, "builds", "active");
    const next = NodePath.join(root, "builds", "next");
    const current = NodePath.join(root, "current");
    NodeFS.mkdirSync(active, { recursive: true });
    NodeFS.mkdirSync(next);
    NodeAssert.strict.equal(existingBuild(root, "current", true), undefined);
    for (const build of [active, next, active]) {
      pointLink(current, build, true);
      NodeAssert.strict.equal(existingBuild(root, "current", true), build);
    }
    pointLink(current, root, true);
    NodeAssert.strict.throws(() => existingBuild(root, "current", true), /under the Nuko home/);
  });

  withTempDir("nuko-acceptance-", (repo) => {
    initGitRepo(repo);
    git(repo, "commit", "--allow-empty", "-m", "Accepted main");
    const main = git(repo, "rev-parse", "HEAD");
    git(repo, "commit", "--allow-empty", "-m", "Unaccepted upstream");
    const next = git(repo, "rev-parse", "HEAD");
    verifyUpdate(repo, main, { main: next }, { main });
    NodeAssert.strict.throws(
      () => verifyUpdate(repo, next, { main: next }, { main }),
      /unaccepted/,
    );
    verifyUpdate(repo, next, { main: next }, { main: next });
  });

  withTempDir("nuko-refresh-", (root) => {
    const installed = NodePath.join(root, "maintenance");
    const build = NodePath.join(root, "build");
    const source = NodePath.join(build, "scripts", "nuko");
    NodeFS.mkdirSync(installed);
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(installed, "serve.sh"), "installed");
    NodeFS.writeFileSync(NodePath.join(source, "serve.sh"), "candidate");
    NodeAssert.strict.throws(() => refreshMaintenance(root, build, build), /Could not refresh/);
    NodeAssert.strict.equal(
      NodeFS.readFileSync(NodePath.join(installed, "serve.sh"), "utf8"),
      "installed",
    );
    NodeAssert.strict.deepEqual(NodeFS.readdirSync(installed), ["serve.sh"]);
  });
});

NodeTest.test(
  "an update refreshes the installed server unit and keeps it on a failed reload",
  () => {
    const repoUnit = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "systemd", "nuko.service"),
      "utf8",
    );
    NodeAssert.match(repoUnit, /^ManagedOOMPreference=avoid$/m);
    NodeAssert.match(repoUnit, /^MemorySwapMax=0$/m);
    withTempDir("nuko-unit-", (root) => {
      const folder = NodePath.join(root, "systemd-user");
      const build = NodePath.join(root, "build");
      const units = NodePath.join(build, "scripts", "nuko", "systemd");
      NodeFS.mkdirSync(folder);
      NodeFS.mkdirSync(units, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(units, "nuko.service"), repoUnit);
      const installed = NodePath.join(folder, "nuko.service");
      let reloads = 0;
      const reload = () => void reloads++;
      // A host that never installed the server keeps it uninstalled.
      NodeAssert.strict.equal(refreshUserUnit(folder, build, "nuko.service", reload), false);
      NodeAssert.strict.equal(NodeFS.existsSync(installed), false);
      NodeFS.writeFileSync(installed, "[Service]\nExecStart=old\n");
      NodeAssert.strict.throws(
        () =>
          refreshUserUnit(folder, build, "nuko.service", () => {
            throw new Error("reload failed");
          }),
        /reload failed/,
      );
      NodeAssert.strict.equal(NodeFS.readFileSync(installed, "utf8"), "[Service]\nExecStart=old\n");
      NodeAssert.strict.equal(refreshUserUnit(folder, build, "nuko.service", reload), true);
      NodeAssert.strict.equal(NodeFS.readFileSync(installed, "utf8"), repoUnit);
      NodeAssert.strict.equal(refreshUserUnit(folder, build, "nuko.service", reload), false);
      NodeAssert.strict.equal(reloads, 1);
    });
  },
);

NodeTest.test(
  "button requests handle skips, missing Node, invalid/moved targets, lock requeue, and git secret redaction",
  async () => {
    await withTempDir("nuko-request-", async (root) => {
      const id = "nuko-00000000-0000-4000-8000-000000000001";
      await job(
        root,
        "update",
        async ({ step }) => {
          step("Fetch Nuko main");
          throw new Skip("Nuko main changed. Check for updates again.");
        },
        { request: id },
      );
      const result = json(NodePath.join(root, "update", `${id}.json`));
      NodeAssert.strict.equal(result.status, "skipped");
      NodeAssert.strict.equal(result.step, "Fetch Nuko main");
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(root, "maintenance-failures")),
        false,
      );
    });

    if (NodePath.sep !== "\\") {
      withTempDir("nuko-wrapper-", (root) => {
        const id = "nuko-00000000-0000-4000-8000-000000000002";
        const maintenance = NodePath.join(root, "maintenance");
        const update = NodePath.join(root, "update");
        NodeFS.mkdirSync(maintenance);
        NodeFS.mkdirSync(update);
        NodeFS.copyFileSync(
          NodePath.join(import.meta.dirname, "update.sh"),
          NodePath.join(maintenance, "update.sh"),
        );
        NodeFS.writeFileSync(
          NodePath.join(maintenance, "runtime.sh"),
          "nuko_load_service_env() { return 0; }\nnuko_maintenance_node() { return 64; }\n",
        );
        NodeFS.writeFileSync(NodePath.join(update, "request"), `${id}\n${"a".repeat(40)}\n`);
        const launched = NodeChildProcess.spawnSync("bash", [
          NodePath.join(maintenance, "update.sh"),
        ]);
        NodeAssert.strict.equal(launched.status, 64);
        NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(update, "request")), false);
        NodeAssert.strict.equal(json(NodePath.join(update, `${id}.json`)).status, "failed");
      });
    }

    withTempDir("nuko-target-", (root) => {
      const origin = initGitRepo(NodePath.join(root, "origin.git"), true);
      const repo = initGitRepo(NodePath.join(root, "repo"));
      git(repo, "commit", "--allow-empty", "-m", "Nuko main");
      git(repo, "remote", "add", "origin", origin);
      git(repo, "push", "origin", "main");
      const args = [
        NodePath.join(import.meta.dirname, "service.ts"),
        "update",
        "--sandbox",
        root,
        "--repo",
        repo,
      ];
      NodeAssert.strict.notEqual(
        NodeChildProcess.spawnSync(process.execPath, [
          ...args,
          "--request",
          "../invalid",
          "--target",
          "a".repeat(40),
        ]).status,
        0,
      );
      // --commit takes a commit in Nuko main, and never rides on a button request.
      const update = (...extra) => {
        const done = NodeChildProcess.spawnSync(process.execPath, [...args, ...extra]);
        return {
          status: done.status,
          last: () => json(NodePath.join(root, "update", "last.json")),
        };
      };
      const mainCommit = git(repo, "rev-parse", "HEAD");
      NodeAssert.strict.notEqual(update("--commit", "main").status, 0);
      NodeAssert.strict.notEqual(
        update(
          "--commit",
          mainCommit,
          "--request",
          "nuko-00000000-0000-4000-8000-000000000004",
          "--target",
          mainCommit,
        ).status,
        0,
      );
      git(repo, "checkout", "-q", "-b", "side");
      git(repo, "commit", "--allow-empty", "-m", "Never on main");
      const side = git(repo, "rev-parse", "HEAD");
      git(repo, "push", "origin", "side");
      git(repo, "checkout", "-q", "main");
      const offMain = update("--commit", side);
      NodeAssert.strict.equal(offMain.status, 1);
      NodeAssert.strict.match(offMain.last().reason, /commit in Nuko main/);
      // A commit on main passes that check and reaches the next one: nothing is installed here.
      const onMain = update("--commit", mainCommit);
      NodeAssert.strict.equal(onMain.status, 1);
      NodeAssert.strict.match(onMain.last().reason, /Install Nuko before updating/);
      NodeAssert.strict.equal(onMain.last().commit, mainCommit);

      const id = "nuko-00000000-0000-4000-8000-000000000003";
      const moved = NodeChildProcess.spawnSync(process.execPath, [
        ...args,
        "--request",
        id,
        "--target",
        "a".repeat(40),
      ]);
      NodeAssert.strict.equal(moved.status, 0, moved.stderr.toString());
      const result = json(NodePath.join(root, "update", `${id}.json`));
      NodeAssert.strict.equal(result.status, "skipped");
      NodeAssert.strict.match(result.reason, /main changed/);
    });

    await withTempDir("nuko-git-failure-", async (root) => {
      const exitCode = process.exitCode;
      try {
        const repo = initGitRepo(NodePath.join(root, "repo"));
        const remote =
          "https://x-access-token:ghp_secret1234567890@127.0.0.1:1/nuko.git?access_token=querysecret987";
        await job(root, "update", async ({ step }) => {
          step("Fetch Nuko main");
          gitFetch(repo, "--no-tags", remote, "main");
        });
        const last = json(NodePath.join(root, "update", "last.json"));
        const log = NodeFS.readFileSync(last.logPath, "utf8");
        NodeAssert.strict.equal(last.status, "failed");
        NodeAssert.strict.match(last.reason, /^git failed \(128\): fatal: unable to access/);
        NodeAssert.strict.match(
          log,
          /\$ git fetch --no-tags https:\/\/\*\*\*@127\.0\.0\.1:1\/nuko\.git\?access_token=\*\*\* main/,
        );
        NodeAssert.strict.doesNotMatch(JSON.stringify(last) + log, /ghp_|secret/);
      } finally {
        process.exitCode = exitCode;
      }
    });

    await withTempDir("nuko-requeue-", async (root) => {
      const id = "nuko-00000000-0000-4000-8000-000000000003";
      using holder = new NodeSqlite.DatabaseSync(NodePath.join(root, "maintenance.sqlite"));
      holder.exec("BEGIN EXCLUSIVE");
      let requeued = 0;
      await job(root, "update", async () => NodeAssert.fail("ran while locked"), {
        request: id,
        requeue: () => (requeued += 1),
      });
      NodeAssert.strict.equal(requeued, 1);
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(root, "update", `${id}.json`)),
        false,
      );
    });
  },
);

NodeTest.test(
  "restartMoment and nextQuietTime schedule quiet restarts across normal and DST days",
  () => {
    const now = Date.now();
    const base = { busy: 2, resumable: false, requested: false, now, quietAt: now + 3_600_000 };
    for (const [patch, expected] of [
      [{}, "wait"],
      [{ busy: 0 }, "idle"],
      [{ resumable: true }, "resumable"],
      [{ resumable: true, requested: true }, "requested"],
      [{ requested: true }, "wait"],
      [{ now: base.quietAt }, "quiet time"],
    ]) {
      NodeAssert.strict.equal(restartMoment({ ...base, ...patch }), expected);
    }

    const at = (day, h, m = 0) => new Date(2026, 11, day, h, m);
    for (const [input, env, expected] of [
      [at(3, 15), {}, at(4, 4)],
      [at(3, 3, 59), {}, at(3, 4)],
      [at(3, 4), {}, at(3, 4)],
      [at(3, 15), { NUKO_UPDATE_QUIET_TIME: "23:30" }, at(3, 23, 30)],
      [at(3, 15), { NUKO_UPDATE_QUIET_TIME: "4am" }, at(4, 4)],
    ]) {
      NodeAssert.strict.deepEqual(nextQuietTime(input, env), expected);
    }

    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      NodeAssert.strict.deepEqual(
        nextQuietTime(new Date(2026, 2, 8, 3, 45), { NUKO_UPDATE_QUIET_TIME: "02:30" }),
        new Date(2026, 2, 9, 2, 30),
      );
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  },
);

NodeTest.test("releaseWindow enforces release gap, manual override, and quiet-time window", () => {
  const d5 = (h, m = 0) => new Date(2026, 11, 5, h, m);
  const d6 = (h, m = 0) => new Date(2026, 11, 6, h, m);
  const env04 = { NUKO_UPDATE_QUIET_TIME: "04:00", NUKO_RELEASE_INTERVAL_HOURS: "6" };
  const env12 = { NUKO_UPDATE_QUIET_TIME: "12:00" };
  const check = (last, now, env, expected, requested = false) =>
    NodeAssert.strict.deepEqual(releaseWindow({ last, now, requested }, env), expected);
  check(d5(9), d5(14, 59), {}, { release: "later", due: d5(15) });
  check(d5(9), d5(10), { NUKO_RELEASE_INTERVAL_HOURS: "2" }, { release: "later", due: d5(11) });
  check(d5(9), d5(15), {}, { release: "now" });
  check(d5(9), d5(9, 10), { NUKO_RELEASE_INTERVAL_HOURS: "0" }, { release: "now" });
  check(undefined, d5(9, 10), {}, { release: "now" });
  check(d5(9), d5(9, 10), {}, { release: "now" }, true);
  check(d5(9), d5(11, 50), env12, { release: "later", due: d5(12) });
  check(d5(9), d5(12, 10), env12, { release: "quiet time" });
  check(d5(9), d5(13), env12, { release: "later", due: d5(15) });
  check(d5(21), d6(4, 10), env04, { release: "quiet time" });
  check(
    d5(21),
    d6(4, 10),
    { ...env04, NUKO_RELEASE_INTERVAL_HOURS: "0" },
    { release: "quiet time" },
  );
  check(d5(21), d6(4, 10), env04, { release: "now" }, true);
  check(undefined, d6(4, 10), env04, { release: "now" });
  check(d5(21), d6(3, 59), env04, { release: "now" });
  check(d5(21), d6(5), env04, { release: "now" });
  check(d5(21), d6(2, 15), env04, { release: "later", due: d6(3) });
  check(d5(23, 45), d6(4, 10), env04, { release: "quiet time" });
  check(d6(4, 5), d6(4, 10), env04, { release: "later", due: d6(10, 5) });
});

NodeTest.test("busy threads hold the catch-up back only until the night's quiet time", () => {
  withTempDir("nuko-catch-up-idle-", (root) => {
    const db = busyDatabase(root);
    try {
      const env = { NUKO_UPDATE_QUIET_TIME: "04:00" };
      const at = (hour, minute) => new Date(2026, 11, 7, hour, minute);
      NodeAssert.throws(
        () => assertIdle(root, false, undefined, undefined, at(1, 30), env),
        (error) => error instanceof Skip && /waiting until 04:00/.test(error.message),
      );
      // Past the quiet time it goes ahead and reports how many threads it went past.
      NodeAssert.strict.equal(assertIdle(root, false, undefined, undefined, at(4, 0), env), 2);
      // The catch-up's own agent holds it back whatever the time; another thread does not.
      NodeAssert.throws(
        () => assertIdle(root, false, undefined, "one", at(5, 0), env),
        (error) => error instanceof Skip && /catch-up agent is still working/.test(error.message),
      );
      NodeAssert.strict.equal(assertIdle(root, false, undefined, "three", at(5, 0), env), 2);
      db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed'");
      NodeAssert.strict.equal(assertIdle(root, false, undefined, undefined, at(1, 30), env), 0);
    } finally {
      db.close();
    }
  });
});

NodeTest.test(
  "waitForIdle holds non-resumable threads until quiet/idle, pauses only at restart, and handles resumable races",
  async () => {
    await withTempDir("nuko-wait-idle-", async (root) => {
      const db = busyDatabase(root);
      const later = () => new Date(Date.now() + 3_600_000);
      try {
        // Resumable threads confirm with one paused re-check.
        let checks = 0;
        NodeAssert.strict.equal(
          await waitForIdle(root, () => {}, { quietAt: later(), every: 1, poll: () => checks++ }),
          "resumable",
        );
        NodeAssert.strict.equal(checks, 2);
        NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), true);

        // An unresumable approval arriving during the paused check lifts the pause and waits.
        NodeFS.rmSync(restartPauseFile(root));
        checks = 0;
        await NodeAssert.rejects(
          waitForIdle(root, () => {}, {
            quietAt: later(),
            every: 1,
            poll: () => {
              checks += 1;
              if (checks === 2) {
                NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), true);
                db.exec(`INSERT INTO orchestration_v2_projection_runtime_requests
                (thread_id, kind, status, payload_json) VALUES
                ('two', 'command_approval', 'pending', '{"responseCapability":{"type":"live"}}')`);
              }
              if (checks === 3) {
                NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), false);
                throw new Error("still waiting");
              }
            },
          }),
          /still waiting/,
        );

        // A lapsed pause (host slept) is renewed and re-checked.
        db.exec("DELETE FROM orchestration_v2_projection_runtime_requests");
        const realNow = Date.now;
        let skew = 0;
        Date.now = () => realNow() + skew;
        try {
          checks = 0;
          NodeAssert.strict.equal(
            await waitForIdle(root, () => {}, {
              quietAt: new Date(realNow() + 3_600_000),
              every: 1,
              poll: () => {
                checks += 1;
                if (checks === 2) skew = RESTART_PAUSE_MS + 1_000;
              },
            }),
            "resumable",
          );
          NodeAssert.strict.equal(checks, 3);
          NodeAssert.ok(json(restartPauseFile(root)).until > Date.now());
        } finally {
          Date.now = realNow;
        }

        // Opting out of continuation holds without pausing until quiet time or idle.
        resumeLaunches(root);
        stopContinuing(root);
        checks = 0;
        await NodeAssert.rejects(
          waitForIdle(root, () => {}, {
            quietAt: later(),
            every: 1,
            poll: () => {
              NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), false);
              if (++checks === 5) throw new Error("still waiting");
            },
          }),
          /still waiting/,
        );
        NodeAssert.strict.equal(
          await waitForIdle(root, () => {}, { quietAt: new Date(Date.now() + 20), every: 1 }),
          "quiet time",
        );
        const { until } = json(restartPauseFile(root));
        NodeAssert.ok(until > Date.now() && until <= Date.now() + RESTART_PAUSE_MS);
        resumeLaunches(root);
        NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), false);

        checks = 0;
        NodeAssert.strict.equal(
          await waitForIdle(root, () => {}, {
            quietAt: later(),
            every: 1,
            poll: () => {
              if (++checks === 2)
                db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed'");
            },
          }),
          "idle",
        );
        NodeAssert.strict.equal(checks, 3);
      } finally {
        db.close();
      }
    });
  },
);

NodeTest.test(
  "waitForIdle adopts matching update requests, yields to newer commits, and honors per-project opt-out",
  async () => {
    await withTempDir("nuko-wait-req-", async (root) => {
      const db = busyDatabase(root);
      const commit = "a".repeat(40);
      const newer = "b".repeat(40);
      const id = "nuko-00000000-0000-4000-8000-000000000002";
      const mailbox = NodePath.join(root, "update", "request");
      const later = () => new Date(Date.now() + 3_600_000);
      try {
        // Per-project continuation settings.
        NodeAssert.strict.equal(continuesAfterRestart(root, ["p1", "p2"]), true);
        NodeFS.writeFileSync(
          NodePath.join(root, "userdata", "settings.json"),
          JSON.stringify({
            continueThreadsAfterServerUpdate: false,
            projectSettingsOverrides: { p1: { continueThreadsAfterServerUpdate: true } },
          }),
        );
        NodeAssert.strict.equal(continuesAfterRestart(root, ["p1"]), true);
        NodeAssert.strict.equal(continuesAfterRestart(root, ["p1", "p2"]), false);
        await NodeAssert.rejects(
          waitForIdle(root, () => {}, {
            requested: () => true,
            quietAt: later(),
            every: 1,
            requestLimit: 20,
          }),
          /after 2 hours/,
        );

        // Mismatched commit stays unclaimed; requestWatch yields to newer commit.
        NodeFS.writeFileSync(mailbox, `${id}\n${newer}\n`);
        NodeAssert.strict.equal(takeRequest(root, commit, 4242), undefined);
        NodeAssert.strict.equal(NodeFS.existsSync(mailbox), true);
        const watch = requestWatch(root, commit, 4242, {
          adopted: false,
          adopt: () => NodeAssert.fail("adopted another commit's request"),
          note: () => {},
        });
        await NodeAssert.rejects(
          waitForIdle(root, () => {}, {
            ...watch,
            quietAt: later(),
            every: 1,
            poll: () => watch.poll(),
          }),
          /newer Nuko is waiting/,
        );
        NodeAssert.strict.equal(
          NodeFS.existsSync(NodePath.join(root, "update", "claim-4242")),
          false,
        );

        // Matching commit is adopted and clears progress on completion.
        NodeFS.rmSync(NodePath.join(root, "userdata", "settings.json"));
        NodeFS.writeFileSync(mailbox, `${id}\n${commit}\n`);
        let adopted = false;
        await job(root, "update", async ({ step, adopt }) => {
          NodeAssert.strict.equal(
            await waitForIdle(root, step, {
              quietAt: later(),
              requested: () => adopted,
              every: 1,
              poll: () => {
                const next = takeRequest(root, commit, 4242);
                if (next === undefined) return;
                adopted = true;
                adopt(next);
              },
            }),
            "requested",
          );
        });
        NodeAssert.strict.equal(NodeFS.existsSync(mailbox), false);
        NodeAssert.strict.equal(
          NodeFS.existsSync(NodePath.join(root, "update", "claim-4242")),
          true,
        );
        NodeAssert.strict.equal(json(NodePath.join(root, "update", `${id}.json`)).status, "ok");
        NodeAssert.strict.equal(
          NodeFS.existsSync(NodePath.join(root, "update", `${id}.progress.json`)),
          false,
        );
      } finally {
        db.close();
      }
    });
  },
);

NodeTest.test(
  "busyThreads counts approvals, background work, and continuation refusals against one DB",
  () => {
    withTempDir("nuko-busy-db-", (root) => {
      const db = busyDatabase(root);
      try {
        const continued = () => busyThreads(root).map((t) => t.continued);
        NodeAssert.strict.deepEqual(continued(), [true, true]);

        // Independent SQL restart-refusal rows tested against the single DB with paired rollbacks.
        const refusals = [
          [
            `UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.snoozedUntil', '2999-01-01T00:00:00.000Z')`,
            `UPDATE orchestration_v2_projection_threads SET payload_json = json_remove(payload_json, '$.snoozedUntil')`,
          ],
          [
            `UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.settledOverride', 'settled')`,
            `UPDATE orchestration_v2_projection_threads SET payload_json = json_remove(payload_json, '$.settledOverride')`,
          ],
          [
            "UPDATE orchestration_v2_projection_threads SET archived_at = '2026-12-03T10:00:00Z'",
            "UPDATE orchestration_v2_projection_threads SET archived_at = NULL",
          ],
          [
            "UPDATE orchestration_v2_projection_provider_turns SET status = 'completed'",
            "UPDATE orchestration_v2_projection_provider_turns SET status = 'running' WHERE provider_turn_id IN ('u1', 'u2')",
          ],
          [
            `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.strength', 'weak')`,
            `UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.nativeThreadRef.strength', 'strong')`,
          ],
          [
            "UPDATE orchestration_v2_projection_provider_threads SET owner_node_id = 'node-1'",
            "UPDATE orchestration_v2_projection_provider_threads SET owner_node_id = NULL",
          ],
          [
            "UPDATE orchestration_v2_projection_provider_sessions SET status = 'stopped'",
            "UPDATE orchestration_v2_projection_provider_sessions SET status = CASE provider_session_id WHEN 's2' THEN 'running' ELSE 'ready' END",
          ],
          [
            `UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.providerInstanceId', 'claude')`,
            `UPDATE orchestration_v2_projection_runs SET payload_json = CASE run_id WHEN 'r2' THEN '{}' ELSE json_set(payload_json, '$.providerInstanceId', 'codex') END`,
          ],
          [
            `INSERT INTO orchestration_v2_projection_runtime_requests VALUES
            ('one', 'command_approval', 'expired', '{"responseCapability":{"type":"not_resumable"}}', 'u1'),
            ('two', 'command_approval', 'expired', '{"responseCapability":{"type":"not_resumable"}}', 'u2')`,
            "DELETE FROM orchestration_v2_projection_runtime_requests",
          ],
        ];
        for (const [apply, revert] of refusals) {
          db.exec(apply);
          try {
            NodeAssert.strict.deepEqual(continued(), [false, false], apply);
          } finally {
            db.exec(revert);
          }
          NodeAssert.strict.deepEqual(continued(), [true, true], revert);
        }
        // Expired snooze does not block continuation.
        db.exec(
          `UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.snoozedUntil', '2000-01-01T00:00:00.000Z')`,
        );
        NodeAssert.strict.deepEqual(continued(), [true, true]);

        // Live approvals & pending secret requests block continuation; message-capability ones do not.
        db.exec(`INSERT INTO orchestration_v2_projection_runtime_requests
          (thread_id, kind, status, payload_json) VALUES
        ('one', 'command_approval', 'pending', '{"responseCapability":{"type":"live"}}'),
        ('two', 'command_approval', 'pending', '{"responseCapability":{"type":"message"}}');`);
        NodeAssert.strict.deepEqual(busyThreads(root), [
          { project: "p1", continued: false },
          { project: "p2", continued: true },
        ]);
        db.exec(`DELETE FROM orchestration_v2_projection_runtime_requests;
        INSERT INTO orchestration_v2_projection_turn_items (thread_id, type, status, payload_json)
          VALUES ('two', 'secret_request', 'running', '{"secretStatus":"pending"}');`);
        NodeAssert.strict.deepEqual(continued(), [true, false]);

        // Completed runs with unawaited background tasks or native subagents stay busy; awaited or app_owned delegate continue; held queues/deleted threads are idle.
        db.exec(`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = '2026-12-03T10:05:00Z';
        DELETE FROM orchestration_v2_projection_turn_items;
        INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json)
          VALUES ('r5', 'two', 2, 'queued', '{"queueHeld":true}');`);
        NodeAssert.strict.deepEqual(busyThreads(root), []);

        db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json,
          '$.pendingBackgroundTasks', json('[{"taskId":"t1","kind":"command"}]')) WHERE thread_id = 'two';
        INSERT INTO orchestration_v2_projection_turn_items (thread_id, type, status, payload_json)
          VALUES ('three', 'subagent', 'running', '{"origin":"app_owned","childThreadId":"four"}');`);
        NodeAssert.strict.deepEqual(busyThreads(root), [
          { project: "p1", continued: true },
          { project: "p2", continued: false },
        ]);
        db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json,
        '$.pendingBackgroundTasks[0].awaited', json('true')) WHERE thread_id = 'two';`);
        NodeAssert.strict.deepEqual(busyThreads(root), [
          { project: "p1", continued: true },
          { project: "p2", continued: true },
        ]);
        db.exec(`UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'r3';
        UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json,
          '$.settledOverride', 'settled') WHERE thread_id = 'two';
        UPDATE orchestration_v2_projection_provider_sessions SET status = 'stopped'
          WHERE provider_session_id = 's2';
        INSERT INTO orchestration_v2_projection_turn_items (thread_id, type, status, payload_json, run_id)
          VALUES ('two', 'command_execution', 'running', '{}', 'r3');`);
        NodeAssert.strict.deepEqual(busyThreads(root), [{ project: "p1", continued: true }]);
        db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json,
          '$.pendingBackgroundTasks[1]', json('{"taskId":"t2","kind":"subagent"}')) WHERE thread_id = 'two';`);
        NodeAssert.strict.deepEqual(busyThreads(root), [
          { project: "p1", continued: true },
          { project: "p2", continued: false },
        ]);
        db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at = 'now'");
        NodeAssert.strict.deepEqual(busyThreads(root), []);
      } finally {
        db.close();
      }
    });
  },
);

NodeTest.test(
  "routine prepare skipped on lock, and accept ignores finished cycles/busy threads while failing when locked",
  () => {
    withTempDir("nuko-lock-skip-", (dir) => {
      const { sandbox, phase, cycle } = catchUpSandbox(dir, { conflict: true });
      using lock = new NodeSqlite.DatabaseSync(NodePath.join(sandbox, "maintenance.sqlite"));
      lock.exec("BEGIN EXCLUSIVE");
      const started = cycle();
      const res = phase("prepare", { T3CODE_THREAD_ID: "routine-worker" });
      NodeAssert.strict.equal(res.status, 0, res.stderr);
      const attempt = json(NodePath.join(sandbox, "catch-up", "attempt.json"));
      NodeAssert.strict.equal(attempt.status, "skipped");
      NodeAssert.strict.equal(attempt.threadId, "routine-worker");
      const [own] = NodeFS.readdirSync(NodePath.join(sandbox, "catch-up", "attempts"));
      NodeAssert.deepStrictEqual(
        json(NodePath.join(sandbox, "catch-up", "attempts", own)),
        attempt,
      );
      NodeAssert.ok([started, cycle()].includes(attempt.cycle));
    });

    withTempDir("nuko-accept-cycle-", (dir) => {
      const { sandbox, phase, cycle } = catchUpSandbox(dir, { conflict: false });
      const folder = NodePath.join(sandbox, "catch-up");
      const priorLast = {
        id: "00000000-0000-4000-8000-000000000099",
        night: "2026-12-03",
        cycle: cycle(),
        at: new Date().toISOString(),
        status: "failed",
        step: "Merge upstream main",
        reason: "earlier failure",
        logPath: "/tmp/prior.log",
        commit: null,
        upstream: { main: null },
      };
      NodeFS.writeFileSync(NodePath.join(folder, "last.json"), JSON.stringify(priorLast));
      busyDatabase(sandbox).close();
      NodeFS.writeFileSync(
        NodePath.join(folder, "prepared.json"),
        JSON.stringify({
          repo: "/nonexistent/other-checkout",
          cycle: cycle(),
          night: "2026-12-03",
        }),
      );
      NodeAssert.match(phase("fallback").stderr, /belongs to another repository/);

      const okRun = phase("accept", { T3CODE_THREAD_ID: "caller-thread" });
      NodeAssert.strict.equal(okRun.status, 0, okRun.stderr);
      NodeAssert.match(okRun.stdout, /Nothing to accept/);
      NodeAssert.deepStrictEqual(json(NodePath.join(folder, "last.json")), priorLast);
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(folder, "attempt.json")), false);

      // Locked accept exits non-zero rather than silently succeeding.
      {
        using lock = new NodeSqlite.DatabaseSync(NodePath.join(sandbox, "maintenance.sqlite"));
        lock.exec("BEGIN EXCLUSIVE");
        const locked = phase("accept");
        NodeAssert.strict.equal(locked.status, 1);
        NodeAssert.match(locked.stderr, /Another maintenance job is running/);
      }

      // Failing accept leaves last.json and maintenance-failures untouched.
      NodeFS.writeFileSync(
        NodePath.join(folder, "accepted.json"),
        JSON.stringify({ commit: "a".repeat(40), upstream: { main: "b".repeat(40) } }),
      );
      NodeAssert.strict.equal(phase("accept", { T3CODE_THREAD_ID: "caller-thread" }).status, 1);
      NodeAssert.deepStrictEqual(json(NodePath.join(folder, "last.json")), priorLast);
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(sandbox, "maintenance-failures")),
        false,
      );
    });
  },
);

NodeTest.test(
  "containedUpstream, publishAcceptance, and publishCatchUp acceptance lease invariants",
  async () => {
    withTempDir("nuko-contained-", (repo) => {
      initGitRepo(repo);
      const base = commitFile(repo, "base.txt", "base\n");
      const u1 = commitFile(repo, "u.txt", "u1\n");
      const u2 = commitFile(repo, "u.txt", "u2\n");
      const u3 = commitFile(repo, "u.txt", "u3\n");
      git(repo, "reset", "--hard", base);
      git(repo, "merge", "--no-ff", "--no-edit", u2);
      const nukoMain = commitFile(repo, "nuko.txt", "nuko work\n");

      NodeAssert.strict.equal(containedUpstream(repo, nukoMain, u3, u1), u2);
      NodeAssert.strict.equal(containedUpstream(repo, nukoMain, u3, u2), undefined);

      git(repo, "reset", "--hard", base);
      const otherAccepted = commitFile(repo, "other.txt", "other\n");
      NodeAssert.strict.throws(
        () => containedUpstream(repo, nukoMain, u3, otherAccepted),
        /does not include the last accepted commit/,
      );

      // Criss-cross merge bases.
      git(repo, "reset", "--hard", base);
      const branchA = commitFile(repo, "a.txt", "a\n");
      git(repo, "reset", "--hard", base);
      const branchB = commitFile(repo, "b.txt", "b\n");
      git(repo, "merge", "--no-ff", "--no-edit", branchA);
      const upstreamMerged = git(repo, "rev-parse", "HEAD");
      git(repo, "reset", "--hard", branchA);
      git(repo, "merge", "--no-ff", "--no-edit", branchB);
      const nukoBoth = git(repo, "rev-parse", "HEAD");
      NodeAssert.strict.throws(
        () => containedUpstream(repo, nukoBoth, upstreamMerged, base),
        /2 merge bases/,
      );
      NodeAssert.strict.equal(
        containedUpstream(repo, nukoBoth, upstreamMerged, upstreamMerged),
        undefined,
      );
    });

    await withTempDir("nuko-publish-acceptance-", async (dir) => {
      const box = publishSandbox(dir);
      git(box.repo, "push", "origin", `${box.merged}:refs/heads/main`);
      const mainBefore = box.tip();
      git(box.repo, "checkout", "--detach", box.upstreamMain);
      const newerUpstream = commitFile(box.repo, "later-upstream.txt", "later\n");
      git(box.repo, "checkout", "main");

      NodeAssert.strict.throws(
        () => verifyUpdate(box.repo, box.merged, { main: newerUpstream }, { main: box.base }),
        /unaccepted/,
      );
      publishAcceptance(box.repo, box.merged, box.upstreamMain, undefined, "2026-12-15");
      NodeAssert.strict.equal(box.tip(), mainBefore);
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const first = readAcceptance(box.repo, box.sandbox);
      NodeAssert.deepStrictEqual(first.record, {
        commit: box.merged,
        upstream: { main: box.upstreamMain },
        night: "2026-12-15",
      });

      const followUp = commitFile(box.repo, "nuko-only.txt", "nuko follow-up\n");
      git(box.repo, "push", "origin", "main");
      verifyUpdate(box.repo, followUp, { main: newerUpstream }, first.record.upstream);
      NodeAssert.strict.throws(
        () => verifyUpdate(box.repo, newerUpstream, { main: newerUpstream }, first.record.upstream),
        /unaccepted/,
      );

      // Stale lease rejected; valid lease chains without pushing local annotated tags.
      NodeAssert.strict.throws(
        () => publishAcceptance(box.repo, followUp, box.upstreamMain, undefined, "2026-12-15"),
        (err) =>
          /stale info/.test(commandLog(err) ?? "") && commandLog(err)?.includes(acceptanceRef),
      );
      git(box.repo, "config", "push.followTags", "true");
      git(box.repo, "tag", "-a", "v-local-tag", "-m", "local tag", followUp);
      publishAcceptance(box.repo, followUp, box.upstreamMain, first.ref, "2026-12-15");
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const second = readAcceptance(box.repo, box.sandbox);
      NodeAssert.strict.equal(git(box.repo, "rev-parse", `${second.ref}^2`), first.ref);
      NodeAssert.strict.equal(git(box.origin, "tag", "-l"), "");
    });

    await withTempDir("nuko-publish-refresh-", async (dir) => {
      const box = publishSandbox(dir);
      publishAcceptance(box.repo, box.base, box.base, undefined, "2026-12-15");
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const initial = readAcceptance(box.repo, box.sandbox);
      const landed = box.land("worker.txt", "landed while nightly verified\n");
      gitFetch(box.repo, "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
      publishAcceptance(box.repo, landed, box.base, initial.ref, "2026-12-15");
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const concurrent = readAcceptance(box.repo, box.sandbox);

      const published = await publishCatchUp({
        ...publishOptions(box, async (main) => {
          git(box.repo, "merge", "--no-ff", "--no-edit", main);
          return { commit: git(box.repo, "rev-parse", "HEAD") };
        }),
        acceptance: initial.ref,
      });
      NodeAssert.ok("commit" in published);
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const finalAcc = readAcceptance(box.repo, box.sandbox);
      NodeAssert.strict.equal(git(box.repo, "rev-parse", `${finalAcc.ref}^2`), concurrent.ref);

      // Refuses to regress a newer accepted upstream commit.
      git(box.repo, "checkout", "--detach", box.upstreamMain);
      const newerUpstream = commitFile(box.repo, "newer-up.txt", "newer upstream\n");
      git(box.repo, "checkout", "main");
      git(box.repo, "merge", "--no-ff", "--no-edit", newerUpstream);
      const mainWithNewer = git(box.repo, "rev-parse", "HEAD");
      git(box.repo, "push", "origin", `${mainWithNewer}:refs/heads/main`);
      publishAcceptance(box.repo, mainWithNewer, newerUpstream, finalAcc.ref, "2026-12-15");
      await NodeAssert.rejects(
        publishCatchUp({
          ...publishOptions(box, async () => NodeAssert.fail("Should not absorb")),
          commit: mainWithNewer,
          base: mainWithNewer,
          upstreamMain: box.upstreamMain,
          acceptance: finalAcc.ref,
        }),
        /newer upstream main commit/,
      );
    });
  },
);

function verifiableCatchUpSandbox(sandbox) {
  const work = initGitRepo(NodePath.join(sandbox, "work"));
  const write = (rel, content) => {
    const target = NodePath.join(work, rel);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content);
  };
  write(".gitignore", "node_modules/\n");
  write(
    "package.json",
    JSON.stringify({ name: "nuko-stub", engines: { node: process.versions.node } }) + "\n",
  );
  write(
    "apps/server/src/persistence/Migrations.ts",
    `export const MIGRATIONS = [\n  [1, "init"],\n] as const;\n`,
  );
  write(
    "apps/server/src/persistence/Sqlite.ts",
    `import { DatabaseSync } from "node:sqlite";
export function layerFromPath(file) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT OR IGNORE INTO effect_sql_migrations VALUES (1, 'init'); CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);");
  db.close();
  return { pipe: () => ({}) };
}\n`,
  );
  write(
    "apps/server/dist/bin.mjs",
    `import * as FS from "node:fs"; import * as HTTP from "node:http"; import * as Path from "node:path"; import { DatabaseSync } from "node:sqlite";
const baseDir = process.argv[process.argv.indexOf("--base-dir") + 1];
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const userdata = Path.join(baseDir, "userdata");
FS.mkdirSync(userdata, { recursive: true });
const db = new DatabaseSync(Path.join(userdata, "statev2.sqlite"));
db.exec("CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT OR IGNORE INTO effect_sql_migrations VALUES (1, 'init'); CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT); INSERT OR IGNORE INTO orchestration_v2_projection_threads VALUES ('t1', NULL);");
db.close();
const server = HTTP.createServer((_req, res) => { res.statusCode = 200; res.end("ok"); });
server.listen(port, "127.0.0.1", () => FS.writeFileSync(Path.join(userdata, "server-runtime.json"), JSON.stringify({ pid: process.pid, port })));
process.on("SIGTERM", () => server.close(() => process.exit(0)));\n`,
  );
  write("apps/server/dist/client/index.html", "<!doctype html>\n");
  write("scripts/nuko/stub.test.ts", "export const ok = true;\n");
  git(work, "add", "-A");
  git(work, "commit", "-m", "base");
  const baseUpstream = git(work, "rev-parse", "HEAD");

  const stubModules = NodePath.join(sandbox, "stub-node-modules");
  for (const [rel, body] of [
    [
      "effect/Effect.js",
      "export const scoped = (x) => x; export const runPromise = async () => {};",
    ],
    ["effect/Layer.js", "export const build = (x) => x; export const provide = () => (x) => x;"],
    [
      "effect/package.json",
      JSON.stringify({
        name: "effect",
        type: "module",
        exports: { "./Effect": "./Effect.js", "./Layer": "./Layer.js" },
      }),
    ],
    ["@effect/platform-node/NodeServices.js", "export const layer = {};"],
    [
      "@effect/platform-node/package.json",
      JSON.stringify({
        name: "@effect/platform-node",
        type: "module",
        exports: { "./NodeServices": "./NodeServices.js" },
      }),
    ],
  ]) {
    const dest = NodePath.join(stubModules, rel);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.writeFileSync(dest, body);
  }
  const binDir = NodePath.join(sandbox, "bin");
  NodeFS.mkdirSync(binDir);
  const vpLog = NodePath.join(sandbox, "vp.log");
  NodeFS.writeFileSync(
    NodePath.join(binDir, "vp"),
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "${vpLog}"
if [[ "$1" == "i" ]]; then mkdir -p apps/server/node_modules && cp -R "${stubModules}/." apps/server/node_modules/; fi
if [[ "$1" == "run" && "\${2:-}" == "check:changed" ]]; then
  if [[ "\${FAIL_CHECK_CHANGED:-}" == "1" ]]; then echo "simulated failure" >&2; exit 1; fi
  if [[ -n "\${ON_CHECK_CHANGED_HOOK:-}" && -x "\${ON_CHECK_CHANGED_HOOK}" ]]; then "\${ON_CHECK_CHANGED_HOOK}"; fi
fi\n`,
    { mode: 0o700 },
  );
  return { sandbox, work, baseUpstream, binDir, vpLog };
}

NodeTest.test(
  "end-to-end catch-up accept (failure, dry-run, publish, race) and nightly publish checkBase preservation",
  { skip: NodePath.sep === "\\" },
  () => {
    withTempDir("nuko-e2e-catch-up-", (dir) => {
      const { sandbox, work, baseUpstream, binDir, vpLog } = verifiableCatchUpSandbox(dir);
      const acceptedMain = commitFile(work, "nuko-1.txt", "nuko 1\n");
      git(work, "reset", "--hard", baseUpstream);
      const u1 = commitFile(work, "up.txt", "u1\n");
      const u2 = commitFile(work, "up.txt", "u2\n");
      const u3 = commitFile(work, "up.txt", "u3\n");
      git(work, "reset", "--hard", acceptedMain);
      git(work, "merge", "--no-ff", "--no-edit", u1);
      const manualMergedMain = git(work, "rev-parse", "HEAD");

      const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
      const upstream = initGitRepo(NodePath.join(sandbox, "upstream.git"), true);
      git(work, "push", origin, `${manualMergedMain}:refs/heads/main`);
      git(work, "push", upstream, `${u2}:refs/heads/main`);
      const repo = cloneOrigin(sandbox, origin, upstream, {
        commit: acceptedMain,
        upstream: { main: baseUpstream },
      });
      const runTool = (phaseName, extraArgs = [], extraEnv = {}) =>
        spawnCatchUp(sandbox, repo, phaseName, extraArgs, {
          VITE_PLUS_BIN_DIR: binDir,
          NUKO_NODE: process.execPath,
          ...extraEnv,
        });

      // 1. Failing check and dry-run leave acceptanceRef absent; dry-run checks against acceptedMain.
      NodeAssert.strict.equal(runTool("accept", [], { FAIL_CHECK_CHANGED: "1" }).status, 1);
      NodeAssert.notStrictEqual(
        run(origin, "git", ["rev-parse", "--verify", acceptanceRef]).status,
        0,
      );

      NodeFS.rmSync(vpLog, { force: true });
      const dry = runTool("accept", ["--dry-run"]);
      NodeAssert.strict.equal(dry.status, 0, dry.stderr);
      NodeAssert.match(
        NodeFS.readFileSync(vpLog, "utf8"),
        new RegExp(`run check:changed ${acceptedMain}`),
      );
      NodeAssert.notStrictEqual(
        run(origin, "git", ["rev-parse", "--verify", acceptanceRef]).status,
        0,
      );

      // 2. Publish accepts contained u1 (not unmerged u2) and unblocks verifyUpdate.
      const published = runTool("accept");
      NodeAssert.strict.equal(published.status, 0, published.stderr);
      gitFetch(repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const recorded = readAcceptance(repo, sandbox);
      NodeAssert.deepStrictEqual(recorded.record, {
        commit: manualMergedMain,
        upstream: { main: u1 },
        night: recorded.record.night,
      });
      NodeAssert.match(recorded.record.night, /^\d{4}-\d{2}-\d{2}$/);
      verifyUpdate(repo, manualMergedMain, { main: u2 }, recorded.record.upstream);

      // 3. Nightly prepare/verify followed by a concurrent manual PR keeps checkBase fixed on publish.
      NodeAssert.strict.equal(runTool("prepare").status, 0);
      NodeAssert.strict.equal(
        json(NodePath.join(sandbox, "catch-up", "prepared.json")).checkBase,
        manualMergedMain,
      );
      NodeAssert.strict.equal(runTool("verify").status, 0);

      git(work, "reset", "--hard", manualMergedMain);
      git(work, "merge", "--no-ff", "--no-edit", u2);
      const mainWithU2 = git(work, "rev-parse", "HEAD");
      git(work, "push", origin, `${mainWithU2}:refs/heads/main`);
      NodeFS.rmSync(vpLog, { force: true });
      const nightlyPublished = runTool("publish");
      NodeAssert.strict.equal(nightlyPublished.status, 0, nightlyPublished.stderr);
      const nightlyLog = NodeFS.readFileSync(vpLog, "utf8");
      NodeAssert.match(nightlyLog, new RegExp(`run check:changed ${manualMergedMain}`));
      NodeAssert.doesNotMatch(nightlyLog, new RegExp(`run check:changed ${mainWithU2}`));

      // 4. Concurrent u4 landing during accept verification publishes current u3 merge and exits 1 naming acceptCommand.
      git(work, "fetch", origin, "main");
      git(work, "reset", "--hard", "FETCH_HEAD");
      git(work, "merge", "--no-ff", "--no-edit", u3);
      const mainWithU3 = git(work, "rev-parse", "HEAD");
      const u4 = (() => {
        git(work, "checkout", "--detach", u3);
        const c = commitFile(work, "up.txt", "u4\n");
        git(work, "checkout", "main");
        return c;
      })();
      git(work, "push", upstream, `${u3}:refs/heads/main`);
      git(work, "push", origin, `${mainWithU3}:refs/heads/main`);
      git(work, "merge", "--no-ff", "--no-edit", u4);
      const mainWithU4 = git(work, "rev-parse", "HEAD");
      const hook = NodePath.join(sandbox, "land-u4.sh");
      NodeFS.writeFileSync(
        hook,
        `#!/bin/bash\nset -euo pipefail\ngit -C "${work}" push "${upstream}" "${u4}:refs/heads/main" >/dev/null 2>&1\ngit -C "${work}" push "${origin}" "${mainWithU4}:refs/heads/main" >/dev/null 2>&1\n`,
        { mode: 0o700 },
      );
      const raced = runTool("accept", [], { ON_CHECK_CHANGED_HOOK: hook });
      NodeAssert.strict.equal(raced.status, 1);
      NodeAssert.ok(
        raced.stderr.includes(acceptCommand) && raced.stderr.includes(mainWithU4),
        raced.stderr,
      );
      gitFetch(repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const racedRecord = readAcceptance(repo, sandbox).record;
      NodeAssert.deepStrictEqual(racedRecord, {
        commit: mainWithU3,
        upstream: { main: u3 },
        night: racedRecord.night,
      });
      NodeAssert.match(racedRecord.night, /^\d{4}-\d{2}-\d{2}$/);
    });
  },
);

NodeTest.test(
  "a host with build hosts regenerates there and never installs, checks or tests itself",
  { skip: NodePath.sep === "\\" },
  () => {
    withTempDir("nuko-bot-host-catch-up-", (dir) => {
      const { sandbox, work, baseUpstream, binDir, vpLog } = verifiableCatchUpSandbox(dir);
      const textWithNulPast8000AndNonUtf8 = Buffer.concat([
        Buffer.from("a".repeat(9000)),
        Buffer.from([0, 0xff, 10]),
      ]);
      NodeFS.writeFileSync(NodePath.join(work, "odd.txt"), textWithNulPast8000AndNonUtf8);
      git(work, "add", "odd.txt");
      const acceptedMain = commitFile(work, "nuko-1.txt", "nuko 1\n");
      git(work, "reset", "--hard", baseUpstream);
      const u1 = commitFile(work, "up.txt", "u1\n");
      const u2 = commitFile(work, "up.txt", "u2\n");
      git(work, "reset", "--hard", acceptedMain);
      git(work, "merge", "--no-ff", "--no-edit", u1);
      const main = git(work, "rev-parse", "HEAD");
      const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
      const upstream = initGitRepo(NodePath.join(sandbox, "upstream.git"), true);
      git(work, "push", origin, `${main}:refs/heads/main`);
      git(work, "push", upstream, `${u2}:refs/heads/main`);
      const repo = cloneOrigin(sandbox, origin, upstream, {
        commit: acceptedMain,
        upstream: { main: baseUpstream },
      });

      // The build host: ssh runs its command here, with its own Vite+ and cache.
      const remoteBin = NodePath.join(sandbox, "remote-bin");
      const remoteLog = NodePath.join(sandbox, "remote-vp.log");
      NodeFS.mkdirSync(remoteBin);
      NodeFS.writeFileSync(
        NodePath.join(remoteBin, "vp"),
        `#!/bin/bash\necho "$*" >> ${JSON.stringify(remoteLog)}\nif [[ "$1" == i ]]; then echo regenerated >> pnpm-lock.yaml; fi\nif [[ "$2" == nuko:rebrand && -f fix.txt ]]; then cp fix.txt generated.txt; fi\n`,
        { mode: 0o755 },
      );
      const sshBin = NodePath.join(sandbox, "ssh-bin");
      NodeFS.mkdirSync(sshBin);
      NodeFS.writeFileSync(
        NodePath.join(sshBin, "ssh"),
        `#!/bin/bash
while [[ "$1" == -o ]]; do shift 2; done
if [[ "$1" != builder ]]; then echo "ssh: Could not resolve hostname $1" >&2; exit 255; fi
HOME=${JSON.stringify(NodePath.join(sandbox, "builder-home"))} VITE_PLUS_BIN_DIR=${JSON.stringify(remoteBin)} \\
  NUKO_BUILD_CACHE=${JSON.stringify(NodePath.join(sandbox, "builder-cache"))} exec bash -c "$2"\n`,
        { mode: 0o755 },
      );
      const runTool = (phaseName, hosts) =>
        spawnCatchUp(sandbox, repo, phaseName, [], {
          VITE_PLUS_BIN_DIR: binDir,
          NUKO_NODE: process.execPath,
          ...(hosts === undefined ? {} : { NUKO_BUILD_HOSTS: hosts }),
          PATH: `${sshBin}:${process.env.PATH}`,
        });
      const logOf = (ran) => NodeFS.readFileSync(ran.stdout.trim().split("\n").at(-1), "utf8");
      const hostRan = () => (NodeFS.existsSync(vpLog) ? NodeFS.readFileSync(vpLog, "utf8") : "");

      // Accepting reports a skip: no Mac or box can take the checks, and this host does not.
      const accepted = runTool("accept", "builder");
      NodeAssert.strict.equal(accepted.status, 1, accepted.stderr);
      NodeAssert.match(logOf(accepted), /does not run them itself/);
      NodeAssert.strict.equal(hostRan(), "");

      // Without a build host that answers, verify skips before regenerating anything.
      NodeAssert.strict.equal(runTool("prepare", "away").status, 0);
      const waiting = runTool("verify", "away");
      NodeAssert.strict.equal(waiting.status, 0, waiting.stderr);
      NodeAssert.match(logOf(waiting), /No build host could regenerate the merge/);
      NodeAssert.ok(!NodeFS.existsSync(remoteLog));

      // The build host regenerates, the change lands in the merge, and the checks still skip.
      const verified = runTool("verify", "away builder");
      NodeAssert.strict.equal(verified.status, 0, verified.stderr);
      NodeAssert.match(logOf(verified), /does not run them itself/);
      NodeAssert.deepStrictEqual(NodeFS.readFileSync(remoteLog, "utf8").trim().split("\n"), [
        "i --no-frozen-lockfile",
        "run nuko:rebrand",
        "run --filter @t3tools/web --filter @t3tools/mobile --filter @t3tools/desktop i18n:generate",
        "fmt apps/web/src/i18n/translations apps/mobile/src/i18n/translations apps/desktop/src/i18n/translations",
      ]);
      const { cwd } = json(NodePath.join(sandbox, "catch-up", "prepared.json"));
      NodeAssert.match(git(cwd, "show", "HEAD:pnpm-lock.yaml"), /regenerated$/);
      NodeAssert.strict.equal(git(cwd, "status", "--porcelain"), "");
      NodeAssert.strict.equal(hostRan(), "");

      // The agent's unstaged fix reaches the build host, and an agent's own run of the script
      // reads the host's settings from service.env without replacing its launcher's PATH.
      const oddFixed = Buffer.concat([textWithNulPast8000AndNonUtf8, Buffer.from("fixed\n")]);
      NodeFS.writeFileSync(NodePath.join(cwd, "fix.txt"), oddFixed);
      NodeFS.writeFileSync(NodePath.join(cwd, "odd.txt"), oddFixed);
      NodeFS.writeFileSync(
        NodePath.join(sandbox, "service.env"),
        "NUKO_BUILD_HOSTS=builder\nPATH=/usr/bin:/bin\n",
      );
      const fixed = runTool("verify", undefined);
      NodeAssert.strict.equal(fixed.status, 0, fixed.stderr);
      NodeAssert.match(logOf(fixed), /does not run them itself/);
      for (const file of ["odd.txt", "generated.txt"])
        NodeAssert.deepStrictEqual(
          NodeChildProcess.execFileSync("git", ["show", `HEAD:${file}`], { cwd }),
          oddFixed,
        );
      NodeAssert.strict.equal(hostRan(), "");
      // The build host keeps no checkout or change from the run.
      NodeAssert.deepStrictEqual(
        NodeFS.readdirSync(NodePath.join(sandbox, "builder-cache")).filter((name) =>
          name.startsWith("regenerate-"),
        ),
        [],
      );
    });
  },
);

/** A stub regression runner: fails when FAIL_REGRESSION is set, and logs each run. */
const stubRegressionRunner = `import * as FS from "node:fs";
const report = process.argv[process.argv.indexOf("--report") + 1];
const files = ["scripts/nuko/approvals.regression.test.ts"];
const failed = process.env.FAIL_REGRESSION === "1" ? 1 : 0;
if (process.env.REGRESSION_LOG) FS.appendFileSync(process.env.REGRESSION_LOG, "ran\\n");
FS.writeFileSync(report, JSON.stringify({ ok: !failed, files: files.length, ranFiles: files, passed: files.length - failed, failed, knownFailures: 0 }));
if (failed) { console.error("FAIL scripts/nuko/approvals.regression.test.ts: the approval card answered twice"); process.exit(1); }
`;

NodeTest.test(
  "verify runs the regression suite and the t3 tests, and a red suite goes to the agent unpublished",
  { skip: NodePath.sep === "\\" },
  (t) => {
    withTempDir("nuko-regression-gate-", (dir) => {
      const { sandbox, work, baseUpstream, binDir, vpLog } = verifiableCatchUpSandbox(dir);
      const upstreamTip = commitFile(work, "up.txt", "upstream\n");
      git(work, "reset", "--hard", baseUpstream);
      commitFile(work, regressionRunner, stubRegressionRunner);
      commitFile(work, "scripts/nuko/approvals.regression.test.ts", "export {};\n");
      const mainTip = commitFile(work, "apps/server/src/stub.test.ts", "export {};\n");
      const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
      const upstream = initGitRepo(NodePath.join(sandbox, "upstream.git"), true);
      git(work, "push", origin, `${mainTip}:refs/heads/main`);
      git(work, "push", upstream, `${upstreamTip}:refs/heads/main`);
      const repo = cloneOrigin(sandbox, origin, upstream, {
        commit: baseUpstream,
        upstream: { main: baseUpstream },
      });
      const regressionLog = NodePath.join(sandbox, "regression.log");
      const runTool = (phaseName, extraEnv = {}) =>
        spawnCatchUp(sandbox, repo, phaseName, [], {
          VITE_PLUS_BIN_DIR: binDir,
          NUKO_NODE: process.execPath,
          REGRESSION_LOG: regressionLog,
          ...extraEnv,
        });
      const folder = NodePath.join(sandbox, "catch-up");
      const started = catchUpCycle(new Date());

      const red = runTool("fallback", { FAIL_REGRESSION: "1" });
      if (catchUpCycle(new Date()) !== started)
        return t.skip("The run crossed into the next catch-up cycle.");
      NodeAssert.strict.equal(red.status, 1, red.stderr);
      NodeAssert.match(red.stderr, /Could not start the catch-up agent/);
      const log = NodeFS.readFileSync(red.stdout.trim().split("\n").at(-1), "utf8");
      NodeAssert.match(
        log,
        /Starting the catch-up routine's agent for the failed check "Run the regression suite"/,
      );
      NodeAssert.match(log, /approval card answered twice/);
      NodeAssert.strict.equal(json(NodePath.join(folder, "prepared.json")).verdict.passed, false);
      NodeAssert.strict.match(runTool("publish").stderr, /Verify must pass before publishing/);
      NodeAssert.strict.equal(git(origin, "rev-parse", "refs/heads/main"), mainTip);

      NodeFS.rmSync(vpLog, { force: true });
      const verified = runTool("verify");
      NodeAssert.strict.equal(verified.status, 0, verified.stderr);
      NodeAssert.strict.equal(NodeFS.readFileSync(regressionLog, "utf8"), "ran\nran\n");
      NodeAssert.match(
        NodeFS.readFileSync(vpLog, "utf8"),
        /^test run apps\/server\/src\/stub\.test\.ts$/m,
      );

      // A verdict from a script that did not run the suite is not enough to publish.
      const stateFile = NodePath.join(folder, "prepared.json");
      const state = json(stateFile);
      NodeFS.writeFileSync(
        stateFile,
        JSON.stringify({ ...state, verdict: { ...state.verdict, regressionChecked: undefined } }),
      );
      NodeAssert.match(runTool("publish").stderr, /Verify must pass before publishing/);
      NodeAssert.strict.equal(git(origin, "rev-parse", "refs/heads/main"), mainTip);
      NodeFS.writeFileSync(stateFile, JSON.stringify(state));
      const published = runTool("publish");
      NodeAssert.strict.equal(published.status, 0, published.stderr);
      NodeAssert.notStrictEqual(git(origin, "rev-parse", "refs/heads/main"), mainTip);
    });
  },
);

NodeTest.test("the regression suite fails a merge that drops a regression test", () => {
  withTempDir("nuko-regression-dropped-", (dir) => {
    const repo = initGitRepo(dir);
    commitFile(repo, regressionRunner, stubRegressionRunner);
    const main = commitFile(repo, "scripts/nuko/approvals.regression.test.ts", "export {};\n");
    git(repo, "rm", "-q", "scripts/nuko/approvals.regression.test.ts");
    git(repo, "commit", "-q", "-m", "merge drops it");
    const suite = () =>
      runRegressionSuite({
        cwd: repo,
        nukoMain: main,
        report: NodePath.join(dir, "report.json"),
        node: process.execPath,
      });
    NodeAssert.throws(suite, /removed regression tests .*approvals\.regression\.test\.ts/);
    git(repo, "checkout", "-q", main);
    NodeAssert.deepStrictEqual(suite(), { ran: true });
  });
});

NodeTest.test("the upstream-failure allowance never excuses a regression test", () => {
  const listed = {
    "apps/server/src/flaky.test.ts": "abc",
    "apps/server/src/nuko/approvals.regression.test.ts": "abc",
  };
  NodeAssert.deepStrictEqual(excusableFiles(Object.keys(listed), listed), [
    "apps/server/src/flaky.test.ts",
  ]);
});

const passingReview = {
  commit: "HEAD",
  verdict: "APPROVE",
  round: "2",
  blockers: "0",
  shoulds: "0",
  provider: "codex_px",
  model: "sol",
  effort: "high",
};

NodeTest.test(
  "a hand resolution needs a review, unlike a side taken whole, a regenerated catalog, or a clean merge",
  () => {
    withTempDir("nuko-hand-resolution-", (dir) => {
      const cwd = initGitRepo(NodePath.join(dir, "repo"));
      const catalog = "apps/web/src/i18n/translations/de.json";
      const files = ["hand.txt", "theirs.txt", "ours.txt", "deleted.txt", catalog];
      for (const file of files)
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
      for (const file of [...files, "clean.txt"])
        NodeFS.writeFileSync(NodePath.join(cwd, file), "base\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-m", "base");
      const base = git(cwd, "rev-parse", "HEAD");
      for (const file of files) NodeFS.writeFileSync(NodePath.join(cwd, file), "upstream\n");
      NodeFS.writeFileSync(NodePath.join(cwd, "clean.txt"), "upstream\n");
      git(cwd, "commit", "-am", "upstream");
      const tip = git(cwd, "rev-parse", "HEAD");
      git(cwd, "reset", "--hard", base);
      for (const file of files) NodeFS.writeFileSync(NodePath.join(cwd, file), "nuko\n");
      git(cwd, "commit", "-am", "nuko");
      const ours = git(cwd, "rev-parse", "HEAD");

      const state = { cwd, known: ours };
      run(cwd, "git", ["merge", "--no-ff", "--no-commit", tip]);
      NodeAssert.deepStrictEqual(unstaged(cwd).toSorted(), files.toSorted());
      recordResolution(state, tip, dir);
      // The agent is still resolving, so nothing is classified yet.
      collectHandEdits(state);
      NodeAssert.strict.equal(state.handResolved, undefined);
      NodeFS.writeFileSync(NodePath.join(cwd, "hand.txt"), "nuko and upstream\n");
      git(cwd, "checkout", "--theirs", "--", "theirs.txt");
      git(cwd, "checkout", "--ours", "--", "ours.txt");
      // Both sides changed it, so deleting it keeps neither side.
      git(cwd, "rm", "-q", "--", "deleted.txt");
      NodeFS.writeFileSync(NodePath.join(cwd, catalog), "{}\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "--no-edit");
      collectHandEdits(state);
      NodeAssert.deepStrictEqual(state.handResolved, [
        { path: "deleted.txt", against: [ours, tip] },
        { path: "hand.txt", against: [ours, tip] },
      ]);

      // A fix the agent makes after the merge is hand work too.
      const merged = git(cwd, "rev-parse", "HEAD");
      NodeFS.writeFileSync(NodePath.join(cwd, "clean.txt"), "fixed\n");
      collectHandEdits(state);
      NodeAssert.deepStrictEqual(
        state.handResolved.map(({ path }) => path),
        ["clean.txt", "deleted.txt", "hand.txt"],
      );
      git(cwd, "commit", "-am", "fix");
      const hand = handResolvedAt(state, git(cwd, "rev-parse", "HEAD"));
      NodeAssert.deepStrictEqual(hand.paths, ["clean.txt", "deleted.txt", "hand.txt"]);

      NodeAssert.match(reviewRefusal(hand, undefined), /no Codex review covers/);
      const at = "2026-12-10T09:00:00.000Z";
      const blocked = parseReview(
        { ...passingReview, verdict: "CHANGES", blockers: "1" },
        hand.fingerprint,
        at,
      );
      NodeAssert.match(reviewRefusal(hand, blocked), /1 blockers open/);
      // Shoulds are recorded but do not hold the publish back.
      const shoulds = parseReview(
        { ...passingReview, verdict: "CHANGES", shoulds: "1" },
        hand.fingerprint,
        at,
      );
      NodeAssert.strict.equal(reviewRefusal(hand, shoulds), undefined);
      NodeAssert.strict.equal(
        reviewRefusal(hand, parseReview(passingReview, hand.fingerprint, at)),
        undefined,
      );
      NodeAssert.throws(
        () => parseReview({ ...passingReview, round: "0" }, hand.fingerprint, at),
        /--round/,
      );
      // A review covers the contents it saw, not a later change to a reviewed path.
      NodeAssert.notStrictEqual(handResolvedAt(state, merged).fingerprint, hand.fingerprint);
      NodeAssert.strict.equal(reviewRefusal(undefined, undefined), undefined);
    });
  },
);

NodeTest.test(
  "publish refuses an unreviewed hand resolution and publishes it after a passing Codex review",
  { skip: NodePath.sep === "\\" },
  () => {
    const conflicted = (dir, resolve) => {
      const { sandbox, work, baseUpstream, binDir } = verifiableCatchUpSandbox(dir);
      const upstreamTip = commitFile(work, "shared.txt", "upstream\n");
      git(work, "reset", "--hard", baseUpstream);
      const mainTip = commitFile(work, "shared.txt", "nuko\n");
      const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
      const upstream = initGitRepo(NodePath.join(sandbox, "upstream.git"), true);
      git(work, "push", origin, `${mainTip}:refs/heads/main`);
      git(work, "push", upstream, `${upstreamTip}:refs/heads/main`);
      const repo = cloneOrigin(sandbox, origin, upstream, {
        commit: baseUpstream,
        upstream: { main: baseUpstream },
      });
      const runTool = (phaseName, extraArgs = []) =>
        spawnCatchUp(sandbox, repo, phaseName, extraArgs, {
          VITE_PLUS_BIN_DIR: binDir,
          NUKO_NODE: process.execPath,
        });
      const prepared = runTool("prepare");
      NodeAssert.strict.equal(prepared.status, 0, prepared.stderr);
      const { worktree, unresolved } = JSON.parse(
        prepared.stdout.split("\n").find((line) => line.startsWith("{")),
      );
      NodeAssert.deepStrictEqual(unresolved, ["shared.txt"]);
      resolve(worktree);
      git(worktree, "add", "-A");
      const verified = runTool("verify");
      NodeAssert.strict.equal(verified.status, 0, verified.stderr);
      return { sandbox, origin, mainTip, worktree, runTool };
    };

    withTempDir("nuko-review-gate-", (dir) => {
      const { sandbox, origin, mainTip, worktree, runTool } = conflicted(dir, (cwd) =>
        NodeFS.writeFileSync(NodePath.join(cwd, "shared.txt"), "nuko and upstream\n"),
      );
      const shown = runTool("review");
      NodeAssert.strict.equal(shown.status, 0, shown.stderr);
      const listing = JSON.parse(shown.stdout.slice(0, shown.stdout.lastIndexOf("}") + 1));
      NodeAssert.strict.equal(listing.needsReview, true);
      NodeAssert.deepStrictEqual(
        listing.paths.map(({ path }) => path),
        ["shared.txt"],
      );

      const refused = runTool("publish");
      NodeAssert.strict.equal(refused.status, 1);
      NodeAssert.match(
        refused.stderr,
        /no Codex review covers their current contents: \["shared\.txt"\]/,
      );
      NodeAssert.strict.equal(git(origin, "rev-parse", "refs/heads/main"), mainTip);
      // The refusal leaves the cycle open for the agent.
      const last = NodePath.join(sandbox, "catch-up", "last.json");
      NodeAssert.strict.equal(NodeFS.existsSync(last), false);

      const flags = (review) =>
        Object.entries({ fingerprint: listing.fingerprint, ...review }).flatMap(([key, value]) => [
          `--${key}`,
          value,
        ]);
      const blocked = runTool(
        "review",
        flags({ ...passingReview, verdict: "CHANGES", round: "1", blockers: "1" }),
      );
      NodeAssert.strict.equal(blocked.status, 0, blocked.stderr);
      NodeAssert.match(runTool("publish").stderr, /1 blockers open/);
      NodeAssert.strict.equal(git(origin, "rev-parse", "refs/heads/main"), mainTip);

      // A round Codex ran on another listing cannot be recorded for this one.
      const stale = runTool("review", flags({ ...passingReview, fingerprint: "0".repeat(64) }));
      NodeAssert.strict.equal(stale.status, 1);
      NodeAssert.match(stale.stderr, /changed after the listing Codex reviewed/);
      const elsewhere = runTool("review", flags({ ...passingReview, commit: mainTip }));
      NodeAssert.strict.equal(elsewhere.status, 1);
      NodeAssert.match(elsewhere.stderr, /Give --commit/);
      const recorded = runTool("review", flags({ ...passingReview, task: "task-1" }));
      NodeAssert.strict.equal(recorded.status, 0, recorded.stderr);
      NodeAssert.match(recorded.stdout, /APPROVE in round 2, 0 blockers and 0 shoulds open/);
      const published = runTool("publish");
      NodeAssert.strict.equal(published.status, 0, published.stderr);
      const pushed = git(origin, "rev-parse", "refs/heads/main");
      NodeAssert.notStrictEqual(pushed, mainTip);
      NodeAssert.strict.equal(git(origin, "show", `${pushed}:shared.txt`), "nuko and upstream");
      const result = json(last);
      NodeAssert.strict.equal(result.status, "ok");
      NodeAssert.deepStrictEqual(result.handResolved, ["shared.txt"]);
      NodeAssert.strict.equal(result.review.verdict, "APPROVE");
      NodeAssert.strict.equal(result.review.commit, listing.commit);
      NodeAssert.strict.equal(result.review.round, 2);
      NodeAssert.strict.equal(result.review.blockers, 0);
      NodeAssert.strict.equal(result.review.task, "task-1");
      NodeAssert.match(
        NodeFS.readFileSync(result.logPath, "utf8"),
        /Codex review of 1 hand-resolved paths: APPROVE/,
      );
      NodeAssert.strict.equal(NodeFS.existsSync(worktree), false);
    });

    withTempDir("nuko-review-gate-whole-", (dir) => {
      const { sandbox, origin, mainTip, runTool } = conflicted(dir, (cwd) =>
        git(cwd, "checkout", "--theirs", "--", "shared.txt"),
      );
      const shown = runTool("review").stdout;
      NodeAssert.match(shown, /"needsReview": false/);
      const published = runTool("publish");
      NodeAssert.strict.equal(published.status, 0, published.stderr);
      const pushed = git(origin, "rev-parse", "refs/heads/main");
      NodeAssert.notStrictEqual(pushed, mainTip);
      NodeAssert.strict.equal(git(origin, "show", `${pushed}:shared.txt`), "upstream");
      const result = json(NodePath.join(sandbox, "catch-up", "last.json"));
      NodeAssert.strict.equal(result.handResolved, undefined);
      NodeAssert.strict.equal(result.review, undefined);
    });
  },
);

NodeTest.test(
  "comparisonError reports failed/missing files, scrubs paths/secrets, and preserves runner cause",
  () => {
    const repo = "/scratch/checkout-a";
    const browser = "apps/web/src/Dialog.browser.test.tsx";
    const error = comparisonError(
      "upstream",
      repo,
      [browser, "packages/shared/src/shell.test.ts", "packages/shared/src/Net.test.ts"],
      {
        success: false,
        numFailedTests: 0,
        testResults: [
          { name: `${repo}/${browser}`, status: "failed", message: "", assertionResults: [] },
          {
            name: `${repo}/packages/shared/src/shell.test.ts`,
            status: "failed",
            message: "Cannot find module './quote'",
            assertionResults: [],
          },
        ],
      },
      `⎯⎯ Unhandled Errors ⎯⎯\nVitest caught 1 unhandled error during the test run.\nerror during close browserType.launch: Executable doesn't exist at ${repo}/chrome\n    at launch (${repo}/x.js:1:1)\nhttps://user:hunter2@example.com/x\n`,
    );
    NodeAssert.match(error.message, /upstream side/);
    NodeAssert.match(error.message, /Dialog\.browser\.test\.tsx/);
    NodeAssert.match(error.message, /Cannot find module '\.\/quote'/);
    NodeAssert.match(error.message, /Net\.test\.ts \(returned no results\)/);
    NodeAssert.match(error.message, /<checkout>\/chrome/);
    const log = error.cause.commandLog;
    NodeAssert.match(log, /https:\/\/\*\*\*@example\.com\/x$/);
    NodeAssert.doesNotMatch(log, /hunter2|\/scratch\/checkout-a|at launch/);
  },
);

const ledger = (rows) =>
  rows
    .map(([id, name]) => `INSERT INTO effect_sql_migrations VALUES (${id}, '${name}');`)
    .join(" ");
const manifest = (rows) =>
  `const migrationEntries = [\n${rows.map(([id, name]) => `  [${id}, "${name}", M],`).join("\n")}\n] as const;\n`;
const legacyNuko = [
  [126, "ScheduledTaskPendingOutcome"],
  [127, "ManualContinuationLookup"],
  [128, "DropUnusedNukoAuditTables"],
];
const upstreamIds = [
  [126, "ScheduledTaskPendingOutcome"],
  [127, "ScheduledRunPromptIndex"],
  [128, "RunRestartContinuationIndex"],
];

NodeTest.test("a merge may replace only Nuko's 127 and 128, and only with upstream's", () => {
  withTempDir("nuko-renamed-migrations-", (dir) => {
    const work = initGitRepo(dir);
    const file = "apps/server/src/persistence/Migrations.ts";
    const nuko = commitFile(work, file, manifest(legacyNuko));
    git(work, "checkout", "-q", "--orphan", "up");
    const upstream = commitFile(work, file, manifest(upstreamIds));
    git(work, "checkout", "-q", "--orphan", "short");
    const shared = commitFile(work, file, manifest(upstreamIds.slice(0, 1)));
    NodeFS.writeFileSync(NodePath.join(work, file), manifest(upstreamIds));
    NodeAssert.doesNotThrow(() => verifyMigrations(work, [nuko, upstream]));
    // A replaced id must hold upstream's migration, not nothing.
    NodeFS.writeFileSync(NodePath.join(work, file), manifest(upstreamIds.slice(0, 2)));
    NodeAssert.throws(() => verifyMigrations(work, [nuko, upstream]), /Migration 128/);
    // Another parent that stops at 126 does not let invented names through.
    NodeFS.writeFileSync(
      NodePath.join(work, file),
      manifest([upstreamIds[0], [127, "Invented"], [128, "AlsoInvented"]]),
    );
    NodeAssert.throws(() => verifyMigrations(work, [nuko, shared]), /Migration 127/);
    // Any other rename is still a disagreement.
    NodeFS.writeFileSync(
      NodePath.join(work, file),
      manifest([[126, "Renamed"], ...upstreamIds.slice(1)]),
    );
    NodeAssert.throws(() => verifyMigrations(work, [nuko, upstream]), /Migration 126/);
  });
});

NodeTest.test(
  "the upgrade probe accepts upstream's 127 and 128 only when the candidate and the ledger both name them",
  { skip: NodePath.sep === "\\" },
  async () => {
    await withTempDir("nuko-renamed-probe-", async (dir) => {
      const binDir = NodePath.join(dir, "bin");
      NodeFS.mkdirSync(binDir);
      NodeFS.writeFileSync(NodePath.join(binDir, "vp"), "#!/bin/sh\n", { mode: 0o700 });
      const checkout = (name, manifestRows, ledgerRows = manifestRows, refuses = false) => {
        const cwd = NodePath.join(dir, name);
        const write = (rel, body) => {
          NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, rel)), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(cwd, rel), body);
        };
        write("package.json", JSON.stringify({ engines: { node: process.versions.node } }));
        write("apps/server/src/persistence/Migrations.ts", manifest(manifestRows));
        // Stands in for the candidate's startup: releases Nuko's rows and records upstream's.
        // An installed build that refuses the migrated database throws instead.
        write(
          "apps/server/src/persistence/Sqlite.ts",
          `import { DatabaseSync } from "node:sqlite";
export function layerFromPath(file) {
  ${refuses ? 'throw new Error("This database\'s migration history would skip required schema migrations");' : ""}
  const db = new DatabaseSync(file);
  db.exec("DELETE FROM effect_sql_migrations WHERE migration_id >= 127; ${ledger(ledgerRows.slice(1))}");
  db.close();
  return { pipe: () => ({}) };
}\n`,
        );
        for (const [rel, body] of [
          [
            "effect/Effect.js",
            "export const scoped = (x) => x; export const runPromise = async () => {};",
          ],
          [
            "effect/Layer.js",
            "export const build = (x) => x; export const provide = () => (x) => x;",
          ],
          [
            "effect/package.json",
            JSON.stringify({
              name: "effect",
              type: "module",
              exports: { "./Effect": "./Effect.js", "./Layer": "./Layer.js" },
            }),
          ],
          ["@effect/platform-node/NodeServices.js", "export const layer = {};"],
          [
            "@effect/platform-node/package.json",
            JSON.stringify({
              name: "@effect/platform-node",
              type: "module",
              exports: { "./NodeServices": "./NodeServices.js" },
            }),
          ],
        ])
          write(`apps/server/node_modules/${rel}`, body);
        return cwd;
      };
      const database = NodePath.join(dir, "installed.sqlite");
      {
        const db = new NodeSqlite.DatabaseSync(database);
        db.exec(
          `CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL); ${ledger(legacyNuko)} CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);`,
        );
        db.close();
      }
      const previous = process.env.VITE_PLUS_BIN_DIR;
      process.env.VITE_PLUS_BIN_DIR = binDir;
      try {
        await upgradeProbe(checkout("upstream", upstreamIds), dir, database);
        // A failed update switches back to the installed build, which must open the result.
        await upgradeProbe(
          checkout("upstream", upstreamIds),
          dir,
          database,
          checkout("bridge", upstreamIds),
        );
        await NodeAssert.rejects(
          upgradeProbe(
            checkout("upstream", upstreamIds),
            dir,
            database,
            checkout("before-bridge", legacyNuko, legacyNuko, true),
          ),
          (error) =>
            /installed build cannot open the database/.test(error.message) &&
            // The run's log reads the subprocess's command log one level down.
            commandLog(error)?.includes("stderr:") === true,
        );
        // Every build a host could roll back to is checked, and the refusal names the build.
        await upgradeProbe(checkout("upstream", upstreamIds), dir, database, [
          checkout("bridge", upstreamIds),
          checkout("main-before", upstreamIds),
        ]);
        await NodeAssert.rejects(
          upgradeProbe(checkout("upstream", upstreamIds), dir, database, [
            checkout("bridge", upstreamIds),
            checkout("before-bridge", legacyNuko, legacyNuko, true),
          ]),
          (error) =>
            /installed build cannot open the database/.test(error.message) &&
            /update\.sh --commit/.test(error.message) &&
            /build before-bridge:/.test(error.message),
        );
        const refused = /does not match the migration history/;
        // A replaced id needs upstream's migration at that id.
        await NodeAssert.rejects(
          upgradeProbe(checkout("dropped", upstreamIds.slice(0, 2)), dir, database),
          refused,
        );
        // The ledger naming upstream's 128 is not enough when the candidate's manifest lacks it.
        await NodeAssert.rejects(
          upgradeProbe(checkout("unlisted", upstreamIds.slice(0, 2), upstreamIds), dir, database),
          refused,
        );
        // Invented names at 127 and 128 fail even when the candidate and the ledger agree.
        await NodeAssert.rejects(
          upgradeProbe(
            checkout("invented", [upstreamIds[0], [127, "Invented"], [128, "AlsoInvented"]]),
            dir,
            database,
          ),
          refused,
        );
        // A rename at an id Nuko never retired still fails the probe.
        await NodeAssert.rejects(
          upgradeProbe(
            checkout("renamed", [[126, "Renamed"], ...upstreamIds.slice(1)]),
            dir,
            database,
          ),
          refused,
        );
      } finally {
        if (previous === undefined) delete process.env.VITE_PLUS_BIN_DIR;
        else process.env.VITE_PLUS_BIN_DIR = previous;
      }
    });
  },
);

NodeTest.test("copies a database while another connection keeps committing", async () => {
  await withTempDir("nuko-copy-", async (dir) => {
    const source = NodePath.join(dir, "live.sqlite");
    const target = NodePath.join(dir, "copy.sqlite");
    const db = new NodeSqlite.DatabaseSync(source);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT);");
    const insert = db.prepare("INSERT INTO t (body) VALUES (?)");
    db.exec("BEGIN");
    for (let row = 0; row < 2_000; row++) insert.run("x".repeat(2_000));
    db.exec("COMMIT");
    // A commit on every turn of the event loop: a copy made in batches starts over after each
    // batch and never ends.
    let writing = true;
    const write = () => {
      if (!writing) return;
      insert.run("written during the copy");
      setImmediate(write);
    };
    setImmediate(write);
    let stalled;
    let copied = false;
    const copying = copyDatabase(source, target);
    try {
      copied = await Promise.race([
        copying.then(() => true),
        new Promise((resolve) => {
          stalled = setTimeout(() => resolve(false), 20_000);
        }),
      ]);
    } finally {
      clearTimeout(stalled);
      // With the writer stopped even a batched copy ends, so nothing still holds the files
      // when the folder is removed. A copy that failed has already failed the test above.
      writing = false;
      await copying.catch(() => {});
      db.close();
    }
    NodeAssert.strict.equal(copied, true, "the copy did not finish while the database was busy");
    const copy = new NodeSqlite.DatabaseSync(target, { readOnly: true });
    try {
      NodeAssert.strict.equal(copy.prepare("PRAGMA quick_check").get().quick_check, "ok");
      NodeAssert.strict.ok(copy.prepare("SELECT count(*) AS rows FROM t").get().rows >= 2_000);
    } finally {
      copy.close();
    }
  });
});

const exitProbe = () => {
  const calls = { exit: [], cleanUp: 0 };
  let release;
  const stopped = new Promise((resolve) => (release = resolve));
  const shutdown = runExit({
    stop: () => stopped,
    cleanUp: () => calls.cleanUp++,
    exit: (code) => calls.exit.push(code),
  });
  return { calls, release, shutdown };
};

NodeTest.test("a run that ends on its own exits by its result, after one cleanup", async () => {
  for (const [result, code] of [
    [true, 0],
    [false, 1],
  ]) {
    const { calls, release, shutdown } = exitProbe();
    const finished = shutdown.finish(result);
    release();
    await finished;
    NodeAssert.deepStrictEqual(calls, { exit: [code], cleanUp: 1 });
  }
});

NodeTest.test("an interrupt during shutdown still exits 130, once", async () => {
  const { calls, release, shutdown } = exitProbe();
  // The run passed and is stopping its servers when SIGINT arrives.
  const finished = shutdown.finish(true);
  const interrupted = shutdown.interrupt();
  release();
  await Promise.all([finished, interrupted]);
  NodeAssert.deepStrictEqual(calls, { exit: [130], cleanUp: 1 });
});

NodeTest.test(
  "an interrupt before the run ends exits 130 even if the run then passes",
  async () => {
    const { calls, release, shutdown } = exitProbe();
    const interrupted = shutdown.interrupt();
    const finished = shutdown.finish(true);
    release();
    await Promise.all([interrupted, finished]);
    NodeAssert.deepStrictEqual(calls, { exit: [130], cleanUp: 1 });
  },
);

NodeTest.test(
  "a real SIGINT during synchronous cleanup still exits 130",
  { timeout: 30_000 },
  async (t) => {
    // The child runs a passing finish from inside an I/O callback, as the proof does after awaiting
    // its supervisor, and sends itself SIGINT during the synchronous cleanup: no timing handshake.
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import * as NodeFS from "node:fs";
      import { runExit } from ${JSON.stringify(NodePath.join(import.meta.dirname, "acceptance/runExit.ts"))};
      const shutdown = runExit({
        stop: async () => {},
        // The signal is pending until this synchronous cleanup returns.
        cleanUp: () => void process.kill(process.pid, "SIGINT"),
        exit: (code) => process.exit(code),
      });
      process.on("SIGINT", () => void shutdown.interrupt());
      NodeFS.stat(process.execPath, () => void shutdown.finish(true));
      `,
      ],
      // A timed-out test aborts its signal, which kills a child that stalled instead of exiting.
      { stdio: ["ignore", "ignore", "inherit"], signal: t.signal, killSignal: "SIGKILL" },
    );
    const [code, signal] = await NodeEvents.once(child, "exit");
    NodeAssert.deepStrictEqual({ code, signal }, { code: 130, signal: null });
  },
);

/**
 * A Nuko main commit, and build hosts that are this machine: the real remote-build.sh runs under
 * bash with a stand-in Vite+ that logs each call, and rsync copies local folders.
 */
function buildHostSandbox(sandbox) {
  const origin = initGitRepo(NodePath.join(sandbox, "origin.git"), true);
  const repo = initGitRepo(NodePath.join(sandbox, "checkout"));
  git(repo, "remote", "add", "origin", origin);
  const commit = commitFile(
    repo,
    "package.json",
    JSON.stringify({ engines: { node: process.versions.node } }),
  );
  git(repo, "push", "origin", "main");
  const vpBin = NodePath.join(sandbox, "vp-bin");
  const vpLog = NodePath.join(sandbox, "vp.log");
  NodeFS.mkdirSync(vpBin);
  NodeFS.writeFileSync(
    NodePath.join(vpBin, "vp"),
    `#!/bin/bash
echo "$*" >> ${JSON.stringify(vpLog)}
case "$1" in
  i) mkdir -p node_modules/dep && echo 'module.exports = 1;' > node_modules/dep/index.js ;;
  run) mkdir -p apps/server/dist/client && echo 'console.log(1);' > apps/server/dist/bin.mjs &&
    echo '<html></html>' > apps/server/dist/client/index.html ;;
esac
`,
    { mode: 0o755 },
  );
  const home = NodePath.join(sandbox, "host-home");
  NodeFS.mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    NUKO_NODE: process.execPath,
    VITE_PLUS_BIN_DIR: vpBin,
    NUKO_BUILD_CACHE: NodePath.join(sandbox, "build-cache"),
  };
  const transport = ({ away = [], afterCopy } = {}) => ({
    build: (host, script, args) =>
      away.includes(host)
        ? { status: 255, stdout: "", stderr: "ssh: connect to host away port 22: timed out\n" }
        : NodeChildProcess.spawnSync("bash", ["-s", "--", ...args], {
            input: script,
            env,
            encoding: "utf8",
          }),
    copy: (_host, source, target, linkDest) => {
      const copied = NodeChildProcess.spawnSync(
        "rsync",
        [
          "-a",
          "--delete",
          "--exclude=/.git",
          ...(linkDest === undefined ? [] : [`--link-dest=${linkDest}`]),
          `${source}/`,
          `${target}/`,
        ],
        { encoding: "utf8" },
      );
      afterCopy?.(target);
      return copied;
    },
  });
  const candidate = () => worktree(repo, NodePath.join(sandbox, "builds"), commit);
  const builds = () => NodeFS.readFileSync(vpLog, "utf8").trim().split("\n");
  return { repo, origin, commit, candidate, builds, transport };
}

NodeTest.test(
  "a build host builds a commit once, and a copy installs only if it matches the host's hash",
  () =>
    withTempDir("nuko-build-host-", (sandbox) => {
      const { origin, commit, candidate, builds, transport } = buildHostSandbox(sandbox);
      const notes = [];
      const install = (target, active, options) =>
        remoteBuild({
          hosts: ["builder"],
          candidate: target,
          commit,
          origin,
          active,
          note: (message) => notes.push(message),
          transport: transport(options),
        });

      const first = candidate();
      NodeAssert.strict.equal(install(first, undefined), "builder");
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(first, "apps/server/dist/client/index.html")));
      NodeAssert.deepStrictEqual(builds(), ["i --frozen-lockfile", "run --filter t3 build"]);

      // A second machine gets the same build; files unchanged from its active build are links.
      const second = candidate();
      install(second, first);
      NodeAssert.strict.equal(builds().length, 2);
      const inode = (dir) => NodeFS.statSync(NodePath.join(dir, "node_modules/dep/index.js")).ino;
      NodeAssert.strict.equal(inode(second), inode(first));

      // A copy that differs from what the host built is refused.
      const changed = candidate();
      NodeAssert.throws(
        () =>
          install(changed, first, {
            afterCopy: (target) =>
              NodeFS.appendFileSync(NodePath.join(target, "apps/server/dist/bin.mjs"), "evil();\n"),
          }),
        /does not match the hash it reported/,
      );
    }),
);

NodeTest.test("without a build host an update waits and then reports, and never builds here", () =>
  withTempDir("nuko-no-build-host-", (sandbox) => {
    const { origin, commit, candidate, builds, transport } = buildHostSandbox(sandbox);
    NodeAssert.deepStrictEqual(buildHosts({ NUKO_BUILD_HOSTS: "first, second third" }), [
      "first",
      "second",
      "third",
    ]);
    NodeAssert.throws(() => buildHosts({ NUKO_BUILD_HOSTS: "-oProxyCommand=x" }), /invalid/);
    const install = (hosts) =>
      remoteBuild({
        hosts,
        candidate: candidate(),
        commit,
        origin,
        active: undefined,
        note: () => {},
        transport: transport({ away: ["away"] }),
      });

    // An unreachable host gives way to the next one.
    NodeAssert.strict.equal(install(["away", "builder"]), "builder");

    let missing;
    try {
      install(["away"]);
    } catch (error) {
      missing = error;
    }
    NodeAssert.ok(missing instanceof NoBuildHost, String(missing));
    const root = NodePath.join(sandbox, "home");
    const start = new Date("2026-12-13T05:00:00Z");
    const at = (minutes) => new Date(start.getTime() + minutes * 60_000);
    NodeAssert.ok(waitForBuildHost(root, missing, start, at(30)) instanceof Skip);
    NodeAssert.ok(waitForBuildHost(root, missing, at(100), at(110)) instanceof Skip);
    // A run that began before the deadline and gave up after it reports.
    const late = waitForBuildHost(root, missing, at(110), at(140));
    NodeAssert.ok(!(late instanceof Skip) && /does not build Nuko/.test(late.message));
    // A host that answers ends the wait; the next outage waits again before it reports.
    stopWaitingForBuildHost(root);
    NodeAssert.ok(waitForBuildHost(root, missing, at(300), at(330)) instanceof Skip);
    // Only the reachable host ever ran a build.
    NodeAssert.strict.equal(builds().length, 2);
  }),
);

NodeTest.test("a build host drops only registrations whose checkout is gone", () =>
  withTempDir("nuko-registrations-", (sandbox) => {
    const registrations = NodePath.join(sandbox, "repo.git", "worktrees");
    const register = (name, gitdir) => {
      NodeFS.mkdirSync(NodePath.join(registrations, name), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(registrations, name, "gitdir"), `${gitdir}\n`);
    };
    NodeFS.mkdirSync(NodePath.join(sandbox, "kept"));
    NodeFS.writeFileSync(NodePath.join(sandbox, "kept", ".git"), "");
    // A relative gitdir (worktree.useRelativePaths) counts from its registration folder.
    register("relative", "../../../kept/.git");
    register("absolute", NodePath.join(sandbox, "kept", ".git"));
    register("gone", NodePath.join(sandbox, "gone", ".git"));
    NodeFS.mkdirSync(NodePath.join(registrations, "initializing"));
    NodeFS.writeFileSync(NodePath.join(registrations, "initializing", "gitdir"), "");
    const result = NodeChildProcess.spawnSync(
      "bash",
      [
        "-c",
        'source "$1" && drop_stale_registrations "$2"',
        "nuko",
        NodePath.join(import.meta.dirname, "remote-build.sh"),
        NodePath.join(sandbox, "repo.git"),
      ],
      { encoding: "utf8", env: { ...process.env, NUKO_REMOTE_BUILD_LIBRARY: "1" } },
    );
    NodeAssert.strict.equal(result.status, 0, result.stderr);
    NodeAssert.deepStrictEqual(NodeFS.readdirSync(registrations).sort(), ["absolute", "relative"]);
  }),
);

NodeTest.test("the installed maintenance set holds every file its scripts import", () => {
  const listed = json(NodePath.join(import.meta.dirname, "maintenance-files.json"));
  for (const file of listed) {
    NodeAssert.ok(
      NodeFS.existsSync(NodePath.join(import.meta.dirname, file)),
      `${file} is missing`,
    );
    if (!/\.(ts|mjs)$/.test(file)) continue;
    // Block comments can sit between `import(` and its specifier.
    const text = NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    // Top-level static imports and dynamic imports of sibling files, which an installed updater
    // loads from its folder. Indented `from "./…"` lines are code the scripts write for a checkout.
    for (const match of text.matchAll(
      /^(?:import|export)\b[^\n]*?"\.\/([^"]+)"|^\} from "\.\/([^"]+)"|import\(\s*(?:"\.\/([^"]+)"|`\.\/([^`$]+)`)/gm,
    )) {
      const imported = match[1] ?? match[2] ?? match[3] ?? match[4];
      NodeAssert.ok(
        listed.includes(imported),
        `${file} imports ${imported}, which is not installed`,
      );
    }
  }
});

NodeTest.test("a build named as the repo is replaced by the checkout it was made from", () =>
  withTempDir("nuko-build-repo-", (root) => {
    const repo = initGitRepo(NodePath.join(root, "repo"));
    git(repo, "commit", "--allow-empty", "-m", "Nuko main");
    const build = worktree(repo, NodePath.join(root, "builds"), git(repo, "rev-parse", "HEAD"));
    const installed = NodePath.join(root, "maintenance");
    NodeFS.mkdirSync(installed);
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, "maintenance.ts"),
      NodePath.join(installed, "maintenance.ts"),
    );
    NodeFS.writeFileSync(NodePath.join(installed, "config.json"), JSON.stringify({ repo: build }));
    const repoFrom = (folder, ...flags) => {
      const done = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import { args } from ${JSON.stringify(NodePath.join(folder, "maintenance.ts"))}; console.log(args().repo);`,
          "--",
          "--sandbox",
          root,
          ...flags,
        ],
        { encoding: "utf8" },
      );
      NodeAssert.strict.equal(done.status, 0, done.stderr);
      return done.stdout.trim();
    };
    NodeAssert.strict.equal(repoFrom(import.meta.dirname, "--repo", build), repo);
    NodeAssert.strict.equal(repoFrom(installed), repo);
    removeWorktree(repoFrom(installed), build);
    NodeAssert.strict.equal(NodeFS.existsSync(build), false);
    NodeAssert.strict.equal(git(repo, "rev-parse", "--is-inside-work-tree"), "true");
  }),
);

NodeTest.test("an updater installs the files the new build lists, not the ones it knows", () =>
  withTempDir("nuko-listed-", (root) => {
    const build = NodePath.join(root, "build");
    const source = NodePath.join(build, "scripts", "nuko");
    NodeFS.mkdirSync(source, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(build, "package.json"), "{}");
    for (const file of ["serve.sh", "added-later.ts"])
      NodeFS.writeFileSync(NodePath.join(source, file), file);
    NodeFS.writeFileSync(
      NodePath.join(source, "maintenance-files.json"),
      JSON.stringify(["serve.sh", "added-later.ts", "maintenance-files.json"]),
    );
    refreshMaintenance(root, build, build);
    NodeAssert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(root, "maintenance")).sort(), [
      "added-later.ts",
      "config.json",
      "maintenance-files.json",
      "package.json",
      "serve.sh",
    ]);
    // A file an older updater left out is found, so the next run can install it.
    NodeFS.rmSync(NodePath.join(root, "maintenance", "added-later.ts"));
    NodeAssert.deepStrictEqual(missingMaintenanceFiles(root, build), ["added-later.ts"]);

    // A build from before the list, like an old migration bridge: the entry points and some,
    // not all, of the files added since.
    const legacy = NodePath.join(root, "legacy");
    NodeFS.mkdirSync(NodePath.join(legacy, "scripts", "nuko"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(legacy, "package.json"), "{}");
    for (const file of [
      "serve.sh",
      "runtime.sh",
      "update.sh",
      "service.ts",
      "maintenance.ts",
      "merge.ts",
    ])
      NodeFS.writeFileSync(NodePath.join(legacy, "scripts", "nuko", file), file);
    refreshMaintenance(root, legacy, legacy);
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(root, "maintenance", "merge.ts")));
  }),
);

NodeTest.test(
  "a scheduled catch-up runs main's scripts, and the installed ones when main's cannot run",
  { skip: NodePath.sep === "\\" },
  () =>
    withTempDir("nuko-latest-", (root) => {
      const work = NodePath.join(root, "work");
      const source = NodePath.join(work, "scripts", "nuko");
      NodeFS.mkdirSync(source, { recursive: true });
      git(work, "init", "-b", "main");
      git(work, "config", "user.name", "Nuko Test");
      git(work, "config", "user.email", "nuko@example.test");
      git(work, "config", "commit.gpgSign", "false");
      const files = ["nightly.sh", "runtime.sh", "maintenance.ts", "latest-scripts.ts"];
      for (const file of files)
        NodeFS.copyFileSync(NodePath.join(import.meta.dirname, file), NodePath.join(source, file));
      const publish = (says, listed = [...files, "catch-up.ts", "maintenance-files.json"]) => {
        NodeFS.writeFileSync(
          NodePath.join(work, "package.json"),
          JSON.stringify({ engines: { node: process.versions.node } }),
        );
        NodeFS.writeFileSync(
          NodePath.join(source, "catch-up.ts"),
          `console.log(${JSON.stringify(says)}, ...process.argv.slice(2));\n`,
        );
        NodeFS.writeFileSync(
          NodePath.join(source, "maintenance-files.json"),
          JSON.stringify(listed),
        );
        git(work, "add", "-A");
        git(work, "commit", "-m", says);
        git(work, "push", "origin", "main");
      };
      git(root, "init", "--bare", "-b", "main", "origin.git");
      git(work, "remote", "add", "origin", NodePath.join(root, "origin.git"));
      publish("old");
      const checkout = NodePath.join(root, "checkout");
      git(root, "clone", NodePath.join(root, "origin.git"), checkout);
      refreshMaintenance(root, checkout, checkout);
      const home = NodePath.join(root, "home");
      NodeFS.mkdirSync(home);
      const installedRun = `old fallback --scheduled --sandbox ${root}`;
      const nightly = (...action) => {
        const done = NodeChildProcess.spawnSync(
          "bash",
          [NodePath.join(root, "maintenance", "nightly.sh"), ...action, "--sandbox", root],
          { encoding: "utf8", env: { ...process.env, HOME: home, NUKO_NODE: process.execPath } },
        );
        NodeAssert.strict.equal(done.status, 0, done.stderr);
        return done.stdout.trim();
      };

      publish("new");
      NodeAssert.strict.equal(nightly("--scheduled"), `new fallback --scheduled --sandbox ${root}`);
      NodeAssert.strict.equal(nightly("accept"), `old accept --sandbox ${root}`);
      git(checkout, "remote", "set-url", "origin", work);
      NodeAssert.strict.equal(nightly("--scheduled"), installedRun);
      git(checkout, "remote", "set-url", "origin", NodePath.join(root, "origin.git"));
      publish("broken", ["no-such-file.ts"]);
      NodeAssert.strict.equal(nightly("--scheduled"), installedRun);
    }),
);

NodeTest.test("the accepted night is the Eastern date whatever the host's time zone", () => {
  NodeAssert.equal(easternNight(new Date("2026-12-16T02:00:00Z")), "2026-12-15");
  NodeAssert.equal(easternNight(new Date("2026-12-16T08:00:00Z")), "2026-12-16");
  NodeAssert.equal(easternNight(new Date("2026-07-16T03:30:00Z")), "2026-07-15");
});
