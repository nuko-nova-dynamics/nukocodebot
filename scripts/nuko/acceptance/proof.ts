// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Proofs for standalone Nuko test tooling.
// Real processes and real time on purpose: run with `vp run nuko:test-acceptance` (node --test).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { minimalEnvironment, requireLocalRelay } from "../providerSettings.ts";
import {
  drainRuns,
  folderIdentity,
  outsideFixture,
  removeRunFolder,
  type Server,
  startSupervisor,
} from "./harness.ts";

const harness = NodePath.join(import.meta.dirname, "harness.ts");
const temps: Array<string> = [];
const tempDir = () => {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-sup-")));
  temps.push(dir);
  return dir;
};
NodeTest.afterEach(() => {
  for (const dir of temps.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (pids: Array<number>, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !alive(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
};
const readPid = async (file: string) => {
  for (let i = 0; i < 100; i++) {
    const text = NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").trim() : "";
    if (/^\d+$/.test(text)) return Number(text);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No pid in ${file}`);
};

/** A server stand-in: a leader that also starts a grandchild in its group, and records its pid. */
const sleeper = (pidFile: string) => ({
  command: process.execPath,
  args: [
    "-e",
    `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
     require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
     setInterval(() => {}, 1000);`,
  ],
});

/** A runner stand-in in its own process that starts the supervisor and one sleeper. */
const fakeRunner = (dir: string, deadlineMs: number) => {
  const script = NodePath.join(dir, "runner.ts");
  const leaderCode = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(NodePath.join(dir, "grandchild"))}, String(c.pid)); setInterval(() => {}, 1000);`;
  NodeFS.writeFileSync(
    script,
    [
      `import * as NodeFS from "node:fs";`,
      `import { startSupervisor } from ${JSON.stringify(harness)};`,
      `const supervisor = await startSupervisor({ deadlineMs: ${deadlineMs}, removeOnStop: [${JSON.stringify(NodePath.join(dir, "copy.json"))}] });`,
      `const { pid } = await supervisor.spawn({ command: process.execPath, args: ["-e", ${JSON.stringify(leaderCode)}], cwd: ${JSON.stringify(dir)}, env: { PATH: process.env.PATH ?? "" }, outputFile: ${JSON.stringify(NodePath.join(dir, "out.log"))} });`,
      `NodeFS.writeFileSync(${JSON.stringify(NodePath.join(dir, "leader"))}, String(pid));`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );
  NodeFS.writeFileSync(NodePath.join(dir, "copy.json"), "{}");
  return NodeChildProcess.spawn(process.execPath, [script], { stdio: "ignore", detached: true });
};

NodeTest.describe("supervisor", () => {
  NodeTest.it("stops every group it started, grandchildren included", async () => {
    const dir = tempDir();
    const supervisor = await startSupervisor({ deadlineMs: Date.now() + 60_000, removeOnStop: [] });
    const grandchildFile = NodePath.join(dir, "grandchild");
    const { pid } = await supervisor.spawn({
      ...sleeper(grandchildFile),
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      outputFile: NodePath.join(dir, "out.log"),
    });
    const grandchild = await readPid(grandchildFile);
    NodeAssert.ok(alive(pid) && alive(grandchild));
    const groups = await supervisor.stop();
    NodeAssert.ok(groups.includes(pid));
    NodeAssert.ok(await gone([pid, grandchild]));
  });

  NodeTest.it("ends a group's remaining members when its leader exits", async () => {
    const dir = tempDir();
    const supervisor = await startSupervisor({ deadlineMs: Date.now() + 60_000, removeOnStop: [] });
    const grandchildFile = NodePath.join(dir, "grandchild");
    const { pid, exit } = await supervisor.spawn({
      ...sleeper(grandchildFile),
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      outputFile: NodePath.join(dir, "out.log"),
    });
    const grandchild = await readPid(grandchildFile);
    process.kill(pid, "SIGKILL");
    await exit;
    NodeAssert.ok(await gone([grandchild]));
    await supervisor.stop();
  });

  NodeTest.it("ends everything and removes the copies when the runner is killed", async () => {
    const dir = tempDir();
    const runner = fakeRunner(dir, Date.now() + 60_000);
    const leader = await readPid(NodePath.join(dir, "leader"));
    const grandchild = await readPid(NodePath.join(dir, "grandchild"));
    process.kill(runner.pid!, "SIGKILL");
    NodeAssert.ok(await gone([leader, grandchild]));
    const copy = NodePath.join(dir, "copy.json");
    for (let i = 0; i < 50 && NodeFS.existsSync(copy); i++)
      await new Promise((resolve) => setTimeout(resolve, 200));
    NodeAssert.ok(!NodeFS.existsSync(copy));
  });

  NodeTest.it("ends everything at its deadline while the runner is suspended", async () => {
    const dir = tempDir();
    const runner = fakeRunner(dir, Date.now() + 6_000);
    const leader = await readPid(NodePath.join(dir, "leader"));
    const grandchild = await readPid(NodePath.join(dir, "grandchild"));
    process.kill(runner.pid!, "SIGSTOP");
    try {
      NodeAssert.ok(await gone([leader, grandchild], 20_000));
    } finally {
      process.kill(runner.pid!, "SIGKILL");
      process.kill(runner.pid!, "SIGCONT");
    }
  });
});

NodeTest.describe("supervisor spawn failures", () => {
  NodeTest.it(
    "reports a missing command as failed, stays up, and still stops what it started",
    async () => {
      const dir = tempDir();
      const supervisor = await startSupervisor({
        deadlineMs: Date.now() + 60_000,
        removeOnStop: [],
      });
      const grandchildFile = NodePath.join(dir, "grandchild");
      const { pid } = await supervisor.spawn({
        ...sleeper(grandchildFile),
        cwd: dir,
        env: { PATH: process.env.PATH ?? "" },
        outputFile: NodePath.join(dir, "out.log"),
      });
      const grandchild = await readPid(grandchildFile);
      await NodeAssert.rejects(
        supervisor.spawn({
          command: NodePath.join(dir, "no-such-command"),
          args: [],
          cwd: dir,
          env: { PATH: process.env.PATH ?? "" },
          outputFile: NodePath.join(dir, "missing.log"),
        }),
        /ENOENT/,
      );
      NodeAssert.ok(supervisor.pid !== undefined && alive(supervisor.pid));
      NodeAssert.ok(alive(pid) && alive(grandchild));
      await supervisor.stop();
      NodeAssert.ok(await gone([pid, grandchild]));
    },
  );
});

NodeTest.describe("removeRunFolder", () => {
  NodeTest.it("removes the folder it created", () => {
    const run = NodePath.join(tempDir(), "run");
    NodeFS.mkdirSync(run);
    const identity = folderIdentity(run);
    removeRunFolder(run, identity);
    NodeAssert.ok(!NodeFS.existsSync(run));
  });

  NodeTest.it("refuses a folder replaced by a symlink to another run", () => {
    const parent = tempDir();
    const run = NodePath.join(parent, "run");
    const other = NodePath.join(parent, "other");
    NodeFS.mkdirSync(run);
    NodeFS.mkdirSync(other);
    const identity = folderIdentity(run);
    NodeFS.rmSync(run, { recursive: true });
    NodeFS.symlinkSync(other, run);
    NodeAssert.throws(() => removeRunFolder(run, identity), /symlink/);
    NodeAssert.ok(NodeFS.existsSync(other));
  });

  NodeTest.it("refuses a folder replaced by another folder", () => {
    const run = NodePath.join(tempDir(), "run");
    NodeFS.mkdirSync(run);
    const identity = folderIdentity(run);
    NodeFS.rmSync(run, { recursive: true });
    NodeFS.mkdirSync(run);
    NodeAssert.throws(() => removeRunFolder(run, identity), /not the folder/);
  });
});

/** A server stand-in that answers the guard's two queries from fixed rows. */
const fakeServer = (workspace: string, items: Array<{ type: string; payload: object }>) =>
  ({
    name: "fake",
    query: (sql: string) =>
      sql.includes("projection_threads")
        ? [{ thread: "t1", dir: workspace }]
        : items.map((item) => ({ thread: "t1", type: item.type, p: JSON.stringify(item.payload) })),
  }) as unknown as Server;

NodeTest.describe("outsideFixture", () => {
  NodeTest.it("resolves relative paths, .. and symlinks against the thread's folder", () => {
    const root = tempDir();
    const work = NodePath.join(root, "projects", "garden");
    NodeFS.mkdirSync(work, { recursive: true });
    const outside = tempDir();
    NodeFS.symlinkSync(outside, NodePath.join(work, "link"));
    const found = outsideFixture(
      [
        fakeServer(work, [
          { type: "command_execution", payload: { input: "cat notes.txt && wc -l ./notes.txt" } },
          { type: "command_execution", payload: { input: "cat ../../../etc-copy/secret" } },
          { type: "command_execution", payload: { input: "ls link/" } },
          { type: "command_execution", payload: { input: "head /usr/share/dict/words" } },
          { type: "file_change", payload: { changes: [{ path: "changes.txt" }] } },
          { type: "file_change", payload: { changes: [{ path: "/etc/hosts" }] } },
        ]),
      ],
      "",
      root,
    );
    NodeAssert.deepEqual(
      found.map((item) => item.path),
      ["../../../etc-copy/secret", "link/", "/etc/hosts"],
    );
  });
});

NodeTest.describe("relay and environment", () => {
  NodeTest.it("accepts only a literal loopback relay without credentials", () => {
    NodeAssert.doesNotThrow(() => requireLocalRelay("http://127.0.0.1:8319"));
    NodeAssert.doesNotThrow(() => requireLocalRelay("http://[::1]:8319"));
    for (const url of [
      "http://localhost:8319",
      "http://user:pass@127.0.0.1:8319",
      "https://api.anthropic.com",
      "http://127.0.0.2:8319",
    ])
      NodeAssert.throws(() => requireLocalRelay(url));
  });

  NodeTest.it("passes only the allowlist to the test servers", () => {
    NodeAssert.deepEqual(
      minimalEnvironment({
        PATH: "/bin",
        HOME: "/home/a",
        LC_ALL: "C",
        GITHUB_TOKEN: "x",
        AWS_SECRET_ACCESS_KEY: "y",
        ANTHROPIC_API_KEY: "z",
      }),
      { PATH: "/bin", HOME: "/home/a", LC_ALL: "C" },
    );
  });
});

NodeTest.describe("drainRuns", () => {
  NodeTest.it(
    "keeps stopping until two checks in a row find nothing, catching a late dispatch",
    async () => {
      // Active runs per check: one, none, then a late one, then none twice.
      const checks = [["a"], [], ["late"], [], []];
      const stopped: Array<string> = [];
      let index = 0;
      const server = {
        name: "fake",
        query: () =>
          (checks[Math.min(index++, checks.length - 1)] ?? []).map((thread) => ({
            thread,
            run: thread,
          })),
        rpc: async (_tag: string, payload: { threadId: string }) => {
          stopped.push(payload.threadId);
          return {};
        },
      } as unknown as Server;
      NodeAssert.ok(await drainRuns([server], 60_000));
      NodeAssert.deepEqual(stopped, ["a", "late"]);
    },
  );
});
