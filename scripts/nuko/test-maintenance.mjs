// @effect-diagnostics nodeBuiltinImport:off - Exercise the standalone installer with disposable files.
import * as NodeAssert from "node:assert";
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { verifyUpdate } from "./acceptance.ts";
import {
  agentStep,
  catchUpCycle,
  existingBuild,
  git,
  gitFetch,
  job,
  json,
  lineStamper,
  pointLink,
  refreshMaintenance,
} from "./maintenance.ts";
import { mergeCatalog } from "./merge.ts";

const catchUpScript = NodePath.join(import.meta.dirname, "catch-up.ts");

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
  // The 4 AM routine's own failure does not count: the fallback starts its own agent first.
  NodeAssert.deepStrictEqual(agentStep([], attempt({ status: "failed" }), cycle), {
    launch: true,
  });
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
  // A record from before the latest start, or from another cycle, is not that agent's answer.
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
  // Skips count toward the same cap.
  const skippedAgain = attempt({
    status: "skipped",
    at: "2026-12-02T05:40:00.000Z",
    reason: "Another maintenance job is running.",
  });
  const skippedLast = [...refused.slice(0, 3), launch("2026-12-02T05:30:00.000Z")];
  NodeAssert.deepStrictEqual(agentStep(skippedLast.slice(0, 3), skippedAgain, cycle), {
    launch: true,
  });
  // Another run's skip does not answer a start the server refused.
  NodeAssert.match(agentStep(refused, skippedAgain, cycle).reason, /did not start an agent/);
  NodeAssert.deepStrictEqual(agentStep(skippedLast, skippedAgain, cycle), {
    launch: false,
    quiet: true,
    reason:
      "The merge needed an agent, and the last of 4 agents started this cycle skipped it: Another maintenance job is running.",
  });
  NodeAssert.deepStrictEqual(agentStep(refused, undefined, "2026-12-02T06"), { launch: true });
});

NodeTest.test("catch-ups run once per local night", () => {
  NodeAssert.strict.equal(catchUpCycle(new Date(2026, 11, 2, 1, 0)), "2026-12-02T01");
  NodeAssert.strict.equal(catchUpCycle(new Date(2026, 11, 2, 6, 59)), "2026-12-02T01");
  NodeAssert.strict.equal(catchUpCycle(new Date(2026, 11, 2, 23, 59)), "2026-12-02T01");
  // A night that already failed or finished leaves the next one free to run.
  NodeAssert.strict.equal(catchUpCycle(new Date(2026, 11, 3, 1, 0)), "2026-12-03T01");
});

/** A bare origin, a checkout whose worktree holds a verified catch-up merge, and a pusher. */
function publishSandbox() {
  const sandbox = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-publish-")),
  );
  const origin = NodePath.join(sandbox, "origin.git");
  const repo = NodePath.join(sandbox, "checkout");
  const pusher = NodePath.join(sandbox, "pusher");
  git(sandbox, "init", "--bare", "-b", "main", origin);
  for (const dir of [repo, pusher]) {
    git(sandbox, "init", "-b", "main", dir);
    git(dir, "config", "user.name", "Nuko Test");
    git(dir, "config", "user.email", "nuko@example.test");
    git(dir, "config", "commit.gpgSign", "false");
    git(dir, "remote", "add", "origin", origin);
  }
  const commit = (cwd, file, text) => {
    NodeFS.writeFileSync(NodePath.join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "-m", `${file}: ${text.trim()}`);
    return git(cwd, "rev-parse", "HEAD");
  };
  const base = commit(repo, "shared.txt", "nuko\n");
  git(repo, "push", "origin", "main");
  const upstreamMain = commit(repo, "upstream.txt", "upstream\n");
  git(repo, "reset", "--hard", base);
  git(repo, "merge", "--no-ff", "--no-edit", upstreamMain);
  const merged = git(repo, "rev-parse", "HEAD");
  git(pusher, "fetch", "origin");
  git(pusher, "reset", "--hard", "origin/main");
  /** A worker merges into Nuko main while the catch-up verifies. */
  const land = (file, text) => {
    const tip = commit(pusher, file, text);
    git(pusher, "push", "origin", "main");
    return tip;
  };
  const tip = () => git(origin, "rev-parse", "refs/heads/main");
  return { sandbox, repo, base, upstreamMain, merged, land, tip };
}

