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
  checked,
  commandLog,
  existingBuild,
  git,
  gitFetch,
  job,
  json,
  lineStamper,
  maskSecrets,
  pointLink,
  refreshMaintenance,
  run,
} from "./maintenance.ts";
import { mergeCatalog } from "./merge.ts";
import { comparisonError } from "./test-baseline.ts";

const catchUpScript = NodePath.join(import.meta.dirname, "catch-up.ts");

for (const [name, input, expected] of [
  [
    "plain header",
    "authorization: Bearer fixture-token\nnext line",
    "authorization: Bearer ***\nnext line",
  ],
  [
    "JSON Bearer header",
    '{"headers":{"authorization":"Bearer fixture-token","accept":"application/json"}}',
    '{"headers":{"authorization":"Bearer ***","accept":"application/json"}}',
  ],
  [
    "JSON Basic header",
    '{ "Authorization" : "Basic Zml4dHVyZQ==", "status": "failed" }',
    '{ "Authorization" : "Basic ***", "status": "failed" }',
  ],
  [
    "JSON Token header",
    '{"headers":{"AUTHORIZATION":"Token fixture-token"},"body":"retry later"}',
    '{"headers":{"AUTHORIZATION":"Token ***"},"body":"retry later"}',
  ],
  [
    "ordinary JSON",
    '{"headers":{"x-authorization-status":"Bearer documentation","accept":"application/json"}}',
    '{"headers":{"x-authorization-status":"Bearer documentation","accept":"application/json"}}',
  ],
]) {
  NodeTest.test(`authorization redaction: ${name}`, () => {
    const redacted = maskSecrets(input);
    NodeAssert.strict.equal(redacted, expected);
    NodeAssert.strict.equal(maskSecrets(redacted), redacted);
  });
}

NodeTest.test("authorization redaction: failed command reason and recorded output", () => {
  // A local child emits only canned diagnostics. It receives no environment credentials.
  const output = (scheme, value) =>
    JSON.stringify({ headers: { Authorization: `${scheme} ${value}` }, kind: "fixture" });
  const stdout = output("Basic", "Zml4dHVyZQ==");
  const stderr = output("Bearer", "fixture-token");
  const args = [
    "-e",
    "console.log(process.argv[1]); console.error(process.argv[2]); process.exitCode = 19;",
    "--",
    stdout,
    stderr,
  ];
  NodeAssert.throws(
    () => checked(import.meta.dirname, process.execPath, args, {}),
    (error) => {
      const redactedStdout = output("Basic", "***");
      const redactedStderr = output("Bearer", "***");
      NodeAssert.strict.equal(error.message, `${process.execPath} failed (19): ${redactedStderr}`);
      const log = commandLog(error);
      NodeAssert.ok(log);
      const [command, stderrLabel, stderrLine, stdoutLabel, stdoutLine] = log.split("\n");
      NodeAssert.ok(command.includes(redactedStdout));
      NodeAssert.ok(command.includes(redactedStderr));
      NodeAssert.strict.deepEqual(
        [stderrLabel, stderrLine, stdoutLabel, stdoutLine],
        ["stderr:", redactedStderr, "stdout:", redactedStdout],
      );
      NodeAssert.strict.equal(log.includes("fixture-token") || log.includes("Zml4dHVyZQ=="), false);
      return true;
    },
  );
});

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
  // The catch-up merges in this checkout; a host without a git identity would refuse.
  git(repo, "config", "user.name", "Nuko Test");
  git(repo, "config", "user.email", "nuko@example.test");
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
    // The columns and payload fields busyThreads reads, with threads one and two each running a
    // turn the server can continue after a restart.
    const native = (id) =>
      JSON.stringify({
        driver: "codex",
        providerInstanceId: "codex",
        nativeThreadRef: { driver: "codex", nativeId: id, strength: "strong" },
      });
    const run = (attempt) =>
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
        ('r1', 'one', 1, 'pt1', 'running', NULL, '${run("a1")}'),
        ('r2', 'one', 2, 'pt1', 'queued', NULL, '{}'),
        ('r3', 'two', 1, 'pt2', 'running', NULL, '${run("a3")}'),
        ('r4', 'three', 1, 'pt3', 'completed', '2026-12-03T10:05:00Z', '${run("a4")}');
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
  });
}

NodeTest.test(
  "an update restarts when idle, when every thread continues, or at the quiet time, and else waits",
  async () => {
    const { restartMoment } = await import("./maintenance.ts");
    const now = Date.now();
    const state = { busy: 2, resumable: false, requested: false, now, quietAt: now + 3_600_000 };
    NodeAssert.strict.equal(restartMoment(state), "wait");
    NodeAssert.strict.equal(restartMoment({ ...state, busy: 0 }), "idle");
    // No tap needed when the server continues every running thread.
    NodeAssert.strict.equal(restartMoment({ ...state, resumable: true }), "resumable");
    NodeAssert.strict.equal(
      restartMoment({ ...state, resumable: true, requested: true }),
      "requested",
    );
    // Update does not cut short a thread the server would not continue; the quiet time does.
    NodeAssert.strict.equal(restartMoment({ ...state, requested: true }), "wait");
    NodeAssert.strict.equal(
      restartMoment({ ...state, resumable: false, now: state.quietAt }),
      "quiet time",
    );
  },
);

NodeTest.test("the quiet time is the next 04:00 or the time service.env sets", async () => {
  const { nextQuietTime } = await import("./maintenance.ts");
  const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute);
  NodeAssert.strict.deepEqual(nextQuietTime(at(3, 15), {}), at(4, 4));
  NodeAssert.strict.deepEqual(nextQuietTime(at(3, 3, 59), {}), at(3, 4));
  NodeAssert.strict.deepEqual(nextQuietTime(at(3, 4), {}), at(3, 4));
  NodeAssert.strict.deepEqual(
    nextQuietTime(at(3, 15), { NUKO_UPDATE_QUIET_TIME: "23:30" }),
    at(3, 23, 30),
  );
  NodeAssert.strict.deepEqual(
    nextQuietTime(at(3, 15), { NUKO_UPDATE_QUIET_TIME: "4am" }),
    at(4, 4),
  );
  // 02:30 does not exist on a spring-forward day; the next day's 02:30 still does.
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
});

const releasedAt = new Date(2026, 11, 5, 9, 0);
const releaseAt = (hour, minute = 0, extra = {}) => ({
  last: releasedAt,
  now: new Date(2026, 11, 5, hour, minute),
  requested: false,
  ...extra,
});

NodeTest.test("a scheduled update waits out the release gap after the last install", async () => {
  const { releaseWindow } = await import("./maintenance.ts");
  NodeAssert.strict.deepEqual(releaseWindow(releaseAt(14, 59), {}), {
    release: "later",
    due: new Date(2026, 11, 5, 15, 0),
  });
  NodeAssert.strict.deepEqual(releaseWindow(releaseAt(10), { NUKO_RELEASE_INTERVAL_HOURS: "2" }), {
    release: "later",
    due: new Date(2026, 11, 5, 11, 0),
  });
});

