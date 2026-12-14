// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Proofs for standalone Nuko test tooling.
// Real processes and real time on purpose: run with `vp run nuko:test-acceptance` (node --test).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import * as NodeFSP from "node:fs/promises";
import {
  maskCommandText,
  runLinkedCommand,
} from "../../../apps/server/src/nuko/linkedCommandProcess.ts";
import { readOnePasswordField } from "../../../apps/server/src/nuko/linkedCommandOp.ts";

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
    const replacement = NodeFS.lstatSync(run);
    // Exercise the guard even on a filesystem that did not reuse the inode this time.
    NodeAssert.throws(
      () => removeRunFolder(run, { ...identity, dev: replacement.dev, ino: replacement.ino }),
      /not the folder/,
    );
    NodeAssert.ok(NodeFS.existsSync(run));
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

const runCommand = (
  command: string,
  cwd = NodeOS.tmpdir(),
  timeout = 4_000,
  signal = new AbortController().signal,
  environment = process.env,
) => runLinkedCommand(command, cwd, timeout, environment, signal);

NodeTest.test("returns exit code and separate output with closed stdin", async () => {
  const result = await runCommand("read ignored || echo out; echo err >&2");
  NodeAssert.equal(result.exitCode, 0);
  NodeAssert.equal(result.stdout, "out\n");
  NodeAssert.equal(result.stderr, "err\n");
  NodeAssert.equal(result.timedOut, false);
});

NodeTest.test("returns nonzero exit codes", async () => {
  NodeAssert.equal((await runCommand("exit 7")).exitCode, 7);
});

NodeTest.test("keeps the end of large output", async () => {
  const result = await runCommand("printf '%025000dEND' 0");
  NodeAssert.equal(result.outputCharacters, 25003);
  NodeAssert.equal(result.stdout.length, 20000);
  NodeAssert.match(result.stdout, /END$/u);
  NodeAssert.match(result.note ?? "", /cut/u);
});

NodeTest.test("keeps stdout when stderr is noisy", async () => {
  const result = await runCommand("echo answer; printf '%025000dEND' 0 >&2");
  NodeAssert.equal(result.stdout, "answer\n");
  NodeAssert.equal(result.stderr.length, 20000 - result.stdout.length);
  NodeAssert.match(result.stderr, /END$/u);
  NodeAssert.match(result.note ?? "", /cut/u);
});

NodeTest.test("preserves PATH and drops service and provider credentials", async () => {
  const result = await runCommand("env", undefined, undefined, undefined, {
    PATH: "/usr/bin:/bin",
    NUKO_MEMORY_KEY: "example",
    T3CODE_FIXTURE: "example",
    OPENAI_API_KEY: "example",
    CLAUDE_CODE_OAUTH_TOKEN: "example",
  });
  NodeAssert.match(result.stdout, /^PATH=\/usr\/bin:\/bin$/mu);
  NodeAssert.doesNotMatch(
    result.stdout,
    /^(?:NUKO_|T3CODE_|OPENAI_API_KEY=|CLAUDE_CODE_OAUTH_TOKEN=)/mu,
  );
});

NodeTest.test(
  "masks a secret value in the command and its output, and keeps the rest",
  async () => {
    const command = "printf 'before api_key=abcdef123456 after'";
    NodeAssert.equal(maskCommandText(command), "printf 'before [secret withheld] after'");
    NodeAssert.equal((await runCommand(command)).stdout, "before [secret withheld] after");
  },
);

NodeTest.test("returns output that only names credential files and commands", async () => {
  const command = "printf '.ssh\\n.env\\n.npmrc\\ncat ~/.aws/credentials\\n'";
  NodeAssert.equal(maskCommandText(command), command);
  NodeAssert.equal(
    (await runCommand(command)).stdout,
    ".ssh\n.env\n.npmrc\ncat ~/.aws/credentials\n",
  );
});

NodeTest.test("withholds a stream that prints a private key", async () => {
  const command = "printf -- '-----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaA\\n'";
  NodeAssert.equal((await runCommand(command)).stdout, "[Credential text withheld]");
});

for (const stop of ["timeout", "cancel", "exit"]) {
  NodeTest.test(`ends the grandchild on ${stop}`, async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-command-proof-"));
    const abort = new AbortController();
    try {
      const delayed = "(sh -c 'sleep 2; touch survived' & echo ready > ready; wait) &";
      const command = `${delayed} ${stop === "exit" ? "while [ ! -f ready ]; do sleep 0.01; done" : "wait"}`;
      const execution = runCommand(command, dir, 1_000, abort.signal);
      if (stop === "cancel") {
        for (;;) {
          try {
            if ((await NodeFSP.readFile(NodePath.join(dir, "ready"), "utf8")).trim() === "ready")
              break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          if (
            await Promise.race([
              execution.then(() => true),
              new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10)),
            ])
          ) {
            NodeAssert.fail("Command exited before signalling readiness.");
          }
        }
        abort.abort();
      }
      NodeAssert.equal((await execution).timedOut, stop === "timeout");
      NodeAssert.equal(
        (await NodeFSP.readFile(NodePath.join(dir, "ready"), "utf8")).trim(),
        "ready",
      );
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      await NodeAssert.rejects(NodeFSP.stat(NodePath.join(dir, "survived")), { code: "ENOENT" });
    } finally {
      abort.abort();
      await NodeFSP.rm(dir, { force: true, recursive: true });
    }
  });
}