const publishOptions = (box, absorb) => ({
  cwd: box.repo,
  commit: box.merged,
  base: box.base,
  upstreamMain: box.upstreamMain,
  acceptance: undefined,
  moves: 0,
  maxMoves: 3,
  beforePush: () => {},
  absorb,
});

NodeTest.test("a catch-up publishes with a lease when Nuko main did not move", async () => {
  const { publishCatchUp } = await import("./acceptance.ts");
  const box = publishSandbox();
  try {
    const published = await publishCatchUp(
      publishOptions(box, () => NodeAssert.fail("Main did not move.")),
    );
    NodeAssert.deepStrictEqual(published.base, box.base);
    NodeAssert.strict.equal(box.tip(), box.merged);
  } finally {
    NodeFS.rmSync(box.sandbox, { recursive: true, force: true });
  }
});

NodeTest.test(
  "a catch-up merges a Nuko main that moved during verification and verifies again",
  async () => {
    const { publishCatchUp } = await import("./acceptance.ts");
    const { unstaged } = await import("./merge.ts");
    const box = publishSandbox();
    try {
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
        // Another worker lands between the fetch and the push, so the first lease goes stale.
        beforePush: () => {
          raced ??= box.land("second.txt", "merged by another worker\n");
        },
      });
      NodeAssert.deepStrictEqual(absorbed, [
        { main: landed, moves: 1 },
        { main: raced, moves: 2 },
      ]);
      NodeAssert.strict.equal(published.base, raced);
      // Neither the workers' commits nor the catch-up's merge was dropped.
      NodeAssert.strict.equal(box.tip(), published.commit);
      for (const parent of [landed, raced, box.merged])
        git(box.repo, "merge-base", "--is-ancestor", parent, published.commit);
    } finally {
      NodeFS.rmSync(box.sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "a catch-up hands back the conflicts of a moved Nuko main and gives up on a busy one",
  async () => {
    const { publishCatchUp } = await import("./acceptance.ts");
    const { unstaged } = await import("./merge.ts");
    const box = publishSandbox();
    try {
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
      // A merge with conflicts is not forced; a worker with the merge can resolve it.
      NodeAssert.deepStrictEqual(published, { conflicts: ["upstream.txt"], base: landed });
      NodeAssert.strict.equal(box.tip(), landed);

      git(box.repo, "merge", "--abort");
      await NodeAssert.rejects(
        publishCatchUp({
          ...publishOptions(box, () => NodeAssert.fail("Past the limit.")),
          moves: 3,
        }),
        /Nuko main moved 4 times while this catch-up verified/,
      );
      NodeAssert.strict.equal(box.tip(), landed);
    } finally {
      NodeFS.rmSync(box.sandbox, { recursive: true, force: true });
    }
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
    // Changed on one side, deleted on the other: kept until verify's i18n:generate drops it.
    nukoDropped: "T3 Code jetzt öffnen",
    upstreamOnly: "Neu",
    rebrand: "Nuko starten",
    // JSX entries stay whole.
    entry: [{ c: "Upstream" }, { c: "Teil" }],
    brandedEntry: ["Nuko ", { c: "starten" }],
    upstreamDropped: "Geändert",
    nukoOnly: "Nur Nuko",
  });
});

