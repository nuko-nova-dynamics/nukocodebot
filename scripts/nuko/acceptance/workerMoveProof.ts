// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console -- Wall-clock proof against two isolated Nuko servers.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { workerMoveAgentPath } from "./workerMoveAgent.ts";
import { minimalEnvironment } from "../providerSettings.ts";
import {
  folderIdentity,
  makeProject,
  removeRunFolder,
  startServer,
  startSupervisor,
  waitFor,
  type Server,
} from "./harness.ts";

interface WorkerAnswer {
  threadId: string;
  environmentId?: string;
  runId: string;
}
interface Answer {
  fixtureError?: string;
  isError?: boolean;
  error?: { message: string };
  value?: unknown;
}
interface AgentReady {
  id: string;
  cwd: string;
  text?: string;
}

export async function proveWorkerMove() {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-p40-")));
  const identity = folderIdentity(root);
  const control = NodePath.join(root, "control");
  const home = NodePath.join(root, "fixture-home");
  NodeFS.mkdirSync(control);
  NodeFS.mkdirSync(home);
  const env = {
    ...minimalEnvironment(process.env),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    DO_NOT_TRACK: "1",
  };
  const modelSelection = { instanceId: "p40Fixture", model: "p40-fixture" };
  const settings = {
    linkedEnvironmentsEnabled: true,
    providerInstances: {
      p40Fixture: {
        driver: "acpRegistry",
        displayName: "P40 fixture",
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [workerMoveAgentPath, control],
        },
      },
      devReplay: { driver: "acpRegistry", enabled: false },
      codex: { driver: "codex", enabled: false },
      claudeAgent: { driver: "claudeAgent", enabled: false },
    },
    defaultModelSelection: modelSelection,
    textGenerationModelSelection: modelSelection,
  };
  const supervisor = await startSupervisor({ deadlineMs: Date.now() + 240_000, removeOnStop: [] });
  const servers: Server[] = [];
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, env, encoding: "utf8" }).trimEnd();
  const file = (name: string) => NodePath.join(control, name);
  const read = <T>(name: string) =>
    waitFor(name, () => JSON.parse(NodeFS.readFileSync(file(name), "utf8")) as T, 100_000, 80);
  const call = (tool: string, args: object) => {
    const id = NodeCrypto.randomUUID();
    NodeFS.writeFileSync(file("bot.command.tmp"), JSON.stringify({ id, tool, args }));
    NodeFS.renameSync(file("bot.command.tmp"), file("bot.command"));
    return read<Answer>(id);
  };
  const yes = <T>(answer: Answer) => {
    NodeAssert.ok(!answer.isError && !answer.error && !answer.fixtureError, JSON.stringify(answer));
    return answer.value as T;
  };
  const no = (answer: Answer, match: RegExp) => {
    NodeAssert.ok(answer.isError || answer.error, JSON.stringify(answer));
    NodeAssert.match(JSON.stringify(answer.value ?? answer.error), match);
  };
  const runs = (server: Server, id: string) =>
    server.query<{ status: string; run_id: string }>(
      "SELECT status, run_id FROM orchestration_v2_projection_runs WHERE thread_id = ?",
      id,
    );
  const waitRun = (server: Server, id: string, run: string, status: string) =>
    waitFor(
      `thread run to be ${status}`,
      () => runs(server, id).find((row) => row.run_id === run && row.status === status),
      25_000,
      100,
    );
  const add = async (server: Server, project: string) => {
    const result = await server.run(["project", "add", project, "--title", "P40 fixture"]);
    NodeAssert.equal(result.status, 0, result.output);
    return server.query<{ project_id: string }>("SELECT project_id FROM projection_projects")[0]!
      .project_id;
  };

  try {
    for (const name of ["source", "destination"]) {
      servers.push(
        await startServer({
          name,
          label: `p40-${name}`,
          base: NodePath.join(root, name),
          env,
          settings,
          supervisor,
        }),
      );
    }
    const [source, destination] = servers as [Server, Server];
    for (const [from, to] of [
      [destination, source],
      [source, destination],
    ] as const) {
      const { credential } = await to.post("/api/auth/pairing-token", {
        purpose: "peer-link",
        access: "full-access",
      });
      await from.rpc("peerLinks.link", {
        url: to.origin,
        access: "full-access",
        pairingCode: credential,
      });
    }
    const a = NodePath.join(root, "project-a");
    const b = NodePath.join(root, "project-b");
    makeProject(a, {
      ".gitignore": ".env\n",
      "staged.txt": "base staged\n",
      "unstaged.txt": "base unstaged\n",
    });
    git(root, "clone", "-q", a, b);
    // Both independent clones have the same explicit upstream identity; the base is already present.
    git(a, "remote", "add", "origin", "ssh://git@p40.invalid/acme/fixture.git");
    git(b, "remote", "set-url", "origin", "ssh://git@p40.invalid/acme/fixture.git");
    const projectId = await add(source, a);
    const { threadId: bot } = await destination.rpc("bot.create", {
      title: "P40 fixture Bot",
      instructions: "Run only the scripted worker move proof.",
      modelSelection,
    });
    await destination.rpc("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId: NodeCrypto.randomUUID(),
      threadId: bot,
      runtimeMode: "full-access",
    });
    await destination.rpc("orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId: NodeCrypto.randomUUID(),
      threadId: bot,
      messageId: NodeCrypto.randomUUID(),
      text: "P40_CHIEF_CONTROL",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    await read("bot.ready");
    const worker = yes<WorkerAnswer>(
      await call("t3_thread_launch", {
        title: "Edit the fixture",
        environmentId: source.environmentId,
        projectId,
        modelSelection,
        generateTitle: false,
        workspaceStrategy: {
          type: "worktree",
          baseRef: "main",
          branch: "p40-source",
          startFromOrigin: false,
        },
        message: "P40 worker original request.",
      }),
    );
    const first = await read<AgentReady>("worker.ready");
    await waitRun(source, worker.threadId, worker.runId, "completed");
    NodeFS.writeFileSync(NodePath.join(first.cwd, "staged.txt"), "staged copy\n");
    git(first.cwd, "add", "staged.txt");
    NodeFS.writeFileSync(NodePath.join(first.cwd, "unstaged.txt"), "unstaged copy\n");
    NodeFS.writeFileSync(NodePath.join(first.cwd, "untracked.txt"), "untracked copy\n");
    NodeFS.chmodSync(NodePath.join(first.cwd, "untracked.txt"), 0o754);
    const largeFile = Buffer.alloc(2 * 1024 * 1024 - 8 * 1024, 0x61);
    const checksum = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    const largeDigest = checksum(largeFile);
    NodeFS.writeFileSync(NodePath.join(first.cwd, "near-limit.bin"), largeFile);
    NodeFS.writeFileSync(NodePath.join(first.cwd, ".env"), "P40_DUMMY=ignored\n");
    const address = { threadId: worker.threadId, environmentId: source.environmentId };
    const move = { ...address, destinationEnvironmentId: destination.environmentId };
    const open = () =>
      destination.query<{
        id: string;
        thread_id: string;
        state: string;
        outcome: string | null;
        by_owner: number;
        environment_id: string;
      }>(
        "SELECT id, thread_id, state, outcome, by_owner, environment_id FROM nuko_open_work WHERE bot_thread_id = ?",
        bot,
      );
    const previous = open()[0]!;
    NodeAssert.equal(previous.thread_id, worker.threadId);
    no(await call("t3_bot_worker_move", move), /no registered project/u);
    NodeAssert.equal(open()[0]?.thread_id, worker.threadId);

    await add(destination, b);
    const exclude = NodePath.join(b, ".git/info/exclude");
    const excludes = NodeFS.readFileSync(exclude);
    NodeFS.appendFileSync(exclude, "\nuntracked.txt\n");
    no(await call("t3_bot_worker_move", move), /destination ignores an untracked file/u);
    NodeAssert.equal(open()[0]?.thread_id, worker.threadId);
    await waitFor(
      "the sweep to remove the failed worktree",
      () => git(b, "worktree", "list", "--porcelain").match(/^worktree /gmu)?.length === 1,
      25_000,
      250,
    );
    NodeFS.writeFileSync(exclude, excludes);

    const busy = yes<WorkerAnswer>(
      await call("t3_thread_send", { ...address, message: "P40_HOLD_WORKER" }),
    );
    await read<AgentReady>("active.ready");
    await waitRun(source, worker.threadId, busy.runId, "running");
    const requesterBeforeMove = open()[0]?.by_owner;
    const moving = call("t3_bot_worker_move", move);
    await waitFor(
      "move request being served",
      () => !NodeFS.existsSync(file("bot.command")),
      10_000,
      50,
    );
    await NodeTimersPromises.setTimeout(1_250);
    NodeAssert.equal(open()[0]?.thread_id, worker.threadId);
    NodeFS.writeFileSync(file("active.release"), "");
    const moved = yes<WorkerAnswer>(await moving);
    const continuation = await read<AgentReady>("destination.ready");
    NodeAssert.equal(moved.environmentId, destination.environmentId);
    NodeAssert.notEqual(moved.threadId, worker.threadId);
    NodeAssert.notEqual(continuation.id, first.id);
    NodeAssert.match(continuation.text ?? "", /Continues thread /u);
    NodeAssert.match(continuation.text ?? "", /P40 worker original request\./u);
    NodeAssert.match(continuation.text ?? "", /P40 fixture saved the work\./u);
    NodeAssert.equal(git(continuation.cwd, "show", ":staged.txt"), "staged copy");
    NodeAssert.equal(git(continuation.cwd, "show", ":unstaged.txt"), "base unstaged");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(continuation.cwd, "unstaged.txt"), "utf8"),
      "unstaged copy\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(continuation.cwd, "untracked.txt"), "utf8"),
      "untracked copy\n",
    );
    NodeAssert.equal(git(continuation.cwd, "branch", "--show-current"), "p40-source");
    NodeAssert.equal(
      NodeFS.statSync(NodePath.join(continuation.cwd, "untracked.txt")).mode & 0o777,
      0o754,
    );
    NodeAssert.equal(
      checksum(NodeFS.readFileSync(NodePath.join(continuation.cwd, "near-limit.bin"))),
      largeDigest,
    );
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(continuation.cwd, ".env")));
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(first.cwd, ".env")));
    const [rebound] = open();
    NodeAssert.equal(open().length, 1);
    NodeAssert.equal(rebound?.id, previous.id);
    NodeAssert.equal(rebound?.by_owner, requesterBeforeMove);
    NodeAssert.equal(rebound?.environment_id, "");
    NodeAssert.equal(rebound?.thread_id, moved.threadId);
    NodeAssert.equal(rebound?.state, "running");
    NodeAssert.equal(rebound?.outcome, null);
    const watches: Array<{ threadId?: string }> = JSON.parse(
      NodeFS.readFileSync(NodePath.join(destination.base, "bots/watches.json"), "utf8"),
    )[bot];
    NodeAssert.deepEqual(
      watches.map((watch) => watch.threadId),
      [moved.threadId],
    );
    const old = yes<{ thread: { title: string } }>(await call("t3_thread_read", address));
    NodeAssert.ok(old.thread.title.includes(moved.threadId));
    no(
      await call("t3_thread_send", { ...address, message: "this must not start in the source" }),
      /This worker moved/u,
    );
    NodeAssert.deepEqual(yes(await call("t3_bot_worker_move", move)), moved);
    NodeAssert.equal(runs(destination, moved.threadId).length, 1);
    NodeAssert.equal(runs(source, worker.threadId).length, 2);
    NodeFS.writeFileSync(file("destination.release"), "");
    await waitRun(destination, moved.threadId, moved.runId, "completed");
    await waitFor(
      "the completed worker's open work to end",
      () => open()[0]?.state === "ended",
      10_000,
      100,
    );
    NodeFS.unlinkSync(file("destination.ready"));
    const moveBack = {
      threadId: moved.threadId,
      environmentId: destination.environmentId,
      destinationEnvironmentId: source.environmentId,
    };
    const excludeAtSource = NodePath.join(a, ".git/info/exclude");
    const oldSourceExcludes = NodeFS.readFileSync(excludeAtSource);
    NodeFS.appendFileSync(excludeAtSource, "\nuntracked.txt\n");
    const existingSourceWorktrees = git(a, "worktree", "list", "--porcelain");
    no(await call("t3_bot_worker_move", moveBack), /destination ignores an untracked file/u);
    NodeAssert.equal(open()[0]?.thread_id, moved.threadId);
    await waitFor(
      "the cleanup sweep to remove the failed remote worktree through the link",
      () => git(a, "worktree", "list", "--porcelain") === existingSourceWorktrees,
      25_000,
      250,
    );
    NodeFS.writeFileSync(excludeAtSource, oldSourceExcludes);
    const returned = yes<WorkerAnswer>(await call("t3_bot_worker_move", moveBack));
    NodeAssert.equal(returned.runId, undefined);
    NodeAssert.deepEqual(runs(source, returned.threadId), []);
    NodeAssert.equal(open()[0]?.state, "ended");
    const resumed = yes<WorkerAnswer>(
      await call("t3_thread_send", {
        threadId: returned.threadId,
        environmentId: source.environmentId,
        message: "Check the moved work.",
      }),
    );
    const returnAgent = await read<AgentReady>("destination.ready");
    await waitRun(source, returned.threadId, resumed.runId, "completed");
    NodeAssert.match(returnAgent.text ?? "", /The last turn completed/u);
    NodeAssert.match(returnAgent.text ?? "", /New request:\nCheck the moved work\./u);
    NodeAssert.match(git(returnAgent.cwd, "branch", "--show-current"), /^p40-source-move-/u);
    NodeAssert.equal(
      checksum(NodeFS.readFileSync(NodePath.join(returnAgent.cwd, "near-limit.bin"))),
      largeDigest,
    );
    console.log(
      `Worker move relayed ${largeFile.length} file bytes and verified the digest on each machine.`,
    );
    NodeAssert.equal(returned.environmentId, source.environmentId);
    NodeAssert.notEqual(returned.threadId, worker.threadId);
    NodeAssert.notEqual(returnAgent.id, continuation.id);
    NodeAssert.equal(git(returnAgent.cwd, "show", ":staged.txt"), "staged copy");
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(returnAgent.cwd, ".env")));
    NodeAssert.equal(open().length, 1);
    NodeAssert.equal(open()[0]?.id, previous.id);
    NodeAssert.equal(open()[0]?.thread_id, returned.threadId);
    NodeAssert.equal(open()[0]?.environment_id, source.environmentId);
    NodeFS.writeFileSync(file("bot.release"), "");
  } catch (error) {
    for (const label of ["source", "destination"]) {
      const log = NodePath.join(root, label, "server.log");
      if (NodeFS.existsSync(log))
        console.error(
          label,
          NodeFS.readFileSync(log, "utf8")
            .split("\n")
            .slice(-36)
            .map((line) => line.slice(0, 400))
            .join("\n"),
        );
    }
    throw error;
  } finally {
    for (const server of servers) server.close();
    await supervisor.stop();
    for (const server of servers)
      NodeAssert.throws(() => process.kill(server.pid, 0), { code: "ESRCH" });
    removeRunFolder(root, identity);
  }
}