NodeTest.test("a scheduled update installs once the release gap has passed", async () => {
  const { releaseWindow } = await import("./maintenance.ts");
  NodeAssert.strict.deepEqual(releaseWindow(releaseAt(15), {}), { release: "now" });
  NodeAssert.strict.deepEqual(
    releaseWindow(releaseAt(9, 10), { NUKO_RELEASE_INTERVAL_HOURS: "0" }),
    { release: "now" },
  );
  NodeAssert.strict.deepEqual(releaseWindow({ ...releaseAt(9, 10), last: undefined }, {}), {
    release: "now",
  });
});

NodeTest.test("a tap on Update installs inside the release gap", async () => {
  const { releaseWindow } = await import("./maintenance.ts");
  NodeAssert.strict.deepEqual(releaseWindow(releaseAt(9, 10, { requested: true }), {}), {
    release: "now",
  });
});

NodeTest.test("the hour after the quiet time installs inside the release gap", async () => {
  const { releaseWindow } = await import("./maintenance.ts");
  const env = { NUKO_UPDATE_QUIET_TIME: "12:00" };
  NodeAssert.strict.deepEqual(releaseWindow(releaseAt(11, 50), env), {
    release: "later",
    due: new Date(2026, 11, 5, 12, 0),
  });
  NodeAssert.strict.deepEqual(releaseWindow(releaseAt(12, 10), env), { release: "quiet time" });
  // A commit that lands after that hour waits for the rest of the gap.
  NodeAssert.strict.deepEqual(releaseWindow(releaseAt(13, 0), env), {
    release: "later",
    due: new Date(2026, 11, 5, 15, 0),
  });
});

NodeTest.test("an elapsed release gap preserves the scheduled quiet-time restart", async () => {
  const { nextQuietTime, releaseWindow, restartMoment } = await import("./maintenance.ts");
  const env = { NUKO_UPDATE_QUIET_TIME: "04:00", NUKO_RELEASE_INTERVAL_HOURS: "6" };
  const last = new Date(2026, 11, 5, 21);
  const now = new Date(2026, 11, 6, 4, 10);
  const schedule = { last, now, requested: false };
  const gate = releaseWindow(schedule, env);
  const quietAt = gate.release === "quiet time" ? 0 : nextQuietTime(now, env).getTime();
  const moment = restartMoment({
    busy: 1,
    resumable: false,
    requested: false,
    now: now.getTime(),
    quietAt,
  });
  NodeAssert.strict.deepEqual(
    {
      gate,
      everyCommitGate: releaseWindow(schedule, { ...env, NUKO_RELEASE_INTERVAL_HOURS: "0" }),
      moment,
      minutesUntilDeadline: Math.max(0, (quietAt - now.getTime()) / 60_000),
    },
    {
      gate: { release: "quiet time" },
      everyCommitGate: { release: "quiet time" },
      moment: "quiet time",
      minutesUntilDeadline: 0,
    },
  );
});

NodeTest.test("the quiet-time override preserves the ordinary release decisions", async () => {
  const { releaseWindow } = await import("./maintenance.ts");
  const env = { NUKO_UPDATE_QUIET_TIME: "04:00", NUKO_RELEASE_INTERVAL_HOURS: "6" };
  const last = new Date(2026, 11, 5, 21);
  const at = (hour, minute = 0) => new Date(2026, 11, 6, hour, minute);
  const poll = (now, previous = last) =>
    releaseWindow({ last: previous, now, requested: false }, env);
  NodeAssert.strict.deepEqual(releaseWindow({ last, now: at(4, 10), requested: true }, env), {
    release: "now",
  });
  NodeAssert.strict.deepEqual(releaseWindow({ now: at(4, 10), requested: false }, env), {
    release: "now",
  });
  NodeAssert.strict.deepEqual(poll(at(3, 59)), { release: "now" });
  NodeAssert.strict.deepEqual(poll(at(5)), { release: "now" });
  NodeAssert.strict.deepEqual(poll(at(2, 15)), { release: "later", due: at(3) });
  NodeAssert.strict.deepEqual(poll(at(4, 10), new Date(2026, 11, 5, 23, 45)), {
    release: "quiet time",
  });
  NodeAssert.strict.deepEqual(poll(at(4, 10), at(4, 5)), {
    release: "later",
    due: at(10, 5),
  });
});