/** A disposable home with bare origin and upstream clones, and a checkout of origin. */
function catchUpSandbox({ conflict }) {
  const sandbox = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-catch-up-")),
  );
  const work = NodePath.join(sandbox, "work");
  NodeFS.mkdirSync(work);
  git(work, "init", "-b", "main");
  git(work, "config", "user.name", "Nuko Test");
  git(work, "config", "user.email", "nuko@example.test");
  git(work, "config", "commit.gpgSign", "false");
  const commit = (text) => {
    NodeFS.writeFileSync(NodePath.join(work, "file.txt"), text);
    git(work, "add", "file.txt");
    git(work, "commit", "-m", text.trim());
    return git(work, "rev-parse", "HEAD");
  };
  const base = commit("base\n");
  const upstream = conflict ? commit("upstream\n") : base;
  git(work, "reset", "--hard", base);
  const main = commit("nuko\n");
  for (const [name, tip] of [
    ["origin", main],
    ["upstream", upstream],
  ]) {
    git(sandbox, "init", "--bare", `${name}.git`);
    git(work, "push", NodePath.join(sandbox, `${name}.git`), `${tip}:refs/heads/main`);
  }
  const repo = NodePath.join(sandbox, "checkout");
  git(sandbox, "clone", NodePath.join(sandbox, "origin.git"), repo);
  git(repo, "remote", "add", "upstream", NodePath.join(sandbox, "upstream.git"));
  NodeFS.mkdirSync(NodePath.join(sandbox, "catch-up"));
  NodeFS.writeFileSync(
    NodePath.join(sandbox, "catch-up", "accepted.json"),
    JSON.stringify({ commit: base, upstream: { main: base } }),
  );
  const env = { ...process.env };
  delete env.T3CODE_THREAD_ID;
  const phase = (name, extraEnv = {}) =>
    NodeChildProcess.spawnSync(
      process.execPath,
      [catchUpScript, name, "--sandbox", sandbox, "--repo", repo],
      { encoding: "utf8", env: { ...env, ...extraEnv } },
    );
  const fallback = () => phase("fallback");
  return { sandbox, phase, fallback, cycle: () => catchUpCycle(new Date()) };
}