NodeTest.it(
  "moves a linked Bot worker through stable handoff and rolls back a failed file copy",
  async () => {
    const { proveWorkerMove } = await import("./workerMoveProof.ts");
    await proveWorkerMove();
  },
);
const fixtureSecret = "sample + / é field";
const fixtureReference = "op://Test Vault/Test Login/password";

const withFakeOp = (dir: string) => {
  NodeFS.writeFileSync(
    NodePath.join(dir, "op"),
    `#!/bin/sh
if [ "$1" = read ] && [ "$2" = "op://Vault/Item/field" ]; then
  printf '%s' '${fixtureSecret}'
  exit 0
fi
[ "$1" = --cache=false ] && [ "$2" = read ] && [ "$3" = --no-newline ] || exit 2
[ "$OP_SERVICE_ACCOUNT_TOKEN" = fixture-account ] && [ -z "$OP_CONNECT_TOKEN" ] || exit 3
case "$4" in
  "op://Test Vault/Test Login/password") printf '%s' '${fixtureSecret}' ;;
  "op://Test Vault/Test Login/short") printf 'short' ;;
  "op://Test Vault/Test Login/slow") exec sleep 30 ;;
  *) printf '%s' 'CLI debug: ${fixtureSecret}' >&2; exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  return {
    PATH: `${dir}:/usr/bin:/bin`,
    OP_SERVICE_ACCOUNT_TOKEN: "fixture-account",
    OP_CONNECT_TOKEN: "fixture-connect",
  };
};

const readFixture = (reference: string, environment: NodeJS.ProcessEnv) =>
  readOnePasswordField("DEMO_LOGIN", reference, environment, new AbortController().signal);

NodeTest.test(
  "reads an op reference, passes only the field to the child, and masks each output form",
  async () => {
    const dir = tempDir();
    const environment = withFakeOp(dir);
    const values = { DEMO_LOGIN: await readFixture(fixtureReference, environment) };
    const result = await runLinkedCommand(
      `"${process.execPath}" -e 'const v = process.env.DEMO_LOGIN; if (!v || process.env.OP_SERVICE_ACCOUNT_TOKEN || process.env.OP_CONNECT_TOKEN) process.exit(2); const forms = [v, encodeURIComponent(v), Buffer.from(v).toString("base64")]; console.log(forms.join("\\n")); console.error(forms.join("\\n"));'`,
      dir,
      4_000,
      environment,
      new AbortController().signal,
      values,
    );
    NodeAssert.equal(result.exitCode, 0);
    NodeAssert.equal(result.stdout, "[OP DEMO_LOGIN]\n".repeat(3));
    NodeAssert.equal(result.stderr, result.stdout);
  },
);

NodeTest.test(
  "refuses short, unreadable, and unconfigured op references without echoing CLI output",
  async () => {
    const environment = withFakeOp(tempDir());
    for (const [field, message] of [
      ["short", /too short to protect/u],
      ["missing", /could not read the reference/u],
    ] as const) {
      await NodeAssert.rejects(
        readFixture(`op://Test Vault/Test Login/${field}`, environment),
        (error: Error) => message.test(error.message) && !error.message.includes(fixtureSecret),
      );
    }
    await NodeAssert.rejects(readFixture(fixtureReference, { PATH: environment.PATH }), {
      message: "This Bot has no 1Password access.",
    });
  },
);

NodeTest.test("masks a value that crosses the output cutoff", async () => {
  const result = await runLinkedCommand(
    "printf '%s%019990d' \"$LOGIN\" 0",
    tempDir(),
    4_000,
    { PATH: "/usr/bin:/bin" },
    new AbortController().signal,
    { LOGIN: "cutoff-example:!" },
  );
  NodeAssert.ok(result.stdout.startsWith("[OP LOGIN]"));
  NodeAssert.equal(result.stdout.length, 20_000);
});

NodeTest.test("withholds output when a linked command directly reads an op value", async () => {
  const dir = tempDir();
  const environment = withFakeOp(dir);
  // The status proves the stand-in ran even though neither stream is returned.
  const result = await runCommand(
    "op read 'op://Vault/Item/field'",
    dir,
    undefined,
    undefined,
    environment,
  );
  NodeAssert.equal(result.exitCode, 0);
  NodeAssert.equal(result.stdout, "[Credential text withheld]");
  NodeAssert.equal(result.stderr, "[Credential text withheld]");
});

NodeTest.test("times out a stalled op invocation", async () => {
  await NodeAssert.rejects(readFixture("op://Test Vault/Test Login/slow", withFakeOp(tempDir())), {
    message: "1Password timed out reading DEMO_LOGIN.",
  });
});