NodeTest.test("a host without a release record times the gap from its current build", async () => {
  const { lastRelease, releaseFile } = await import("./maintenance.ts");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-last-release-"));
  try {
    NodeAssert.strict.equal(lastRelease(root), undefined);
    NodeFS.writeFileSync(NodePath.join(root, "current"), "");
    NodeAssert.strict.deepEqual(
      lastRelease(root),
      NodeFS.lstatSync(NodePath.join(root, "current")).mtime,
    );
    NodeFS.mkdirSync(NodePath.join(root, "update"));
    NodeFS.writeFileSync(releaseFile(root), `${releasedAt.toISOString()}\n`);
    NodeAssert.strict.deepEqual(lastRelease(root), releasedAt);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

function stopContinuing(root) {
  NodeFS.writeFileSync(
    NodePath.join(root, "userdata", "settings.json"),
    JSON.stringify({ continueThreadsAfterServerUpdate: false }),
  );
}

NodeTest.test(
  "a thread the server would not continue holds the restart until the quiet time without pausing runs",
  async () => {
    const { RESTART_PAUSE_MS, restartPauseFile, resumeLaunches, waitForIdle } =
      await import("./maintenance.ts");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-busy-"));
    try {
      (await busyDatabase(root)).close();
      stopContinuing(root);
      const quietAt = new Date(Date.now() + 3_600_000);
      const shown = [];
      let checks = 0;
      await NodeAssert.rejects(
        waitForIdle(root, (name) => shown.push(name), {
          quietAt,
          every: 1,
          poll: () => {
            // Routines and watchers keep running while the update waits.
            NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), false);
            if (++checks === 50) throw new Error("still waiting");
          },
        }),
        /still waiting/,
      );
      const clock = `${String(quietAt.getHours()).padStart(2, "0")}:${String(quietAt.getMinutes()).padStart(2, "0")}`;
      NodeAssert.strict.deepEqual(shown, [
        `Waiting for 2 running threads to finish (restarting at ${clock} at the latest)`,
      ]);

      NodeAssert.strict.equal(
        await waitForIdle(root, () => {}, { quietAt: new Date(Date.now() + 20), every: 1 }),
        "quiet time",
      );
      // Runs pause just before the restart; a pause the job stops renewing ends by itself.
      const { until } = json(restartPauseFile(root));
      NodeAssert.ok(until > Date.now() && until <= Date.now() + RESTART_PAUSE_MS);
      resumeLaunches(root);
      NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("the update restarts once threads finish, or at once for Update", async () => {
  const { job, takeRequest, waitForIdle } = await import("./maintenance.ts");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-wait-"));
  const commit = "a".repeat(40);
  const id = "nuko-00000000-0000-4000-8000-000000000002";
  const later = () => new Date(Date.now() + 3_600_000);
  try {
    const db = await busyDatabase(root);
    stopContinuing(root);
    NodeFS.writeFileSync(NodePath.join(root, "update", "request"), `${id}\n${"b".repeat(40)}\n`);
    NodeAssert.strict.equal(takeRequest(root, commit, 4242), undefined);
    // Another commit's request stays in the mailbox for the run that installs it.
    NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(root, "update", "request")), true);
    NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(root, "update", "claim-4242")), false);

    let checks = 0;
    const moment = await waitForIdle(root, () => {}, {
      quietAt: later(),
      every: 1,
      poll: () => {
        checks += 1;
        if (checks === 2)
          db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed'");
      },
    });
    NodeAssert.strict.equal(moment, "idle");
    // Idle held for a check with runs paused, so nothing launched between it and the restart.
    NodeAssert.strict.equal(checks, 3);
    NodeAssert.strict.equal(
      NodeFS.existsSync(NodePath.join(root, "update", "restart-pending.json")),
      true,
    );
    NodeFS.rmSync(NodePath.join(root, "userdata", "settings.json"));

    db.exec(
      "UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE thread_id = 'one'",
    );
    NodeFS.writeFileSync(NodePath.join(root, "update", "request"), `${id}\n${commit}\n`);
    let adopted = false;
    await job(root, "update", async ({ step, adopt }) => {
      step("Test migration on a copy of the database");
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
});

NodeTest.test(
  "an update restarts on its own when the server continues every running thread",
  async () => {
    const { RESTART_PAUSE_MS, restartPauseFile, waitForIdle } = await import("./maintenance.ts");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-resumable-"));
    try {
      const db = await busyDatabase(root);
      const later = new Date(Date.now() + 3_600_000);
      let checks = 0;
      NodeAssert.strict.equal(
        await waitForIdle(root, () => {}, { quietAt: later, every: 1, poll: () => checks++ }),
        "resumable",
      );
      // One more check with runs paused confirms it, as for idle.
      NodeAssert.strict.equal(checks, 2);
      NodeAssert.strict.equal(NodeFS.existsSync(restartPauseFile(root)), true);

      // A run that cannot be continued appears during that check: the pause ends and it waits.
      NodeFS.rmSync(restartPauseFile(root));
      checks = 0;
      const shown = [];
      await NodeAssert.rejects(
        waitForIdle(root, (name) => shown.push(name), {
          quietAt: later,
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
      NodeAssert.strict.equal(shown.length, 1);

      // A pause that lapsed between checks (the host slept) is written again and checked again.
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
      db.close();
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a waiting update gives way to a tap for a newer commit at once", async () => {
  const { requestWatch, waitForIdle } = await import("./maintenance.ts");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-newer-"));
  try {
    (await busyDatabase(root)).close();
    stopContinuing(root);
    const mailbox = NodePath.join(root, "update", "request");
    const newer = "b".repeat(40);
    const notes = [];
    let checks = 0;
    const watch = requestWatch(root, "a".repeat(40), 4242, {
      adopted: false,
      adopt: () => NodeAssert.fail("adopted another commit's request"),
      note: (message) => notes.push(message),
    });
    await NodeAssert.rejects(
      waitForIdle(root, () => {}, {
        ...watch,
        quietAt: new Date(Date.now() + 3_600_000),
        every: 1,
        poll: () => {
          checks += 1;
          if (checks === 3)
            NodeFS.writeFileSync(mailbox, `nuko-00000000-0000-4000-8000-000000000003\n${newer}\n`);
          watch.poll();
        },
      }),
      /newer Nuko is waiting/,
    );
    NodeAssert.strict.equal(checks, 3);
    NodeAssert.strict.deepEqual(notes, [`Giving way to the update request for ${newer}.`]);
    // The request stays for the job that installs it.
    NodeAssert.strict.match(NodeFS.readFileSync(mailbox, "utf8"), new RegExp(newer));
    NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(root, "update", "claim-4242")), false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("Update waits for a thread the server would not continue", async () => {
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
    NodeAssert.strict.equal(
      await waitForIdle(root, () => {}, {
        requested: () => true,
        quietAt: new Date(Date.now() + 20),
        every: 1,
      }),
      "quiet time",
    );
    await NodeAssert.rejects(
      waitForIdle(root, () => {}, {
        requested: () => true,
        quietAt: new Date(Date.now() + 3_600_000),
        every: 1,
        requestLimit: 20,
      }),
      /after 2 hours/,
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test("the idle check counts open background work and approvals", async () => {
  const { busyThreads } = await import("./maintenance.ts");
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-approval-"));
  try {
    const db = await busyDatabase(root);
    db.exec(`INSERT INTO orchestration_v2_projection_runtime_requests
        (thread_id, kind, status, payload_json) VALUES
      ('one', 'command_approval', 'pending', '{"responseCapability":{"type":"live"}}'),
      ('two', 'command_approval', 'pending', '{"responseCapability":{"type":"message"}}'),
      ('two', 'dynamic_tool_call', 'pending', '{"responseCapability":{"type":"live"}}');`);
    NodeAssert.strict.deepEqual(busyThreads(root), [
      { project: "p1", continued: false },
      { project: "p2", continued: true },
    ]);
    db.exec(`DELETE FROM orchestration_v2_projection_runtime_requests;
      INSERT INTO orchestration_v2_projection_turn_items
        (thread_id, type, status, payload_json) VALUES
        ('two', 'secret_request', 'running', '{"secretStatus":"pending"}');`);
    NodeAssert.strict.deepEqual(
      busyThreads(root).map((thread) => thread.continued),
      [true, false],
    );

    db.exec(`UPDATE orchestration_v2_projection_runs SET status = 'completed';
      DELETE FROM orchestration_v2_projection_turn_items;`);
    NodeAssert.strict.deepEqual(busyThreads(root), []);
    // A background command, monitor or subagent outlives its turn; a restart would end it.
    db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json =
        json_set(payload_json, '$.pendingBackgroundTasks', json('[{"taskId":"t1"}]'))
        WHERE thread_id = 'one';
      UPDATE orchestration_v2_projection_provider_threads SET payload_json =
        json_set(payload_json, '$.pendingBackgroundTasks', json('[]')) WHERE thread_id = 'two';
      INSERT INTO orchestration_v2_projection_turn_items
        (thread_id, type, status, payload_json) VALUES
        ('three', 'subagent', 'running', '{}'), ('two', 'command_execution', 'completed', '{}');`);
    NodeAssert.strict.deepEqual(
      busyThreads(root).map((thread) => thread.project),
      ["p1", "p1"],
    );
    db.exec(`UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = json_remove(payload_json, '$.pendingBackgroundTasks');
      DELETE FROM orchestration_v2_projection_turn_items;
      INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json)
        VALUES ('r5', 'two', 2, 'queued', '{"queueHeld":true}');`);
    // A queue Stop held waits for Julio, and a restart keeps it.
    NodeAssert.strict.deepEqual(busyThreads(root), []);
    db.exec(`INSERT INTO orchestration_v2_projection_subagents VALUES
      ('two', 'provider_native', 'running'), ('one', 'provider_native', 'completed');`);
    NodeAssert.strict.deepEqual(
      busyThreads(root).map((thread) => thread.project),
      ["p2"],
    );
    db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at = 'now'");
    NodeAssert.strict.deepEqual(busyThreads(root), []);
    db.close();
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

NodeTest.test(
  "a busy thread counts as continued only when the server would continue it",
  async () => {
    const { busyThreads } = await import("./maintenance.ts");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-continued-"));
    try {
      const db = await busyDatabase(root);
      const continued = () => busyThreads(root).map((thread) => thread.continued);
      NodeAssert.strict.deepEqual(continued(), [true, true]);
      // Each change below, made to a fresh copy, is one the server's restartContinuationRun refuses.
      const refused = [
        `UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', '2999-01-01T00:00:00.000Z')`,
        `UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledOverride', 'settled')`,
        "UPDATE orchestration_v2_projection_threads SET archived_at = '2026-12-03T10:00:00Z'",
        "UPDATE orchestration_v2_projection_provider_turns SET status = 'completed'",
        `UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = json_set(payload_json, '$.nativeThreadRef.strength', 'weak')`,
        "UPDATE orchestration_v2_projection_provider_threads SET owner_node_id = 'node-1'",
        "UPDATE orchestration_v2_projection_provider_sessions SET status = 'stopped'",
        `UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.providerInstanceId', 'claude')`,
        `INSERT INTO orchestration_v2_projection_runtime_requests VALUES
        ('one', 'command_approval', 'expired', '{"responseCapability":{"type":"not_resumable"}}', 'u1'),
        ('two', 'command_approval', 'expired', '{"responseCapability":{"type":"not_resumable"}}', 'u2')`,
      ];
      for (const change of refused) {
        const other = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-refused-"));
        try {
          const changed = await busyDatabase(other);
          changed.exec(change);
          changed.close();
          NodeAssert.strict.deepEqual(
            busyThreads(other).map((thread) => thread.continued),
            [false, false],
            change,
          );
        } finally {
          NodeFS.rmSync(other, { recursive: true, force: true });
        }
      }
      // A snooze that already ended does not stop it.
      db.exec(`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.snoozedUntil', '2000-01-01T00:00:00.000Z')`);
      NodeAssert.strict.deepEqual(continued(), [true, true]);

      // A finished thread whose background shell still runs is busy, and the server does not
      // continue it unless its turn awaits the shell.
      db.exec(`UPDATE orchestration_v2_projection_runs SET status = 'completed',
        completed_at = '2026-12-03T10:05:00Z' WHERE thread_id = 'two';
      UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json,
        '$.pendingBackgroundTasks', json('[{"taskId":"t1","kind":"command"}]')) WHERE thread_id = 'two';`);
      NodeAssert.strict.deepEqual(busyThreads(root), [
        { project: "p1", continued: true },
        { project: "p2", continued: false },
      ]);
      // One its turn awaits is continued, and a thread whose only open work is a task delegated to
      // another thread loses nothing: that thread is checked on its own.
      db.exec(`UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json,
        '$.pendingBackgroundTasks[0].awaited', json('true')) WHERE thread_id = 'two';
      INSERT INTO orchestration_v2_projection_turn_items (thread_id, type, status, payload_json)
        VALUES ('three', 'subagent', 'running', '{"origin":"app_owned","childThreadId":"four"}');`);
      NodeAssert.strict.deepEqual(busyThreads(root), [
        { project: "p1", continued: true },
        { project: "p1", continued: true },
        { project: "p2", continued: true },
      ]);
      db.close();
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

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

NodeTest.test(
  "containedUpstream identifies only unaccepted upstream commits already in Nuko main",
  async () => {
    const { containedUpstream } = await import("./acceptance.ts");
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-contained-"));
    try {
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.name", "Nuko Test");
      git(repo, "config", "user.email", "nuko@example.test");
      git(repo, "config", "commit.gpgSign", "false");
      const commit = (file, text) => {
        NodeFS.writeFileSync(NodePath.join(repo, file), text);
        git(repo, "add", file);
        git(repo, "commit", "-m", `${file}: ${text.trim()}`);
        return git(repo, "rev-parse", "HEAD");
      };
      const base = commit("base.txt", "base\n");
      const u1 = commit("u.txt", "u1\n");
      const u2 = commit("u.txt", "u2\n");
      const u3 = commit("u.txt", "u3\n");
      // Nuko main merged u2 manually while upstream moved on to u3.
      git(repo, "reset", "--hard", base);
      git(repo, "merge", "--no-ff", "--no-edit", u2);
      const nukoMain = commit("nuko.txt", "nuko work\n");

      NodeAssert.strict.equal(containedUpstream(repo, nukoMain, u3, u1), u2);
      NodeAssert.strict.equal(containedUpstream(repo, nukoMain, u3, u2), undefined);

      // Divergent accepted commit is rejected.
      git(repo, "reset", "--hard", base);
      const otherAccepted = commit("other.txt", "other\n");
      NodeAssert.strict.throws(
        () => containedUpstream(repo, nukoMain, u3, otherAccepted),
        /does not include the last accepted commit/,
      );

      // Criss-cross upstream merge bases: two already-accepted bases return undefined;
      // two unaccepted bases are rejected until nightly catch-up merges upstream.
      git(repo, "reset", "--hard", base);
      const branchA = commit("a.txt", "a\n");
      git(repo, "reset", "--hard", base);
      const branchB = commit("b.txt", "b\n");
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
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "publishAcceptance records an accepted main commit without moving main and enforces its lease",
  async () => {
    const { acceptanceRef, acceptanceRefspec, publishAcceptance, readAcceptance, verifyUpdate } =
      await import("./acceptance.ts");
    const box = publishSandbox();
    try {
      // Simulate a manual merge PR already pushed to origin/main, plus a newer unmerged upstream commit.
      git(box.repo, "push", "origin", `${box.merged}:refs/heads/main`);
      const mainBefore = box.tip();
      git(box.repo, "checkout", "--detach", box.upstreamMain);
      NodeFS.writeFileSync(NodePath.join(box.repo, "later-upstream.txt"), "later\n");
      git(box.repo, "add", "later-upstream.txt");
      git(box.repo, "commit", "-m", "later upstream");
      const newerUpstream = git(box.repo, "rev-parse", "HEAD");
      git(box.repo, "checkout", "main");

      // Before acceptance, verifyUpdate blocks main.
      NodeAssert.strict.throws(
        () => verifyUpdate(box.repo, box.merged, { main: newerUpstream }, { main: box.base }),
        /unaccepted/,
      );

      publishAcceptance(box.repo, box.merged, box.upstreamMain, undefined);
      NodeAssert.strict.equal(box.tip(), mainBefore);
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const first = readAcceptance(box.repo, box.sandbox);
      NodeAssert.ok(first.ref);
      NodeAssert.deepStrictEqual(first.record, {
        commit: box.merged,
        upstream: { main: box.upstreamMain },
      });

      // After acceptance, main and a follow-up Nuko-only commit pass verifyUpdate,
      // while the newer unaccepted upstream commit is still rejected.
      verifyUpdate(box.repo, box.merged, { main: newerUpstream }, first.record.upstream);
      NodeFS.writeFileSync(NodePath.join(box.repo, "nuko-only.txt"), "nuko follow-up\n");
      git(box.repo, "add", "nuko-only.txt");
      git(box.repo, "commit", "-m", "nuko follow-up");
      const followUp = git(box.repo, "rev-parse", "HEAD");
      git(box.repo, "push", "origin", "main");
      verifyUpdate(box.repo, followUp, { main: newerUpstream }, first.record.upstream);
      NodeAssert.strict.throws(
        () => verifyUpdate(box.repo, newerUpstream, { main: newerUpstream }, first.record.upstream),
        /unaccepted/,
      );

      // A stale lease is rejected, while chaining onto the current ref succeeds without pushing tags.
      const { commandLog } = await import("./maintenance.ts");
      NodeAssert.strict.throws(
        () => publishAcceptance(box.repo, followUp, box.upstreamMain, undefined),
        (error) =>
          /stale info/.test(commandLog(error) ?? "") && commandLog(error)?.includes(acceptanceRef),
      );
      git(box.repo, "config", "push.followTags", "true");
      git(box.repo, "tag", "-a", "v-local-tag", "-m", "local annotated tag", followUp);
      publishAcceptance(box.repo, followUp, box.upstreamMain, first.ref);
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const second = readAcceptance(box.repo, box.sandbox);
      NodeAssert.strict.equal(git(box.repo, "rev-parse", `${second.ref}^2`), first.ref);
      NodeAssert.strict.equal(box.tip(), followUp);
      NodeAssert.strict.equal(git(NodePath.join(box.sandbox, "origin.git"), "tag", "-l"), "");
    } finally {
      NodeFS.rmSync(box.sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "update and publisher acceptance failures name the command that accepts current main",
  async () => {
    const { acceptCommand, verifyUpdate } = await import("./acceptance.ts");
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-accept-msg-"));
    try {
      git(repo, "init");
      git(repo, "config", "user.name", "Nuko Test");
      git(repo, "config", "user.email", "nuko@example.test");
      git(repo, "config", "commit.gpgSign", "false");
      git(repo, "commit", "--allow-empty", "-m", "accepted");
      const accepted = git(repo, "rev-parse", "HEAD");
      git(repo, "commit", "--allow-empty", "-m", "unaccepted");
      const unaccepted = git(repo, "rev-parse", "HEAD");
      NodeAssert.strict.throws(
        () => verifyUpdate(repo, unaccepted, { main: unaccepted }, { main: accepted }),
        (error) => error instanceof Error && error.message.includes(acceptCommand),
      );
      for (const script of ["update-ios-testflight.sh", "update-desktop-mac.sh"]) {
        const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, script), "utf8");
        NodeAssert.ok(
          source.includes(acceptCommand),
          `${script} failure message must name ${acceptCommand}`,
        );
      }
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "catch-up accept ignores a finished cycle and busy threads, and leaves cycle state untouched",
  async () => {
    const { sandbox, phase, cycle } = catchUpSandbox({ conflict: false });
    try {
      // Simulate a cycle that already failed tonight AND an active thread in the database.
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
      const db = await busyDatabase(sandbox);
      db.close();

      // fallback is blocked by the finished cycle, and a stale prepared.json from another
      // repository blocks nightly commands, while accept ignores both.
      NodeAssert.match(phase("fallback").stdout, /This cycle's catch-up already finished/);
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
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(sandbox, "maintenance-failures")),
        false,
      );

      // A failing accept (diverged accepted commit) exits 1 without overwriting last.json,
      // writing attempt.json, or queuing a nightly failure alert.
      NodeFS.writeFileSync(
        NodePath.join(folder, "accepted.json"),
        JSON.stringify({ commit: "a".repeat(40), upstream: { main: "b".repeat(40) } }),
      );
      const failedRun = phase("accept", { T3CODE_THREAD_ID: "caller-thread" });
      NodeAssert.strict.equal(failedRun.status, 1);
      NodeAssert.deepStrictEqual(json(NodePath.join(folder, "last.json")), priorLast);
      NodeAssert.strict.equal(NodeFS.existsSync(NodePath.join(folder, "attempt.json")), false);
      NodeAssert.strict.equal(
        NodeFS.existsSync(NodePath.join(sandbox, "maintenance-failures")),
        false,
      );
    } finally {
      NodeFS.rmSync(sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "nightly.sh accept routes to catch-up.ts accept and a locked accept exits non-zero",
  { skip: NodePath.sep === "\\" },
  () => {
    const { sandbox, phase } = catchUpSandbox({ conflict: false });
    try {
      const maintenance = NodePath.join(sandbox, "maintenance");
      NodeFS.mkdirSync(maintenance);
      NodeFS.copyFileSync(
        NodePath.join(import.meta.dirname, "nightly.sh"),
        NodePath.join(maintenance, "nightly.sh"),
      );
      const fake = NodePath.join(maintenance, "fake-node.sh");
      NodeFS.writeFileSync(fake, '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
      NodeFS.writeFileSync(
        NodePath.join(maintenance, "runtime.sh"),
        `nuko_load_service_env() { return 0; }\nnuko_maintenance_node() { echo "${fake}"; }\n`,
      );
      const routed = NodeChildProcess.spawnSync(
        "bash",
        [NodePath.join(maintenance, "nightly.sh"), "accept", "--dry-run"],
        { encoding: "utf8" },
      );
      NodeAssert.strict.equal(routed.status, 0, routed.stderr);
      NodeAssert.deepStrictEqual(routed.stdout.trim().split("\n"), [
        NodePath.join(maintenance, "catch-up.ts"),
        "accept",
        "--dry-run",
      ]);

      // When another maintenance job holds the lock, accept must exit non-zero rather than
      // appearing to succeed.
      using lock = new NodeSqlite.DatabaseSync(NodePath.join(sandbox, "maintenance.sqlite"));
      lock.exec("BEGIN EXCLUSIVE");
      const locked = phase("accept");
      NodeAssert.strict.equal(locked.status, 1);
      NodeAssert.match(locked.stderr, /Another maintenance job is running/);
    } finally {
      NodeFS.rmSync(sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "catch-up prepare records checkBase from the last accepted commit when main holds unaccepted upstream",
  () => {
    const sandbox = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-checkbase-")),
    );
    try {
      const work = NodePath.join(sandbox, "work");
      NodeFS.mkdirSync(work);
      git(work, "init", "-b", "main");
      git(work, "config", "user.name", "Nuko Test");
      git(work, "config", "user.email", "nuko@example.test");
      git(work, "config", "commit.gpgSign", "false");
      const commit = (file, text) => {
        NodeFS.writeFileSync(NodePath.join(work, file), text);
        git(work, "add", file);
        git(work, "commit", "-m", `${file}: ${text.trim()}`);
        return git(work, "rev-parse", "HEAD");
      };
      const acceptedUpstream = commit("base.txt", "base\n");
      const acceptedMain = commit("nuko.txt", "accepted nuko\n");
      git(work, "reset", "--hard", acceptedUpstream);
      const manualUpstream = commit("upstream.txt", "upstream-1\n");
      git(work, "reset", "--hard", acceptedMain);
      git(work, "merge", "--no-ff", "--no-edit", manualUpstream);
      const mainWithManualMerge = git(work, "rev-parse", "HEAD");
      for (const [name, tip] of [
        ["origin", mainWithManualMerge],
        ["upstream", manualUpstream],
      ]) {
        git(sandbox, "init", "--bare", `${name}.git`);
        git(work, "push", NodePath.join(sandbox, `${name}.git`), `${tip}:refs/heads/main`);
      }
      const repo = NodePath.join(sandbox, "checkout");
      git(sandbox, "clone", NodePath.join(sandbox, "origin.git"), repo);
      git(repo, "config", "user.name", "Nuko Test");
      git(repo, "config", "user.email", "nuko@example.test");
      git(repo, "remote", "add", "upstream", NodePath.join(sandbox, "upstream.git"));
      NodeFS.mkdirSync(NodePath.join(sandbox, "catch-up"));
      NodeFS.writeFileSync(
        NodePath.join(sandbox, "catch-up", "accepted.json"),
        JSON.stringify({ commit: acceptedMain, upstream: { main: acceptedUpstream } }),
      );
      const env = { ...process.env };
      delete env.T3CODE_THREAD_ID;
      const run = NodeChildProcess.spawnSync(
        process.execPath,
        [catchUpScript, "prepare", "--sandbox", sandbox, "--repo", repo],
        { encoding: "utf8", env },
      );
      NodeAssert.strict.equal(run.status, 0, run.stderr);
      const prepared = json(NodePath.join(sandbox, "catch-up", "prepared.json"));
      NodeAssert.strict.equal(prepared.base, mainWithManualMerge);
      NodeAssert.strict.equal(prepared.checkBase, acceptedMain);
    } finally {
      NodeFS.rmSync(sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "publishCatchUp refreshes a moved acceptance lease and refuses to regress newer acceptance",
  async () => {
    const { acceptanceRefspec, publishAcceptance, publishCatchUp, readAcceptance } =
      await import("./acceptance.ts");
    const box = publishSandbox();
    try {
      // Simulate an earlier acceptance published at base before nightly started.
      publishAcceptance(box.repo, box.base, box.base, undefined);
      gitFetch(box.repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const initial = readAcceptance(box.repo, box.sandbox);

      // While nightly prepares, a second commit lands and on-demand accept publishes a new ref
      // still within nightly's upstreamMain.
      const landed = box.land("worker.txt", "landed while nightly verified\n");
      gitFetch(box.repo, "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
      publishAcceptance(box.repo, landed, box.base, initial.ref);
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
      const finalAcceptance = readAcceptance(box.repo, box.sandbox);
      NodeAssert.strict.equal(
        git(box.repo, "rev-parse", `${finalAcceptance.ref}^2`),
        concurrent.ref,
      );

      // If a newer upstream commit was already accepted, publishCatchUp refuses to regress it.
      git(box.repo, "checkout", "--detach", box.upstreamMain);
      NodeFS.writeFileSync(NodePath.join(box.repo, "newer-up.txt"), "newer upstream\n");
      git(box.repo, "add", "newer-up.txt");
      git(box.repo, "commit", "-m", "newer upstream");
      const newerUpstream = git(box.repo, "rev-parse", "HEAD");
      git(box.repo, "checkout", "main");
      git(box.repo, "merge", "--no-ff", "--no-edit", newerUpstream);
      const mainWithNewer = git(box.repo, "rev-parse", "HEAD");
      git(box.repo, "push", "origin", `${mainWithNewer}:refs/heads/main`);
      publishAcceptance(box.repo, mainWithNewer, newerUpstream, finalAcceptance.ref);

      await NodeAssert.rejects(
        publishCatchUp({
          ...publishOptions(box, async () => NodeAssert.fail("Should not absorb")),
          commit: mainWithNewer,
          base: mainWithNewer,
          upstreamMain: box.upstreamMain,
          acceptance: finalAcceptance.ref,
        }),
        /newer upstream main commit/,
      );
    } finally {
      NodeFS.rmSync(box.sandbox, { recursive: true, force: true });
    }
  },
);

/**
 * Disposable sandbox with a stub `vp` toolchain, server entry, and Effect SQLite stubs so
 * `catch-up.ts` runs its real verification and publication path without external packages.
 */
function verifiableCatchUpSandbox() {
  const sandbox = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-verify-sandbox-")),
  );
  const work = NodePath.join(sandbox, "work");
  NodeFS.mkdirSync(work);
  git(work, "init", "-b", "main");
  git(work, "config", "user.name", "Nuko Test");
  git(work, "config", "user.email", "nuko@example.test");
  git(work, "config", "commit.gpgSign", "false");

  const writeFile = (rel, content) => {
    const target = NodePath.join(work, rel);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content);
  };
  const commit = (message) => {
    git(work, "add", "-A");
    git(work, "commit", "-m", message);
    return git(work, "rev-parse", "HEAD");
  };

  writeFile(".gitignore", "node_modules/\n");
  writeFile(
    "package.json",
    JSON.stringify({ name: "nuko-stub", engines: { node: process.versions.node } }, null, 2) + "\n",
  );
  writeFile(
    "apps/server/src/persistence/Migrations.ts",
    `export const MIGRATIONS = [\n  [1, "init"],\n] as const;\n`,
  );
  writeFile(
    "apps/server/src/persistence/Sqlite.ts",
    `import { DatabaseSync } from "node:sqlite";
export function layerFromPath(file) {
  const db = new DatabaseSync(file);
  db.exec(\`
    CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT OR IGNORE INTO effect_sql_migrations (migration_id, name) VALUES (1, 'init');
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);
  \`);
  db.close();
  return { pipe: () => ({}) };
}
`,
  );
  writeFile(
    "apps/server/dist/bin.mjs",
    `import * as FS from "node:fs";
import * as HTTP from "node:http";
import * as Path from "node:path";
import { DatabaseSync } from "node:sqlite";
const baseDir = process.argv[process.argv.indexOf("--base-dir") + 1];
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const userdata = Path.join(baseDir, "userdata");
FS.mkdirSync(userdata, { recursive: true });
const db = new DatabaseSync(Path.join(userdata, "statev2.sqlite"));
db.exec(\`
  CREATE TABLE IF NOT EXISTS effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  INSERT OR IGNORE INTO effect_sql_migrations (migration_id, name) VALUES (1, 'init');
  CREATE TABLE IF NOT EXISTS orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);
  INSERT OR IGNORE INTO orchestration_v2_projection_threads (thread_id, deleted_at) VALUES ('t1', NULL);
\`);
db.close();
const server = HTTP.createServer((_req, res) => { res.statusCode = 200; res.end("ok"); });
server.listen(port, "127.0.0.1", () => {
  FS.writeFileSync(Path.join(userdata, "server-runtime.json"), JSON.stringify({ pid: process.pid, port }));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
  );
  writeFile("apps/server/dist/client/index.html", "<!doctype html>\n");
  writeFile("scripts/nuko/stub.test.ts", `export const ok = true;\n`);
  const baseUpstream = commit("base");

  // Stub node_modules installed into each worktree by fake `vp i`.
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
  const vpBin = NodePath.join(binDir, "vp");
  NodeFS.writeFileSync(
    vpBin,
    `#!/bin/bash
set -euo pipefail
printf '%s\\n' "$*" >> "${vpLog}"
if [[ "$1" == "i" ]]; then
  mkdir -p apps/server/node_modules
  cp -R "${stubModules}/." apps/server/node_modules/
fi
if [[ "$1" == "run" && "\${2:-}" == "check:changed" ]]; then
  if [[ "\${FAIL_CHECK_CHANGED:-}" == "1" ]]; then
    echo "simulated check:changed failure" >&2
    exit 1
  fi
  if [[ -n "\${ON_CHECK_CHANGED_HOOK:-}" && -x "\${ON_CHECK_CHANGED_HOOK}" ]]; then
    "\${ON_CHECK_CHANGED_HOOK}"
  fi
fi
`,
    { mode: 0o700 },
  );

  return { sandbox, work, writeFile, commit, baseUpstream, binDir, vpLog };
}

NodeTest.test(
  "catch-up accept runs verification, keeps ref unchanged on failure or dry-run, publishes only contained upstream, and flags newer upstream PRs",
  { skip: NodePath.sep === "\\" },
  async () => {
    const { acceptCommand, acceptanceRef, acceptanceRefspec, readAcceptance, verifyUpdate } =
      await import("./acceptance.ts");
    const ctx = verifiableCatchUpSandbox();
    const { sandbox, work, writeFile, commit, baseUpstream, binDir, vpLog } = ctx;
    try {
      // Accepted Nuko main at M1 (with baseUpstream).
      writeFile("nuko-1.txt", "nuko 1\n");
      const acceptedMain = commit("nuko 1");
      // Upstream advances u1 -> u2 -> u3.
      git(work, "reset", "--hard", baseUpstream);
      writeFile("up.txt", "u1\n");
      const u1 = commit("upstream 1");
      writeFile("up.txt", "u2\n");
      const u2 = commit("upstream 2");
      writeFile("up.txt", "u3\n");
      const u3 = commit("upstream 3");

      // Manual PR merges u1 into Nuko main -> M2.
      git(work, "reset", "--hard", acceptedMain);
      git(work, "merge", "--no-ff", "--no-edit", u1);
      const manualMergedMain = git(work, "rev-parse", "HEAD");

      const origin = NodePath.join(sandbox, "origin.git");
      const upstream = NodePath.join(sandbox, "upstream.git");
      git(sandbox, "init", "--bare", "-b", "main", origin);
      git(sandbox, "init", "--bare", "-b", "main", upstream);
      git(work, "push", origin, `${manualMergedMain}:refs/heads/main`);
      git(work, "push", upstream, `${u2}:refs/heads/main`);

      const repo = NodePath.join(sandbox, "checkout");
      git(sandbox, "clone", origin, repo);
      git(repo, "config", "user.name", "Nuko Test");
      git(repo, "config", "user.email", "nuko@example.test");
      git(repo, "remote", "add", "upstream", upstream);
      NodeFS.mkdirSync(NodePath.join(sandbox, "catch-up"));
      NodeFS.writeFileSync(
        NodePath.join(sandbox, "catch-up", "accepted.json"),
        JSON.stringify({ commit: acceptedMain, upstream: { main: baseUpstream } }),
      );

      const runAccept = (extraArgs = [], extraEnv = {}) => {
        const env = {
          ...process.env,
          VITE_PLUS_BIN_DIR: binDir,
          NUKO_NODE: process.execPath,
          ...extraEnv,
        };
        delete env.T3CODE_THREAD_ID;
        return NodeChildProcess.spawnSync(
          process.execPath,
          [catchUpScript, "accept", "--sandbox", sandbox, "--repo", repo, ...extraArgs],
          { encoding: "utf8", env },
        );
      };

      // 1. Failing check exits 1 and leaves acceptance ref untouched.
      const failed = runAccept([], { FAIL_CHECK_CHANGED: "1" });
      NodeAssert.strict.equal(failed.status, 1);
      NodeAssert.strict.equal(
        run(origin, "git", ["rev-parse", "--verify", acceptanceRef]).status !== 0,
        true,
      );

      // 2. Passing dry-run exits 0, runs check:changed against acceptedMain, and leaves ref untouched.
      NodeFS.rmSync(vpLog, { force: true });
      const dry = runAccept(["--dry-run"]);
      NodeAssert.strict.equal(dry.status, 0, dry.stderr);
      NodeAssert.match(
        dry.stdout,
        new RegExp(`Dry run verified ${manualMergedMain} \\(upstream main ${u1}\\)`),
      );
      NodeAssert.match(
        NodeFS.readFileSync(vpLog, "utf8"),
        new RegExp(`run check:changed ${acceptedMain}`),
      );
      NodeAssert.strict.equal(
        run(origin, "git", ["rev-parse", "--verify", acceptanceRef]).status !== 0,
        true,
      );

      // 3. Passing publish records only contained u1 (not newer unmerged u2), leaves main untouched,
      //    and unblocks verifyUpdate.
      const published = runAccept();
      NodeAssert.strict.equal(published.status, 0, published.stderr);
      NodeAssert.match(
        published.stdout,
        new RegExp(`Accepted ${manualMergedMain} \\(upstream main ${u1}\\)`),
      );
      NodeAssert.strict.equal(git(origin, "rev-parse", "refs/heads/main"), manualMergedMain);
      gitFetch(repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      const recorded = readAcceptance(repo, sandbox);
      NodeAssert.deepStrictEqual(recorded.record, {
        commit: manualMergedMain,
        upstream: { main: u1 },
      });
      verifyUpdate(repo, manualMergedMain, { main: u2 }, recorded.record.upstream);

      // 4. If a newer manual upstream PR (u3) lands while accept is verifying a PR with u2,
      //    accept publishes u2 AND exits 1 telling the caller to run accept again.
      git(work, "reset", "--hard", manualMergedMain);
      git(work, "merge", "--no-ff", "--no-edit", u2);
      const mainWithU2 = git(work, "rev-parse", "HEAD");
      git(work, "push", origin, `${mainWithU2}:refs/heads/main`);

      git(work, "merge", "--no-ff", "--no-edit", u3);
      const mainWithU3 = git(work, "rev-parse", "HEAD");
      const hook = NodePath.join(sandbox, "land-u3.sh");
      NodeFS.writeFileSync(
        hook,
        `#!/bin/bash
set -euo pipefail
git -C "${work}" push "${upstream}" "${u3}:refs/heads/main" >/dev/null 2>&1
git -C "${work}" push "${origin}" "${mainWithU3}:refs/heads/main" >/dev/null 2>&1
`,
        { mode: 0o700 },
      );
      const raced = runAccept([], { ON_CHECK_CHANGED_HOOK: hook });
      NodeAssert.strict.equal(raced.status, 1);
      NodeAssert.ok(
        raced.stderr.includes(acceptCommand) && raced.stderr.includes(mainWithU3),
        raced.stderr,
      );
      gitFetch(repo, "--no-tags", "--prune", "origin", acceptanceRefspec);
      NodeAssert.deepStrictEqual(readAcceptance(repo, sandbox).record, {
        commit: mainWithU2,
        upstream: { main: u2 },
      });
    } finally {
      NodeFS.rmSync(sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "nightly publish keeps checkBase fixed when absorbing a manual upstream PR that landed after prepare",
  { skip: NodePath.sep === "\\" },
  () => {
    const ctx = verifiableCatchUpSandbox();
    const { sandbox, work, writeFile, commit, baseUpstream, binDir, vpLog } = ctx;
    try {
      writeFile("nuko-1.txt", "nuko 1\n");
      const preManualMain = commit("nuko 1");
      git(work, "reset", "--hard", baseUpstream);
      writeFile("up.txt", "u1\n");
      const u1 = commit("upstream 1");

      const origin = NodePath.join(sandbox, "origin.git");
      const upstream = NodePath.join(sandbox, "upstream.git");
      git(sandbox, "init", "--bare", "-b", "main", origin);
      git(sandbox, "init", "--bare", "-b", "main", upstream);
      git(work, "push", origin, `${preManualMain}:refs/heads/main`);
      git(work, "push", upstream, `${u1}:refs/heads/main`);

      const repo = NodePath.join(sandbox, "checkout");
      git(sandbox, "clone", origin, repo);
      git(repo, "config", "user.name", "Nuko Test");
      git(repo, "config", "user.email", "nuko@example.test");
      git(repo, "remote", "add", "upstream", upstream);
      NodeFS.mkdirSync(NodePath.join(sandbox, "catch-up"));
      NodeFS.writeFileSync(
        NodePath.join(sandbox, "catch-up", "accepted.json"),
        JSON.stringify({ commit: preManualMain, upstream: { main: baseUpstream } }),
      );

      const runPhase = (phaseName) => {
        const env = { ...process.env, VITE_PLUS_BIN_DIR: binDir, NUKO_NODE: process.execPath };
        delete env.T3CODE_THREAD_ID;
        return NodeChildProcess.spawnSync(
          process.execPath,
          [catchUpScript, phaseName, "--sandbox", sandbox, "--repo", repo],
          { encoding: "utf8", env },
        );
      };

      // Nightly prepares and verifies before the manual PR lands.
      NodeAssert.strict.equal(runPhase("prepare").status, 0);
      const prepared = json(NodePath.join(sandbox, "catch-up", "prepared.json"));
      NodeAssert.strict.equal(prepared.checkBase, preManualMain);
      NodeAssert.strict.equal(runPhase("verify").status, 0);

      // A manual upstream PR merges u1 onto origin/main before nightly publishes.
      git(work, "reset", "--hard", preManualMain);
      git(work, "merge", "--no-ff", "--no-edit", u1);
      const manualMergedMain = git(work, "rev-parse", "HEAD");
      git(work, "push", origin, `${manualMergedMain}:refs/heads/main`);

      // Publish absorbs manualMergedMain and re-verifies against the fixed preManualMain checkBase,
      // NOT manualMergedMain (which would have an empty diff!).
      NodeFS.rmSync(vpLog, { force: true });
      const published = runPhase("publish");
      NodeAssert.strict.equal(published.status, 0, published.stderr);
      const logged = NodeFS.readFileSync(vpLog, "utf8");
      NodeAssert.match(logged, new RegExp(`run check:changed ${preManualMain}`));
      NodeAssert.doesNotMatch(logged, new RegExp(`run check:changed ${manualMergedMain}`));
    } finally {
      NodeFS.rmSync(sandbox, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a comparison Vitest cannot use names its side and each failed file", () => {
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
        // A browser that cannot launch: the JSON report has the file with no message.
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
  NodeAssert.equal(
    error.message,
    "Vitest reported a suite or runner failure without comparable assertions on the upstream side: " +
      `${browser} (failed with no failing tests); ` +
      "packages/shared/src/shell.test.ts (failed with no failing tests: Cannot find module './quote'); " +
      "packages/shared/src/Net.test.ts (returned no results); " +
      "runner: error during close browserType.launch: Executable doesn't exist at <checkout>/chrome.",
  );
  const log = error.cause.commandLog;
  NodeAssert.match(log, /^Vitest comparison on the upstream side:/);
  NodeAssert.match(log, /Net\.test\.ts: returned no results/);
  NodeAssert.match(log, /browserType\.launch: Executable doesn't exist at <checkout>\/chrome\n/);
  NodeAssert.match(log, /https:\/\/\*\*\*@example\.com\/x$/);
  NodeAssert.doesNotMatch(log, /hunter2|\/scratch\/checkout-a|at launch/);
});