NodeTest.test(
  "a merge with conflicts goes to the routine's agent, and fails after four refused starts",
  (t) => {
    const { sandbox, fallback, cycle } = catchUpSandbox({ conflict: true });
    const started = cycle();
    try {
      const folder = NodePath.join(sandbox, "catch-up");
      for (let tries = 1; tries <= 4; tries++) {
        const run = fallback();
        // This sandbox runs no server, so the server refuses each start.
        NodeAssert.strict.equal(run.status, 1, run.stderr);
        NodeAssert.match(run.stderr, /Could not start the catch-up agent/);
        const { launches } = json(NodePath.join(folder, "agents.json"));
        NodeAssert.strict.equal(launches.length, tries);
        NodeAssert.ok(launches.at(-1).error);
        NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(folder, "last.json")), false);
      }
      const run = fallback();
      if (cycle() !== started) return t.skip("The run crossed into the next catch-up cycle.");
      NodeAssert.strict.equal(run.status, 1);
      const last = json(NodePath.join(folder, "last.json"));
      NodeAssert.strict.equal(last.status, "failed");
      NodeAssert.strict.equal(last.cycle, started);
      NodeAssert.match(last.reason, /did not start an agent after 4 tries/);
      NodeAssert.strict.equal(
        NodeFS.readdirSync(NodePath.join(sandbox, "maintenance-failures")).length,
        1,
      );
      // The failed cycle is finished; the next one tries again.
      NodeAssert.match(fallback().stdout, /This cycle's catch-up already finished \(failed\)/);
    } finally {
      NodeFS.rmSync(sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a cycle with no new upstream commits finishes without a merge", (t) => {
  const { sandbox, fallback, cycle } = catchUpSandbox({ conflict: false });
  const started = cycle();
  try {
    const first = fallback();
    NodeAssert.strict.equal(first.status, 0, first.stderr);
    NodeAssert.match(first.stdout, /Nothing to merge/);
    if (cycle() !== started) return t.skip("The run crossed into the next catch-up cycle.");
    const last = json(NodePath.join(sandbox, "catch-up", "last.json"));
    NodeAssert.strict.equal(last.status, "ok");
    NodeAssert.strict.equal(last.cycle, started);
    NodeAssert.match(fallback().stdout, /This cycle's catch-up already finished \(ok\)/);
  } finally {
    NodeFS.rmSync(sandbox, { recursive: true, force: true });
  }
});

NodeTest.test("build pointers can be switched and restored", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pointer-")),
  );
  try {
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
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("each server log line starts with its prefix, even when split across writes", () => {
  const stamper = lineStamper(() => "2026-12-01T02:48:50.000Z 60783520ad");
  NodeAssert.strict.equal(
    stamper.write("first\r\nsec"),
    "2026-12-01T02:48:50.000Z 60783520ad first\n",
  );
  NodeAssert.strict.equal(
    stamper.write("ond\nthi"),
    "2026-12-01T02:48:50.000Z 60783520ad second\n",
  );
  NodeAssert.strict.equal(stamper.flush(), "2026-12-01T02:48:50.000Z 60783520ad thi\n");
  NodeAssert.strict.equal(stamper.flush(), "");
});

NodeTest.test("only accepted upstream main history can be installed", () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-acceptance-"));
  try {
    git(repo, "init");
    git(repo, "config", "user.name", "Nuko Test");
    git(repo, "config", "user.email", "nuko@example.test");
    git(repo, "config", "commit.gpgSign", "false");
    const commit = (message) => {
      git(repo, "commit", "--allow-empty", "-m", message);
      return git(repo, "rev-parse", "HEAD");
    };
    const main = commit("Accepted main");
    const next = commit("Unaccepted upstream");
    const tips = { main: next };
    verifyUpdate(repo, main, tips, { main });
    NodeAssert.strict.throws(() => verifyUpdate(repo, next, tips, { main }), /unaccepted/);
    verifyUpdate(repo, next, tips, tips);
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

NodeTest.test("a missing candidate script leaves the installed updater intact", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-refresh-"));
  try {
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
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test(
  "a button request gets a skipped result without raising a failure alert",
  async () => {
    const { job, Skip } = await import("./maintenance.ts");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-request-"));
    const id = "nuko-00000000-0000-4000-8000-000000000001";
    try {
      await job(
        root,
        "update",
        async ({ step }) => {
          step("Fetch Nuko main");
          throw new Skip("Nuko main changed. Check for updates again.");
        },
        { request: id },
      );
      const result = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, "update", `${id}.json`), "utf8"),
      );
      NodeAssert.strict.equal(result.status, "skipped");
      NodeAssert.strict.equal(result.step, "Fetch Nuko main");
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(root, "maintenance-failures")),
        false,
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "the installed Unix wrapper records a failed request when Node cannot start",
  {
    skip: NodePath.sep === "\\",
  },
  async () => {
    const { spawnSync } = await import("node:child_process");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-wrapper-"));
    const id = "nuko-00000000-0000-4000-8000-000000000002";
    try {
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
      const launched = spawnSync("bash", [NodePath.join(maintenance, "update.sh")]);
      NodeAssert.strict.equal(launched.status, 64);
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(update, "request")), false);
      const result = JSON.parse(NodeFS.readFileSync(NodePath.join(update, `${id}.json`), "utf8"));
      NodeAssert.strict.equal(result.status, "failed");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("service update rejects an invalid request and skips a moved target", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-target-")),
  );
  try {
    const repo = NodePath.join(root, "repo");
    const origin = NodePath.join(root, "origin.git");
    NodeFS.mkdirSync(repo);
    NodeFS.mkdirSync(origin);
    git(origin, "init", "--bare");
    git(repo, "init", "-b", "main");
    git(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "Nuko main",
    );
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
    const node = process.execPath;
    const invalid = spawnSync(node, [
      ...args,
      "--request",
      "../invalid",
      "--target",
      "a".repeat(40),
    ]);
    NodeAssert.strict.notEqual(invalid.status, 0);
    const id = "nuko-00000000-0000-4000-8000-000000000003";
    const moved = spawnSync(node, [...args, "--request", id, "--target", "a".repeat(40)]);
    NodeAssert.strict.equal(moved.status, 0, moved.stderr.toString());
    const result = JSON.parse(
      NodeFS.readFileSync(NodePath.join(root, "update", `${id}.json`), "utf8"),
    );
    NodeAssert.strict.equal(result.status, "skipped");
    NodeAssert.strict.match(result.reason, /main changed/);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test(
  "maintenance refresh installs both button request launchers and their coordinator",
  () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-refresh-button-"));
    try {
      const checkout = NodePath.resolve(import.meta.dirname, "../..");
      refreshMaintenance(root, checkout, checkout);
      const installed = NodePath.join(root, "maintenance");
      for (const file of [
        "update.sh",
        "windows-launch.ps1",
        "service.ts",
        "maintenance.ts",
        "acceptance.ts",
      ]) {
        NodeAssert.strict.equal(
          NodeFS.readFileSync(NodePath.join(installed, file), "utf8"),
          NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8"),
        );
      }
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a failed git command leaves git's message in the log and the reason", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-git-failure-"));
  const exitCode = process.exitCode;
  try {
    const repo = NodePath.join(root, "repo");
    NodeFS.mkdirSync(repo);
    git(repo, "init");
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
    NodeAssert.strict.match(log, /stderr:\nfatal: unable to access/);
    NodeAssert.strict.doesNotMatch(JSON.stringify(last) + log, /ghp_|secret/);
  } finally {
    process.exitCode = exitCode;
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("the update job deletes its logs older than a week", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-prune-"));
  try {
    const folder = NodePath.join(root, "update");
    NodeFS.mkdirSync(folder);
    const old = NodePath.join(folder, "old.log");
    const recent = NodePath.join(folder, "recent.log");
    NodeFS.writeFileSync(old, "");
    NodeFS.writeFileSync(recent, "");
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000);
    NodeFS.utimesSync(old, eightDaysAgo, eightDaysAgo);
    await job(root, "update", async () => {});
    NodeAssert.strict.equal(NodeFS.existsSync(old), false);
    NodeAssert.strict.equal(NodeFS.existsSync(recent), true);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

function busyDatabase(root) {
  return import("node:sqlite").then(({ DatabaseSync }) => {
    NodeFS.mkdirSync(NodePath.join(root, "userdata"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "update"), { recursive: true });
    const db = new DatabaseSync(NodePath.join(root, "userdata", "statev2.sqlite"));
    db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT);
      CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT);
      CREATE TABLE orchestration_v2_projection_runtime_requests
        (thread_id TEXT, kind TEXT, status TEXT, payload_json TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items
        (thread_id TEXT, type TEXT, status TEXT, payload_json TEXT);
      INSERT INTO orchestration_v2_projection_threads VALUES
        ('one', 'p1'), ('two', 'p2'), ('three', 'p1');
      INSERT INTO orchestration_v2_projection_runs VALUES
        ('one', 'running'), ('one', 'queued'), ('two', 'waiting'), ('three', 'completed');`);
    return db;
  });
}

NodeTest.test(
  "the switch waits for threads to finish and counts down to a restart that continues them",
  async () => {
    const { job, takeRequest, waitForIdle } = await import("./maintenance.ts");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-wait-"));
    const commit = "a".repeat(40);
    const id = "nuko-00000000-0000-4000-8000-000000000002";
    try {
      const db = await busyDatabase(root);
      NodeFS.writeFileSync(NodePath.join(root, "update", "request"), `${id}\n${"b".repeat(40)}\n`);
      NodeAssert.strict.equal(takeRequest(root, commit, 4242), undefined);
      // Another commit's request stays in the mailbox for the run that installs it.
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(root, "update", "request")), true);
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(root, "update", "claim-4242")),
        false,
      );

      const shown = [];
      let checks = 0;
      const moment = await waitForIdle(root, (name) => shown.push(name), {
        restartAt: () => Date.now() + 10 * 60_000,
        every: 1,
        poll: () => {
          checks += 1;
          if (checks === 2) {
            db.exec(
              "UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE thread_id = 'two'",
            );
          }
          if (checks === 3)
            db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed'");
        },
      });
      NodeAssert.strict.equal(moment, "idle");
      NodeAssert.strict.deepEqual(shown, [
        "Waiting for 2 running threads (switching in ~10 min)",
        "Waiting for 1 running thread (switching in ~10 min)",
      ]);

      db.exec(
        "UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE thread_id = 'one'",
      );
      NodeFS.writeFileSync(NodePath.join(root, "update", "request"), `${id}\n${commit}\n`);
      let restartAt = Date.now() + 10 * 60_000;
      await job(root, "update", async ({ step, adopt }) => {
        step("Test migration on a copy of the database");
        NodeAssert.strict.equal(
          await waitForIdle(root, step, {
            restartAt: () => restartAt,
            every: 1,
            poll: () => {
              const next = takeRequest(root, commit, 4242);
              if (next === undefined) return;
              restartAt = Date.now();
              adopt(next);
            },
          }),
          "restart",
        );
        step("Restarting Nuko on the new build");
      });
      db.close();
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(root, "update", "request")), false);
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(root, "update", "claim-4242")), true);
      NodeAssert.strict.equal(json(NodePath.join(root, "update", `${id}.json`)).status, "ok");
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(root, "update", `${id}.progress.json`)),
        false,
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a thread the server would not continue keeps the switch waiting", async () => {
  const { continuesAfterRestart, waitForIdle } = await import("./maintenance.ts");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-optout-"));
  try {
    (await busyDatabase(root)).close();
    const settings = NodePath.join(root, "userdata", "settings.json");
    NodeAssert.strict.equal(continuesAfterRestart(root, ["p1", "p2"]), true);
    NodeFS.writeFileSync(
      settings,
      JSON.stringify({
        continueThreadsAfterServerUpdate: false,
        projectSettingsOverrides: { p1: { continueThreadsAfterServerUpdate: true } },
      }),
    );
    NodeAssert.strict.equal(continuesAfterRestart(root, ["p1"]), true);
    NodeAssert.strict.equal(continuesAfterRestart(root, ["p1", "p2"]), false);

    const shown = [];
    await NodeAssert.rejects(
      waitForIdle(root, (name) => shown.push(name), { restartAt: () => 0, every: 1, limit: 5 }),
      /after 2 hours/,
    );
    NodeAssert.strict.deepEqual([...new Set(shown)], ["Waiting for 2 running threads to finish"]);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("a thread waiting on an approval or a secret keeps the switch waiting", async () => {
  const { busyThreads, waitForIdle } = await import("./maintenance.ts");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-approval-"));
  try {
    const db = await busyDatabase(root);
    db.exec(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES
      ('one', 'command_approval', 'pending', '{"responseCapability":{"type":"live"}}'),
      ('two', 'command_approval', 'pending', '{"responseCapability":{"type":"message"}}'),
      ('two', 'dynamic_tool_call', 'pending', '{"responseCapability":{"type":"live"}}');`);
    NodeAssert.strict.deepEqual(busyThreads(root), [
      { project: "p1", waiting: true },
      { project: "p2", waiting: false },
    ]);
    db.exec(`DELETE FROM orchestration_v2_projection_runtime_requests;
      INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('two', 'secret_request', 'running', '{"secretStatus":"pending"}');`);
    NodeAssert.strict.deepEqual(
      busyThreads(root).map((thread) => thread.waiting),
      [false, true],
    );
    db.close();
    await NodeAssert.rejects(
      waitForIdle(root, () => {}, { restartAt: () => 0, every: 1, limit: 5 }),
      /after 2 hours/,
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test(
  "a button request blocked by another maintenance job goes back to its mailbox",
  async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { job } = await import("./maintenance.ts");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-requeue-"));
    const id = "nuko-00000000-0000-4000-8000-000000000003";
    try {
      const holder = new DatabaseSync(NodePath.join(root, "maintenance.sqlite"));
      holder.exec("BEGIN EXCLUSIVE");
      let requeued = 0;
      await job(root, "update", async () => NodeAssert.fail("ran while locked"), {
        request: id,
        requeue: () => (requeued += 1),
      });
      holder.close();
      NodeAssert.strict.equal(requeued, 1);
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(root, "update", `${id}.json`)),
        false,
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "the Unix wrapper records a failure for a request its job claimed and then died",
  { skip: NodePath.sep === "\\" },
  async () => {
    const { spawnSync } = await import("node:child_process");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-claimed-"));
    const id = "nuko-00000000-0000-4000-8000-000000000004";
    try {
      const maintenance = NodePath.join(root, "maintenance");
      const update = NodePath.join(root, "update");
      NodeFS.mkdirSync(maintenance);
      NodeFS.mkdirSync(update);
      NodeFS.copyFileSync(
        NodePath.join(import.meta.dirname, "update.sh"),
        NodePath.join(maintenance, "update.sh"),
      );
      // Stands in for a scheduled job that claims a tap arriving while it builds, then is killed
      // before it records a result.
      const fake = NodePath.join(maintenance, "fake-node.sh");
      NodeFS.writeFileSync(
        fake,
        `#!/bin/bash\nprintf '%s\\n%s\\n' ${id} ${"a".repeat(40)} > "${update}/request"\n` +
          `mv "${update}/request" "${update}/claim-$PPID"\nkill -9 $$\n`,
        { mode: 0o700 },
      );
      NodeFS.writeFileSync(
        NodePath.join(maintenance, "runtime.sh"),
        `nuko_load_service_env() { return 0; }\nnuko_maintenance_node() { echo "${fake}"; }\n`,
      );
      const launched = spawnSync("bash", [NodePath.join(maintenance, "update.sh")]);
      NodeAssert.notStrictEqual(launched.status, 0);
      NodeAssert.strict.equal(json(NodePath.join(update, `${id}.json`)).status, "failed");
      NodeAssert.deepStrictEqual(
        NodeFS.readdirSync(update).filter((name) => name.startsWith("claim-")),
        [],
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a routine run refused the maintenance lock leaves a skip the timer retries", () => {
  const { sandbox, phase, cycle } = catchUpSandbox({ conflict: true });
  try {
    using lock = new NodeSqlite.DatabaseSync(NodePath.join(sandbox, "maintenance.sqlite"));
    lock.exec("BEGIN EXCLUSIVE");
    const started = cycle();
    const run = phase("prepare", { T3CODE_THREAD_ID: "routine-worker" });
    NodeAssert.strict.equal(run.status, 0, run.stderr);
    const attempt = json(NodePath.join(sandbox, "catch-up", "attempt.json"));
    NodeAssert.strict.equal(attempt.status, "skipped");
    NodeAssert.strict.equal(attempt.reason, "Another maintenance job is running.");
    NodeAssert.strict.equal(attempt.threadId, "routine-worker");
    // The worker's own copy is what the timer reads for the agent it started.
    const [own] = NodeFS.readdirSync(NodePath.join(sandbox, "catch-up", "attempts"));
    NodeAssert.deepStrictEqual(json(NodePath.join(sandbox, "catch-up", "attempts", own)), attempt);
    NodeAssert.ok([started, cycle()].includes(attempt.cycle));
  } finally {
    NodeFS.rmSync(sandbox, { recursive: true, force: true });
  }
});
