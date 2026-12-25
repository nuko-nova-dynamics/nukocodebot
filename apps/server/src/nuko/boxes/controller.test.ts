import * as SlowClock from "../../../testkit/slowClock.ts";
// oxlint-disable effecttsgo/node-builtin-import -- Exercises the pairing shell against fake Node installs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { ServerSettings } from "@t3tools/contracts/settings";
import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { transportFailure } from "../../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  boxSnapshot,
  type BoxControllerDeps,
  cloneFolder,
  makeBoxController,
} from "./controller.ts";
import { loginShell } from "./boxShell.ts";
import { boxThreadsCommand, closeBoxCommand, openBoxCommand } from "./boxThreads.ts";
import { ensureLifetimeTables, updateLifetime } from "./lifetimeStore.ts";
import { type InstaboxBox, type InstaboxClientShape, InstaboxError, redact } from "./instabox.ts";
import {
  type BoxLimits,
  boxLimits,
  dailySpendStopUsd,
  daySpendUsd,
  hourlyCostUsd,
  limitRefusal,
  MAX_LIVE_BOXES,
  maxLiveBoxes,
} from "./limits.ts";
import { ensureOpenWorkTable, workerLaunchClaims } from "../openWork/openWorkStore.ts";
import { isManagedBox, managedBoxes } from "./registry.ts";
import { boxFollowEnd } from "./service.ts";
import { boxStore, insertBox, readBox, updateBox } from "./store.ts";

const decodeServerSettings = Schema.decodeSync(ServerSettings);

const caller = ThreadId.make("caller-thread");
const owner = EnvironmentId.make("owner-env");
const boxEnv = "box-env-1";
const scope = {
  environmentId: owner,
  thread: { threadId: caller },
} as unknown as McpInvocationScope;

/**
 * The script inside `bash -lc '<script>'`. Fails unless the command is exactly that one quoted
 * word: a non-login `instabox ssh` shell has none of the box's Secrets, so a private clone fails.
 */
const loginScript = (command: unknown) => {
  const text = String(command);
  assert.isTrue(text.startsWith("bash -lc '") && text.endsWith("'"), text);
  const parts = text.slice("bash -lc '".length, -1).split(`'\\''`);
  for (const part of parts) assert.notInclude(part, "'");
  return parts.join("'");
};

/** A fake `ssh` that sees the script inside the login shell, as `runOnBox` sends it. */
const fakeSsh =
  (
    handler: (
      id: string,
      script: string,
      timeoutMs?: number,
    ) => Effect.Effect<
      { readonly exitCode: number; readonly stdout: string; readonly stderr?: string },
      InstaboxError
    >,
  ): InstaboxClientShape["ssh"] =>
  (id, command, timeoutMs) =>
    handler(id, loginScript(command), timeoutMs).pipe(
      Effect.map((result) => ({ stderr: "", ...result })),
    );

const box = (overrides: Partial<InstaboxBox> = {}): InstaboxBox => ({
  id: "m_box1",
  name: "nuko-box",
  state: "running",
  vcpus: 4,
  metadata: {},
  createdAt: null,
  ...overrides,
});

/** An instabox that makes one box and records every call. */
const fakeInstabox = (
  options: {
    readonly workers?: number | ReadonlyArray<InstaboxBox>;
    readonly createFails?: boolean;
    readonly createFailure?: InstaboxError;
    readonly lookupFails?: boolean;
  } = {},
) => {
  const calls: Array<{ readonly op: string; readonly args: unknown }> = [];
  const listed: Array<InstaboxBox> = [];
  const client: InstaboxClientShape = {
    create: (input) =>
      Effect.suspend(() => {
        calls.push({ op: "create", args: input });
        if (options.createFailure !== undefined) return Effect.fail(options.createFailure);
        if (options.createFails === true)
          return Effect.fail(new InstaboxError({ op: "create", message: "quota exceeded" }));
        listed.push(box({ name: input.name, metadata: { ...input.metadata } }));
        return Effect.succeed(box({ name: input.name, metadata: { ...input.metadata } }));
      }),
    get: (idOrName) =>
      Effect.succeed(
        listed.find((entry) => entry.id === idOrName || entry.name === idOrName) ?? null,
      ),
    list: (meta) =>
      Effect.suspend(() => {
        calls.push({ op: "list", args: meta });
        if (options.lookupFails === true && meta["nuko-request"] !== undefined)
          return Effect.fail(new InstaboxError({ op: "ls", message: "instabox ls failed" }));
        if (meta.role === "nuko-worker")
          return Effect.succeed([
            ...(typeof options.workers === "number"
              ? Array.from({ length: options.workers }, (_, i) => box({ id: `m_${i}` }))
              : (options.workers ?? [])),
            ...listed.filter((entry) => entry.metadata.role === "nuko-worker"),
          ]);
        return Effect.succeed(
          listed.filter((entry) =>
            Object.entries(meta).every(([key, value]) => entry.metadata[key] === value),
          ),
        );
      }),
    resize: (id, size) => Effect.sync(() => void calls.push({ op: "resize", args: { id, size } })),
    publishPort: (id, port) =>
      Effect.sync(() => {
        calls.push({ op: "publish", args: { id, port } });
        return "https://box.example";
      }),
    ssh: (id, command) =>
      Effect.sync(() => {
        // Every command reaches the box in a login shell, where its Secrets are set.
        const script = loginScript(command);
        if (script.includes("git ls-remote")) {
          calls.push({ op: "probe", args: command });
          return { exitCode: 0, stdout: "NUKO_REPOSITORY_READABLE\n", stderr: "" };
        }
        if (script.includes("git clone")) {
          calls.push({ op: "clone", args: command });
          return { exitCode: 0, stdout: "NUKO_CLONED\n", stderr: "" };
        }
        // The checks before a delete: nothing runs, nothing unsaved, and the box closes and opens.
        if (script === boxThreadsCommand)
          return { exitCode: 0, stdout: "@@THREADSDONE\n", stderr: "" };
        if (script === closeBoxCommand) {
          calls.push({ op: "close", args: id });
          return { exitCode: 0, stdout: "@@CLOSED\n", stderr: "" };
        }
        if (script === openBoxCommand) {
          calls.push({ op: "open", args: id });
          return { exitCode: 0, stdout: "@@OPENED\n", stderr: "" };
        }
        if (script.includes("@@DONE")) return { exitCode: 0, stdout: "@@DONE\n", stderr: "" };
        if (script.includes("worker-boot.json"))
          return { exitCode: 0, stdout: '{"status":"ok","notes":""}', stderr: "" };
        if (script.includes(".well-known"))
          return { exitCode: 0, stdout: JSON.stringify({ environmentId: boxEnv }), stderr: "" };
        if (script.includes(" pair "))
          return {
            exitCode: 0,
            stdout: "https://box.example/pair#token=pairing-code-123456\n",
            stderr: "",
          };
        return { exitCode: 1, stdout: "", stderr: "" };
      }),
    remove: (id) =>
      Effect.sync(() => {
        calls.push({ op: "remove", args: id });
        listed.splice(0, listed.length, ...listed.filter((entry) => entry.id !== id));
      }),
  };
  return { client, calls, ops: () => calls.map((call) => call.op) };
};

const harness = Effect.fn(function* (
  instabox: InstaboxClientShape,
  options: {
    readonly launchFails?: boolean;
    readonly repliesLost?: number;
    readonly runId?: RunId;
    readonly spendStopUsd?: number;
    readonly maxLiveBoxes?: number;
    readonly limits?: Effect.Effect<BoxLimits, OrchestratorMcpFailure>;
    readonly orgWideSpend?: boolean;
    readonly snapshot?: string;
    readonly fork?: BoxControllerDeps["fork"];
    readonly wake?: (land: Effect.Effect<void>) => Effect.Effect<void>;
  } = {},
) {
  const sql = yield* boxStore;
  yield* ensureOpenWorkTable(sql);
  const wakes: Array<{ readonly key: string; readonly text: string; readonly outcome: string }> =
    [];
  const forwarded: Array<{ readonly tool: string; readonly params: Record<string, unknown> }> = [];
  const links: Array<string> = [];
  const unlinks: Array<string> = [];
  const prepared: Array<{ readonly tool: string; readonly params: Record<string, unknown> }> = [];
  const identified: Array<Record<string, unknown>> = [];
  const delivered: Array<Record<string, unknown>> = [];
  const attached: Array<{
    readonly parentEnvironmentId: string;
    readonly input: Record<string, unknown>;
    readonly pairingCode: string | null;
  }> = [];
  const registerProject: BoxControllerDeps["registerProject"] = (_env, project) =>
    Effect.sync(() => {
      prepared.push({ tool: "t3_project_create", params: { ...project } });
      return { id: ProjectId.make("box-project") };
    });
  const forward = ((
    _scope: unknown,
    tool: { readonly name: string },
    _env: unknown,
    params: never,
  ) =>
    Effect.suspend((): Effect.Effect<unknown, OrchestratorMcpFailure> => {
      forwarded.push({ tool: tool.name, params });
      if (options.launchFails === true)
        return Effect.fail(
          new OrchestratorMcpFailure({ code: "provider_unavailable", message: "no provider" }),
        );
      if (forwarded.length <= (options.repliesLost ?? 0))
        return Effect.fail(transportFailure.replyLost);
      return Effect.succeed({
        threadId: ThreadId.make("box-thread"),
        link: "t3-thread://box-thread",
        projectId: ProjectId.make("box-project"),
        modelSelection: {},
        runId: options.runId ?? null,
        status: null,
      });
    })) as unknown as BoxControllerDeps["forward"];
  const deps: BoxControllerDeps = {
    sql,
    instabox,
    ownerEnvironmentId: owner,
    ownerLabel: "test-nuko",
    links: {
      link: (input) =>
        Effect.sync(() => {
          links.push(`${input.url} ${input.access} ${input.expectedEnvironmentId}`);
        }),
      unlink: (environmentId) =>
        Effect.sync(() => {
          unlinks.push(environmentId);
        }),
    },
    forward,
    registerProject,
    answersAs: () => Effect.succeed(boxEnv),
    wake: (input) => (options.wake ?? ((land) => land))(Effect.sync(() => void wakes.push(input))),
    followEnd: boxFollowEnd(sql, Option.none()),
    // Inline, so a test sees provisioning finish before launch answers.
    fork: options.fork ?? ((effect) => effect),
    limits:
      options.limits ??
      Effect.succeed({
        spendStopUsd: options.spendStopUsd ?? 5,
        maxLiveBoxes: options.maxLiveBoxes ?? MAX_LIVE_BOXES,
      }),
    snapshot: options.snapshot ?? "nuko-worker",
    ...(options.orgWideSpend === undefined ? {} : { orgWideSpend: options.orgWideSpend }),
    identify: (environmentId, self) =>
      Effect.sync(() => void identified.push({ environmentId, ...self })),
    deliver: (_request, place) =>
      readBox(sql, place.requestId).pipe(
        Effect.orDie,
        Effect.map((row) => {
          delivered.push({ ...place, stateDuringDelivery: row?.state });
          return true;
        }),
      ),
    attach: (parentEnvironmentId, input, pairingCode) =>
      Effect.sync(
        () =>
          void attached.push({
            parentEnvironmentId,
            input: input as unknown as Record<string, unknown>,
            pairingCode,
          }),
      ),
  };
  return {
    controller: yield* makeBoxController(deps),
    sql,
    wakes,
    forwarded,
    prepared,
    links,
    unlinks,
    identified,
    delivered,
    attached,
  };
});

const request = (overrides: Record<string, unknown> = {}) => ({
  scope,
  callerThreadId: caller,
  size: 4 as const,
  repository: null,
  params: { title: "Box work", message: "Answer with OK." },
  requestId: "box-req-1",
  ...overrides,
});

it.effect("makes a box, links it with full access, launches there and wakes the caller", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, wakes, forwarded, links } = yield* harness(instabox.client);
    const pending = yield* controller.launch(request());
    assert.equal(pending.status, "provisioning");
    assert.equal(pending.requestId, "box-req-1");
    const create = instabox.calls.find((call) => call.op === "create")?.args as {
      idempotencyKey: string;
      autoSuspend: string;
      metadata: Record<string, string>;
    };
    assert.equal(create.idempotencyKey, "box-req-1");
    assert.equal(create.autoSuspend, "10m");
    expect(create.metadata).toMatchObject({
      role: "nuko-worker",
      "managed-by": "nuko",
      "owner-env": owner,
      thread: caller,
    });
    assert.match(create.metadata["expires-at"] ?? "", /^\d{4}-\d{2}-\d{2}T/);
    // Size 4 is the snapshot's own size: no resize.
    assert.notInclude(instabox.ops(), "resize");
    expect(links).toEqual([`https://box.example full-access ${boxEnv}`]);
    expect(forwarded.map((call) => call.tool)).toEqual(["t3_thread_launch"]);
    expect(forwarded[0]?.params).toMatchObject({
      scratch: true,
      clientRequestId: "nuko-box:box-req-1",
    });
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.state, "ready");
    assert.equal(row?.thread_id, "box-thread");
    assert.isTrue(isManagedBox(boxEnv));
    assert.equal(wakes[0]?.outcome, "completed");
    assert.include(wakes[0]?.text ?? "", "t3-thread://box-thread");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const runPairScript = (script: string, nodeVersion: string | null) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pair-"));
  try {
    NodeFS.mkdirSync(NodePath.join(root, ".nuko", "current"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, ".nuko", "current", "package.json"),
      JSON.stringify({ engines: { node: "26.14.0" } }),
    );
    const bin = NodePath.join(root, "bin");
    NodeFS.mkdirSync(bin);
    for (const tool of ["sed", "head"]) {
      const path = NodeChildProcess.execFileSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).trim();
      NodeFS.symlinkSync(path, NodePath.join(bin, tool));
    }
    if (nodeVersion !== null) {
      const node = NodePath.join(bin, "node");
      NodeFS.writeFileSync(
        node,
        `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v${nodeVersion}"; exit 0; fi\nexit 99\n`,
      );
      NodeFS.chmodSync(node, 0o755);
    }
    return NodeChildProcess.spawnSync("/bin/bash", ["-c", script], {
      env: { HOME: root, PATH: bin },
      encoding: "utf8",
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

it.effect("the box pairing command resolves Node from the checkout's engines pin", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let pairScript = "";
    const client: InstaboxClientShape = {
      ...instabox.client,
      ssh: (id, command, timeoutMs) =>
        Effect.suspend(() => {
          const script = loginScript(command);
          if (script.includes(" pair ")) pairScript = script;
          return instabox.client.ssh(id, command, timeoutMs);
        }),
    };
    const { controller } = yield* harness(client);
    yield* controller.launch(request());
    assert.notInclude(pairScript, "26.13.1");
    assert.notMatch(pairScript, /node-versions\/v\d/);
    assert.include(pairScript, `"node": *"\\([^"]*\\)"`);
    assert.include(pairScript, `node-versions/v$pin/installation/bin/node`);
    assert.include(pairScript, `mise/installs/node/$pin/bin/node`);
    assert.include(pairScript, `"$node_bin" apps/server/dist/bin.mjs pair`);
    assert.notInclude(pairScript, `[ -n "$node_bin" ] || node_bin=$(command -v node`);
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the box pairing command rejects a wrong-version Node on PATH", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let pairScript = "";
    const client: InstaboxClientShape = {
      ...instabox.client,
      ssh: (id, command, timeoutMs) =>
        Effect.suspend(() => {
          const script = loginScript(command);
          if (script.includes(" pair ")) pairScript = script;
          return instabox.client.ssh(id, command, timeoutMs);
        }),
    };
    const { controller } = yield* harness(client);
    yield* controller.launch(request());
    const result = runPairScript(pairScript, "24.11.0");
    assert.notEqual(result.status, 0);
    assert.include(result.stderr, "26.14.0");
    assert.include(result.stderr, "fnm, mise, vite-plus, nvm, asdf, fnm default alias, and PATH");
    assert.notInclude(result.stdout, "Pairing URL");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the box pairing command fails clearly when no Node is installed", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let pairScript = "";
    const client: InstaboxClientShape = {
      ...instabox.client,
      ssh: (id, command, timeoutMs) =>
        Effect.suspend(() => {
          const script = loginScript(command);
          if (script.includes(" pair ")) pairScript = script;
          return instabox.client.ssh(id, command, timeoutMs);
        }),
    };
    const { controller } = yield* harness(client);
    yield* controller.launch(request());
    const result = runPairScript(pairScript, null);
    assert.notEqual(result.status, 0);
    assert.include(result.stderr, "Nuko needs Node 26.14.0");
    assert.include(
      result.stderr,
      "no matching Node in fnm, mise, vite-plus, nvm, asdf, fnm default alias, and PATH",
    );
    assert.notInclude(result.stdout, "Pairing URL");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a pairing failure reaches the box row and caller instead of a generic error", () =>
  Effect.gen(function* () {
    const probe = fakeInstabox();
    let pairScript = "";
    const probeClient: InstaboxClientShape = {
      ...probe.client,
      ssh: (id, command, timeoutMs) =>
        Effect.suspend(() => {
          const script = loginScript(command);
          if (script.includes(" pair ")) pairScript = script;
          return probe.client.ssh(id, command, timeoutMs);
        }),
    };
    const { controller: probeController } = yield* harness(probeClient);
    yield* probeController.launch(request({ requestId: "box-req-probe" }));
    managedBoxes.clear();
    const produced = runPairScript(pairScript, null);
    assert.notEqual(produced.status, 0);
    const reason = produced.stderr.trim();
    assert.equal(redact(reason), reason);
    assert.include(
      reason,
      "no matching Node in fnm, mise, vite-plus, nvm, asdf, fnm default alias, and PATH",
    );
    const instabox = fakeInstabox();
    const client: InstaboxClientShape = {
      ...instabox.client,
      ssh: (id, command, timeoutMs) =>
        Effect.suspend(() => {
          const script = loginScript(command);
          if (script.includes(" pair "))
            return Effect.succeed({ exitCode: 1, stdout: "", stderr: `${reason}\n` });
          return instabox.client.ssh(id, command, timeoutMs);
        }),
    };
    const { controller, sql, wakes } = yield* harness(client);
    yield* controller.launch(request());
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.state, "failed");
    assert.equal(row?.step, "link");
    assert.equal(row?.last_error, reason);
    assert.notInclude(row?.last_error ?? "", "the box gave no pairing code");
    assert.include(wakes[0]?.text ?? "", reason);
    assert.notInclude(wakes[0]?.text ?? "", "the box gave no pairing code");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a missing worker snapshot is named, and NUKO_BOX_SNAPSHOT picks another", () =>
  Effect.gen(function* () {
    const missing = fakeInstabox({
      createFailure: new InstaboxError({
        op: "create",
        code: "not_found",
        message: "snapshot nuko-worker not found",
      }),
    });
    const { controller, sql, wakes } = yield* harness(missing.client);
    yield* controller.launch(request());
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.state, "failed");
    assert.include(row?.last_error ?? "", 'No worker snapshot "nuko-worker" in this instabox org');
    assert.include(row?.last_error ?? "", "NUKO_BOX_SNAPSHOT");
    assert.include(wakes[0]?.text ?? "", "NUKO_BOX_SNAPSHOT");

    const custom = fakeInstabox();
    const { controller: withSnapshot } = yield* harness(custom.client, { snapshot: "my-worker" });
    yield* withSnapshot.launch(request({ requestId: "box-req-2" }));
    const created = custom.calls.find((call) => call.op === "create")?.args as {
      snapshot: string;
    };
    assert.equal(created.snapshot, "my-worker");
    assert.equal(boxSnapshot({ NUKO_BOX_SNAPSHOT: " team-worker " }), "team-worker");
    assert.equal(boxSnapshot({}), "nuko-worker");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("with notifyOnCompletion, waits for the launched run on the box's environment", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, wakes } = yield* harness(instabox.client, {
      runId: RunId.make("box-run"),
    });
    const notices: Array<Record<string, unknown>> = [];
    yield* controller.launch(
      request({
        notifyWhenEnds: (launched: Record<string, unknown>, environmentId: string) =>
          Effect.sync(() => {
            // The box's "ready" wake goes first and stays.
            assert.equal(wakes.length, 1);
            notices.push({ ...launched, environmentId });
          }),
      }),
    );
    expect(notices).toEqual([
      {
        threadId: "box-thread",
        projectId: "box-project",
        runId: "box-run",
        link: "t3-thread://box-thread",
        environmentId: boxEnv,
      },
    ]);
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "resizes for 8, clones the caller's branch over ssh into a fresh folder, and registers it",
  () =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const { controller, forwarded, prepared } = yield* harness(instabox.client);
      yield* controller.launch(
        request({
          size: 8,
          repository: {
            remoteUrl: "https://github.com/acme/nuko.git",
            title: "Nuko",
            branch: "feature/x",
          },
        }),
      );
      expect(instabox.calls.find((call) => call.op === "resize")?.args).toEqual({
        id: "m_box1",
        size: { vcpus: 8, memMib: 16384 },
      });
      const clone = loginScript(instabox.calls.find((call) => call.op === "clone")?.args);
      assert.include(clone, "--branch 'feature/x'");
      // A missing credential fails the clone at once instead of waiting on a prompt.
      assert.include(clone, "export GIT_TERMINAL_PROMPT=0");
      // Never the snapshot's own ~/Projects/nuko.
      assert.include(clone, "'/data/home/work/box-req-1/nuko'");
      // Registered as this server's own link, then launched as the caller.
      expect(prepared).toEqual([
        {
          tool: "t3_project_create",
          params: { title: "Nuko", workspaceRoot: "/data/home/work/box-req-1/nuko" },
        },
      ]);
      expect(forwarded.map((call) => call.tool)).toEqual(["t3_thread_launch"]);
      expect(forwarded[0]?.params).toMatchObject({ projectId: "box-project" });
      managedBoxes.clear();
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

type ShellAnswer = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };

/**
 * The default fake, except that the credential probe and the clone answer from `probes` and
 * `clones` in turn (the last answer repeats). Records each in `instabox.calls`.
 */
const scriptedClone = (
  instabox: ReturnType<typeof fakeInstabox>,
  answers: { readonly probes?: Array<ShellAnswer>; readonly clones: Array<ShellAnswer> },
): InstaboxClientShape => {
  const next = (list: Array<ShellAnswer>) =>
    (list.length > 1 ? list.shift() : list[0]) as ShellAnswer;
  const readable = { exitCode: 0, stdout: "NUKO_REPOSITORY_READABLE\n", stderr: "" };
  return {
    ...instabox.client,
    ssh: fakeSsh((id, script, timeoutMs) =>
      script.includes("git ls-remote")
        ? Effect.sync(() => {
            instabox.calls.push({ op: "probe", args: script });
            return answers.probes === undefined ? readable : next(answers.probes);
          })
        : script.includes("git clone")
          ? Effect.sync(() => {
              instabox.calls.push({ op: "clone", args: script });
              return next(answers.clones);
            })
          : instabox.client.ssh(id, loginShell(script), timeoutMs),
    ),
  };
};

const cloned: ShellAnswer = { exitCode: 0, stdout: "NUKO_CLONED\n", stderr: "" };
const privateRepo = { remoteUrl: "https://github.com/acme/nuko.git", title: "Nuko", branch: null };

it.effect("a clone cut off by a dropped connection is tried again and the launch goes on", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const client = scriptedClone(instabox, {
      clones: [
        { exitCode: 255, stdout: "", stderr: "Connection to box closed by remote host.\n" },
        cloned,
      ],
    });
    const { controller, sql, forwarded, prepared } = yield* harness(client);
    const fiber = yield* controller
      .launch(request({ repository: privateRepo }))
      .pipe(Effect.forkChild);
    yield* SlowClock.adjust("10 seconds");
    yield* Fiber.join(fiber);
    expect(instabox.ops().filter((op) => op === "probe" || op === "clone")).toEqual([
      "probe",
      "clone",
      "probe",
      "clone",
    ]);
    // The cut-off try may still run on the box: the next clones into a folder of its own, and
    // only the folder of the try that finished becomes the project.
    const clones = instabox.calls.filter((call) => call.op === "clone").map((call) => call.args);
    assert.include(String(clones[0]), "'/data/home/work/box-req-1/nuko'");
    // Beside the first try's folder, never inside it, whatever the repository is called.
    assert.include(String(clones[1]), "'/data/home/work/box-req-1-try-2/nuko'");
    expect(prepared[0]?.params).toMatchObject({
      workspaceRoot: "/data/home/work/box-req-1-try-2/nuko",
    });
    assert.equal((yield* readBox(sql, "box-req-1"))?.state, "ready");
    expect(forwarded.map((call) => call.tool)).toEqual(["t3_thread_launch"]);
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a clone waits until git on the box can sign in with the box's credential", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const notYet = {
      exitCode: 128,
      stdout: "",
      stderr:
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
    };
    const client = scriptedClone(instabox, {
      probes: [notYet, notYet, { exitCode: 0, stdout: "NUKO_REPOSITORY_READABLE\n", stderr: "" }],
      clones: [cloned],
    });
    const { controller, sql } = yield* harness(client);
    const fiber = yield* controller
      .launch(request({ repository: privateRepo }))
      .pipe(Effect.forkChild);
    // Pauses of 2 and 4 seconds between probes.
    yield* SlowClock.adjust("2 seconds");
    yield* SlowClock.adjust("4 seconds");
    yield* Fiber.join(fiber);
    expect(instabox.ops().filter((op) => op === "probe" || op === "clone")).toEqual([
      "probe",
      "probe",
      "probe",
      "clone",
    ]);
    assert.equal((yield* readBox(sql, "box-req-1"))?.state, "ready");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a clone that cannot work keeps git's exit code and stderr, with no token in them", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const client = scriptedClone(instabox, {
      clones: [
        {
          exitCode: 128,
          stdout: "",
          stderr:
            "Cloning into '/data/home/work/box-req-1/nuko'...\nfatal: Remote branch gone not found in upstream origin\nhttps://x-access-token:ibsec_placeholder@github.com/acme/nuko.git\n",
        },
      ],
    });
    const { controller, sql, wakes } = yield* harness(client);
    yield* controller.launch(request({ repository: { ...privateRepo, branch: "gone" } }));
    // A missing branch is not tried again.
    expect(instabox.ops().filter((op) => op === "clone")).toHaveLength(1);
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.state, "failed");
    assert.equal(row?.step, "project");
    assert.include(row?.last_error ?? "", "exit 128");
    assert.include(row?.last_error ?? "", "Remote branch gone not found");
    assert.notInclude(row?.last_error ?? "", "ibsec_placeholder");
    assert.include(wakes[0]?.text ?? "", "Remote branch gone not found");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a clone that keeps failing stops after three tries and reports each", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const client = scriptedClone(instabox, {
      clones: [
        {
          exitCode: 128,
          stdout: "",
          stderr: `error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502 ${"x".repeat(300)}\nfatal: early EOF\n`,
        },
      ],
    });
    const { controller, sql } = yield* harness(client);
    const fiber = yield* controller
      .launch(request({ repository: privateRepo }))
      .pipe(Effect.forkChild);
    yield* SlowClock.adjust("10 seconds");
    yield* SlowClock.adjust("30 seconds");
    yield* Fiber.join(fiber);
    expect(instabox.ops().filter((op) => op === "clone")).toHaveLength(3);
    const error = (yield* readBox(sql, "box-req-1"))?.last_error ?? "";
    // A nested box's wake passes the detail through redact, which keeps 400 characters: every
    // try's exit code and git's last words still fit.
    const wake = redact(`step "project": ${error}`);
    for (const attempt of [1, 2, 3]) assert.include(wake, `try ${attempt}: exit 128`);
    expect(wake.match(/early EOF/g)).toHaveLength(3);
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a repository the box cannot read after a failed clone keeps the clone's error", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const readable = { exitCode: 0, stdout: "NUKO_REPOSITORY_READABLE\n", stderr: "" };
    const client = scriptedClone(instabox, {
      probes: [
        readable,
        {
          exitCode: 128,
          stdout: "",
          stderr: `${"remote: progress ".repeat(30)}\nfatal: unable to access: Could not resolve host\n`,
        },
      ],
      clones: [{ exitCode: 128, stdout: "", stderr: "fatal: early EOF\n" }],
    });
    const { controller, sql } = yield* harness(client);
    const fiber = yield* controller
      .launch(request({ repository: privateRepo }))
      .pipe(Effect.forkChild);
    yield* SlowClock.adjust("10 seconds");
    for (const seconds of [2, 4, 8, 16, 30, 30, 30, 30, 30])
      yield* SlowClock.adjust(`${seconds} seconds`);
    yield* Fiber.join(fiber);
    const error = (yield* readBox(sql, "box-req-1"))?.last_error ?? "";
    // The last try first, so a wake that keeps only the start still has it.
    assert.match(error, /failed on the box: try 2: could not read the repository .*resolve host/);
    assert.include(error, "earlier: try 1: exit 128: fatal: early EOF");
    // The nested wake's 400 characters keep the probe's exit code and the earlier clone's error.
    const wake = redact(`step "project": ${error}`);
    assert.match(wake, /try 2: could not read the repository .*exit 128: .*resolve host/);
    assert.include(wake, "try 1: exit 128: fatal: early EOF");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box whose credential never works fails after the wait, with git's answer", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const client = scriptedClone(instabox, {
      probes: [
        {
          exitCode: 128,
          stdout: "",
          stderr: "remote: Invalid username or token.\nfatal: Authentication failed\n",
        },
      ],
      clones: [cloned],
    });
    const { controller, sql } = yield* harness(client);
    const fiber = yield* controller
      .launch(request({ repository: privateRepo }))
      .pipe(Effect.forkChild);
    // Pauses of 2, 4, 8 and 16 seconds, then 30 until the 3 minutes are spent, never past them.
    for (const seconds of [2, 4, 8, 16, 30, 30, 30, 30, 30])
      yield* SlowClock.adjust(`${seconds} seconds`);
    yield* Fiber.join(fiber);
    // No probe starts once the 3 minutes are spent.
    expect(instabox.ops().filter((op) => op === "probe")).toHaveLength(9);
    assert.notInclude(instabox.ops(), "clone");
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.step, "project");
    assert.include(row?.last_error ?? "", "could not read the repository");
    assert.include(row?.last_error ?? "", "https://github.com/acme/nuko.git");
    assert.include(row?.last_error ?? "", "Authentication failed");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses past the org's box limit or the day's spend, and makes nothing", () =>
  Effect.gen(function* () {
    const full = fakeInstabox({ workers: MAX_LIVE_BOXES });
    const { controller } = yield* harness(full.client);
    const refused = yield* Effect.flip(controller.launch(request()));
    assert.include(refused.message, `limit ${MAX_LIVE_BOXES}`);
    assert.notInclude(full.ops(), "create");

    const spent = fakeInstabox();
    const { controller: broke, sql } = yield* harness(spent.client, { spendStopUsd: 0.01 });
    yield* TestClock.setTime(Date.parse("2026-12-09T18:00:00.000Z"));
    yield* insertBox(sql, {
      id: "earlier",
      box_name: "earlier",
      size: 8,
      owner_environment: owner,
      caller_thread_id: caller,
      parent_thread_id: null,
      depth: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "2026-12-09T17:00:00.000Z",
    });
    yield* sql`UPDATE nuko_boxes SET box_id = 'm_old', state = 'ready' WHERE id = 'earlier'`;
    const stopped = yield* Effect.flip(broke.launch(request({ requestId: "box-req-2" })));
    assert.include(stopped.message, "daily stop");
    assert.notInclude(spent.ops(), "create");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("prices boxes and the day's spend from the ledger, and orders the limits", () => {
  expect(hourlyCostUsd(4)).toBeCloseTo(0.0384, 4);
  const now = Date.parse("2026-12-09T18:00:00.000Z");
  const spend = daySpendUsd(
    [
      { size: 4, box_id: "a", created_at: "2026-12-09T17:00:00.000Z", ended_at: null },
      // A box that was never made costs nothing.
      { size: 8, box_id: null, created_at: "2026-12-09T17:00:00.000Z", ended_at: null },
    ],
    now,
  );
  expect(spend).toBeCloseTo(hourlyCostUsd(4), 6);
  assert.include(
    limitRefusal({ liveBoxes: 0, maxLiveBoxes: 12, depth: 3, spendTodayUsd: 0, spendStopUsd: 5 }) ??
      "",
    "levels deep",
  );
  assert.isNull(
    limitRefusal({
      liveBoxes: 11,
      maxLiveBoxes: 12,
      depth: 1,
      spendTodayUsd: 4.99,
      spendStopUsd: 5,
    }),
  );
  assert.include(
    limitRefusal({
      liveBoxes: 12,
      maxLiveBoxes: 12,
      depth: 1,
      spendTodayUsd: 0,
      spendStopUsd: 5,
    }) ?? "",
    "limit 12",
  );
  assert.isNull(
    limitRefusal({ liveBoxes: 12, maxLiveBoxes: 50, depth: 1, spendTodayUsd: 0, spendStopUsd: 5 }),
  );
});

it("prefers a valid env var over the setting, then the setting, then the default", () => {
  expect(maxLiveBoxes({ NUKO_BOX_MAX_LIVE: "50" }, 3)).toBe(50);
  expect(maxLiveBoxes({}, 3)).toBe(3);
  expect(maxLiveBoxes({}, undefined)).toBe(12);
  for (const invalid of ["", "  ", "0", "-1", "1.5", "lots"])
    expect(maxLiveBoxes({ NUKO_BOX_MAX_LIVE: invalid }, 3)).toBe(3);
  expect(maxLiveBoxes({}, 0)).toBe(12);

  expect(dailySpendStopUsd({ NUKO_BOX_DAILY_SPEND_USD: "2.5" }, 9)).toBe(2.5);
  expect(dailySpendStopUsd({}, 9)).toBe(9);
  expect(dailySpendStopUsd({}, undefined)).toBe(5);
  for (const invalid of ["", "  ", "0", "-1", "Infinity", "lots"])
    expect(dailySpendStopUsd({ NUKO_BOX_DAILY_SPEND_USD: invalid }, 9)).toBe(9);
  expect(dailySpendStopUsd({}, 0)).toBe(5);

  const settings = { nukoBoxMaxLive: 3, nukoBoxDailySpendStopUsd: 9 };
  expect(boxLimits(settings, {})).toEqual({ maxLiveBoxes: 3, spendStopUsd: 9 });
  expect(boxLimits(settings, { NUKO_BOX_MAX_LIVE: "50", NUKO_BOX_DAILY_SPEND_USD: "2.5" })).toEqual(
    { maxLiveBoxes: 50, spendStopUsd: 2.5 },
  );
  const defaults = decodeServerSettings({});
  expect(defaults.nukoBoxMaxLive).toBe(12);
  expect(defaults.nukoBoxDailySpendStopUsd).toBe(5);
});

it.effect("refuses a launch at the setting's limit and reads the next launch's change", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ workers: 1 });
    let limits: BoxLimits = { maxLiveBoxes: 1, spendStopUsd: 5 };
    const { controller } = yield* harness(instabox.client, {
      limits: Effect.sync(() => limits),
    });
    const refused = yield* Effect.flip(controller.launch(request()));
    assert.include(refused.message, "limit 1");
    assert.notInclude(instabox.ops(), "create");

    limits = { maxLiveBoxes: 2, spendStopUsd: 5 };
    const pending = yield* controller.launch(request());
    assert.equal(pending.status, "provisioning");
    assert.include(instabox.ops(), "create");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses a launch when the limits cannot be read from settings", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller } = yield* harness(instabox.client, {
      limits: Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The box limits could not be read from server settings, so no box was made.",
        }),
      ),
    });
    const refused = yield* Effect.flip(controller.launch(request()));
    assert.equal(refused._tag, "OrchestratorMcpFailure");
    assert.include(refused.message, "box limits could not be read");
    assert.notInclude(instabox.ops(), "create");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts a freshly listed org-wide worker toward the spend stop", () =>
  Effect.gen(function* () {
    const now = Date.parse("2026-12-09T18:00:00.000Z");
    const instabox = fakeInstabox({
      workers: [box({ id: "m_other", createdAt: "2026-12-09T17:00:00.000Z" })],
    });
    const { controller } = yield* harness(instabox.client, {
      spendStopUsd: 0.02,
      orgWideSpend: true,
    });
    yield* TestClock.setTime(now);
    const refused = yield* Effect.flip(controller.launch(request()));
    assert.include(refused.message, "daily stop");
    assert.notInclude(instabox.ops(), "create");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("deletes the box, unlinks it and names the step when the launch there fails", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, wakes, unlinks } = yield* harness(instabox.client, {
      launchFails: true,
    });
    const pending = yield* controller.launch(request());
    assert.equal(pending.status, "provisioning");
    expect(instabox.calls.filter((call) => call.op === "remove").map((call) => call.args)).toEqual([
      "m_box1",
    ]);
    expect(unlinks).toEqual([boxEnv]);
    assert.isFalse(isManagedBox(boxEnv));
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.state, "failed");
    assert.equal(row?.step, "launch");
    assert.isNotNull(row?.ended_at);
    assert.equal(wakes[0]?.outcome, "failed");
    assert.include(wakes[0]?.text ?? "", 'step "launch"');
    assert.include(wakes[0]?.text ?? "", "Nothing was launched here instead");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a refused create leaves nothing and says so", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ createFails: true });
    const { controller, sql, wakes } = yield* harness(instabox.client);
    yield* controller.launch(request());
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.state, "failed");
    assert.equal(row?.step, "create");
    assert.include(row?.last_error ?? "", "quota exceeded");
    assert.notInclude(instabox.ops(), "remove");
    assert.include(wakes[0]?.text ?? "", 'step "create"');
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a retried request answers with its first box and makes no second one", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller } = yield* harness(instabox.client);
    const first = yield* controller.launch(request());
    const again = yield* controller.launch(request());
    assert.equal(again.box, first.box);
    expect(instabox.ops().filter((op) => op === "create")).toHaveLength(1);
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the start sweep deletes a box a restart cut short, once, and tells its caller", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, wakes } = yield* harness(instabox.client);
    // A create that reached instabox before the restart: the box exists, the row never learned it.
    yield* instabox.client.create({
      name: "cut-short",
      snapshot: "nuko-worker",
      idempotencyKey: "cut",
      autoSuspend: "10m",
      metadata: { "nuko-request": "cut", "managed-by": "nuko", "owner-env": owner },
    });
    yield* insertBox(sql, {
      id: "cut",
      box_name: "cut-short",
      size: 4,
      owner_environment: owner,
      caller_thread_id: caller,
      parent_thread_id: null,
      depth: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "2026-12-09T00:00:00.000Z",
    });
    yield* controller.sweep();
    yield* controller.sweep();
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
    expect(wakes).toHaveLength(1);
    assert.include(wakes[0]?.text ?? "", "restarted");
    const row = yield* readBox(sql, "cut");
    assert.equal(row?.state, "failed");
    assert.isNotNull(row?.ended_at);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const launchCutAt = Effect.fn(function* (
  stop: "during the delete" | "before the wake lands" | "after the wake lands",
  launchFails: boolean,
  instabox: ReturnType<typeof fakeInstabox>,
  client: InstaboxClientShape = instabox.client,
) {
  const reached = yield* Deferred.make<void>();
  const stopHere = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
  const first = yield* harness(
    stop === "during the delete" ? { ...client, remove: () => stopHere } : client,
    {
      launchFails,
      wake: (land) => (stop === "after the wake lands" ? Effect.andThen(land, stopHere) : stopHere),
    },
  );
  const launching = yield* first.controller.launch(request()).pipe(Effect.forkChild);
  yield* Deferred.await(reached);
  yield* Fiber.interrupt(launching);
  managedBoxes.clear();

  const next = yield* harness(client);
  yield* next.controller.restore();
  yield* next.controller.sweep();
  const told = next.wakes.length;
  yield* SlowClock.adjust("1 hour");
  yield* next.controller.retryCleanups();
  yield* next.controller.sweep();
  expect(next.wakes).toHaveLength(told);
  managedBoxes.clear();
  const firstPerKey = new Map<string, string>();
  for (const wake of [...first.wakes, ...next.wakes])
    if (!firstPerKey.has(wake.key)) firstPerKey.set(wake.key, wake.text);
  return { heard: [...firstPerKey], row: yield* readBox(next.sql, "box-req-1") };
});

it.effect.each(["during the delete", "before the wake lands", "after the wake lands"] as const)(
  "a failed launch is told once when the server stops %s",
  (stop) =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const { heard, row } = yield* launchCutAt(stop, true, instabox);
      expect(heard).toEqual([["nuko-box:box-req-1:failed", expect.any(String)]]);
      assert.include(heard[0]?.[1] ?? "", 'Box launch failed at step "launch": no provider');
      assert.include(heard[0]?.[1] ?? "", "was deleted");
      expect(yield* instabox.client.list({ "nuko-request": "box-req-1" })).toEqual([]);
      assert.isNotNull(row?.ended_at ?? null);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["before the wake lands", "after the wake lands"] as const)(
  "a ready launch is told once, with its link, when the server stops %s",
  (stop) =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const { heard, row } = yield* launchCutAt(stop, false, instabox);
      expect(heard).toEqual([["nuko-box:box-req-1:ready", expect.any(String)]]);
      assert.match(heard[0]?.[1] ?? "", /running there: \S*t3-thread:\/\/\S*box-thread/);
      assert.equal(row?.state, "ready");
      assert.notInclude(instabox.ops(), "remove");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a failed launch whose box was kept is told so when the server stops first", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { heard } = yield* launchCutAt(
      "before the wake lands",
      true,
      instabox,
      gitAnswering(instabox, () => dirtyCheck),
    );
    expect(heard).toEqual([["nuko-box:box-req-1:failed", expect.stringContaining("was kept")]]);
    assert.notInclude(instabox.ops(), "remove");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a kept box that is clean after the restart is deleted without a second message", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let checks = 0;
    const { heard, row } = yield* launchCutAt(
      "after the wake lands",
      true,
      instabox,
      gitAnswering(instabox, () => (checks++ === 0 ? dirtyCheck : cleanCheck)),
    );
    expect(heard).toEqual([["nuko-box:box-req-1:failed", expect.stringContaining("was kept")]]);
    expect(instabox.ops()).toContain("remove");
    assert.isNotNull(row?.ended_at ?? null);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a launch made while the start sweep tells an earlier one is not failed by it", () =>
  Effect.gen(function* () {
    const telling = yield* Deferred.make<void>();
    const told = yield* Deferred.make<void>();
    const { controller, sql } = yield* harness(fakeInstabox().client, {
      fork: () => Effect.void,
      wake: (land) =>
        Deferred.succeed(telling, undefined).pipe(
          Effect.andThen(Deferred.await(told)),
          Effect.andThen(land),
        ),
    });
    yield* insertBox(sql, {
      id: "earlier",
      box_name: "earlier",
      size: 4,
      owner_environment: owner,
      caller_thread_id: caller,
      parent_thread_id: null,
      depth: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "2026-12-09T00:00:00.000Z",
    });
    yield* sql`UPDATE nuko_boxes SET state = 'ready', step = 'launch', environment_id = 'env-1',
      thread_id = 'thread-1' WHERE id = 'earlier'`;
    const sweeping = yield* controller.sweep().pipe(Effect.forkChild);
    yield* Deferred.await(telling);
    yield* controller.launch(request());
    yield* Deferred.succeed(told, undefined);
    yield* Fiber.join(sweeping);
    assert.equal((yield* readBox(sql, "box-req-1"))?.state, "creating");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a start says nothing about boxes that had ended before it", () =>
  Effect.gen(function* () {
    const { controller, sql, wakes } = yield* harness(fakeInstabox().client);
    for (const id of ["ready", "failed", "deleted"])
      yield* insertBox(sql, {
        id,
        box_name: id,
        size: 4,
        owner_environment: owner,
        caller_thread_id: caller,
        parent_thread_id: null,
        depth: 1,
        expires_at: "2099-01-01T00:00:00.000Z",
        created_at: "2026-12-09T00:00:00.000Z",
      });
    yield* sql`UPDATE nuko_boxes SET state = 'ready', step = 'running', box_id = 'm_1',
      environment_id = 'env-1', thread_id = 'thread-1' WHERE id = 'ready'`;
    yield* sql`UPDATE nuko_boxes SET state = 'failed', step = 'launch', last_error = 'no provider',
      ended_at = '2026-12-09T01:00:00.000Z' WHERE id = 'failed'`;
    yield* sql`UPDATE nuko_boxes SET state = 'deleted', step = 'deleted',
      ended_at = '2026-12-09T01:00:00.000Z' WHERE id = 'deleted'`;
    yield* controller.sweep();
    yield* controller.retryCleanups();
    expect(wakes).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

/** A delegated task's box that a restart cut short once the task had started there. */
const cutShortDelegate = Effect.fn(function* (
  instabox: ReturnType<typeof fakeInstabox>,
  sql: SqlClient.SqlClient,
) {
  const made = yield* instabox.client.create({
    name: "cut-short",
    snapshot: "nuko-worker",
    idempotencyKey: "cut",
    autoSuspend: "10m",
    metadata: {
      role: "nuko-worker",
      "nuko-request": "cut",
      "managed-by": "nuko",
      "owner-env": owner,
    },
  });
  yield* insertBox(sql, {
    id: "cut",
    box_name: "cut-short",
    size: 4,
    owner_environment: owner,
    caller_thread_id: caller,
    kind: "delegate",
    parent_thread_id: caller,
    depth: 1,
    expires_at: "2099-01-01T00:00:00.000Z",
    created_at: "2026-12-09T00:00:00.000Z",
  });
  yield* sql`UPDATE nuko_boxes SET box_id = ${made.id}, step = 'delegate' WHERE id = 'cut'`;
  return made.id;
});

/** An instabox whose git check answers with what `answer` holds at the time. */
const gitAnswering = (
  instabox: ReturnType<typeof fakeInstabox>,
  answer: () => Effect.Effect<
    { readonly exitCode: number; readonly stdout: string },
    InstaboxError
  >,
): InstaboxClientShape => ({
  ...instabox.client,
  ssh: fakeSsh((id, command, timeoutMs) =>
    command.includes("@@DONE") ? answer() : instabox.client.ssh(id, loginShell(command), timeoutMs),
  ),
});

const dirtyCheck = Effect.succeed({
  exitCode: 0,
  stdout: "@@REPO /data/home/work/cut/app\nS /data/home/work/cut/app:  M a.ts\n@@DONE\n",
});
const cleanCheck = Effect.succeed({
  exitCode: 0,
  stdout: "@@REPO /data/home/work/cut/app\n@@DONE\n",
});

it.effect(
  "the start sweep keeps a cut-short box with unsaved work until a check comes back clean",
  () =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      let check = dirtyCheck;
      const { controller, sql, wakes } = yield* harness(gitAnswering(instabox, () => check));
      const boxId = yield* cutShortDelegate(instabox, sql);
      yield* controller.sweep();
      yield* controller.sweep();
      yield* controller.retryCleanups();
      assert.notInclude(instabox.ops(), "remove");
      const kept = yield* readBox(sql, "cut");
      assert.equal(kept?.state, "failed");
      assert.isNull(kept?.ended_at ?? null);
      assert.equal(
        kept?.last_error,
        "kept: deleting it would lose 1 uncommitted or untracked file(s)",
      );
      // Told once, that the box was kept and how to delete it, not that it was deleted.
      expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:cut:failed"]);
      assert.include(wakes[0]?.text ?? "", "was kept");
      assert.include(wakes[0]?.text ?? "", `instabox rm ${boxId}`);
      assert.notInclude(wakes[0]?.text ?? "", "was deleted");

      check = cleanCheck;
      yield* SlowClock.adjust("30 minutes");
      yield* controller.retryCleanups();
      expect(
        instabox.calls.filter((call) => call.op === "remove").map((call) => call.args),
      ).toEqual([boxId]);
      assert.isNotNull((yield* readBox(sql, "cut"))?.ended_at ?? null);
      expect(wakes).toHaveLength(1);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a git check that does not finish keeps the box, until the box is gone", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, wakes } = yield* harness(
      gitAnswering(instabox, () =>
        Effect.fail(new InstaboxError({ op: "ssh", message: "connection refused" })),
      ),
    );
    const boxId = yield* cutShortDelegate(instabox, sql);
    yield* controller.sweep();
    assert.notInclude(instabox.ops(), "remove");
    const kept = yield* readBox(sql, "cut");
    assert.isNull(kept?.ended_at ?? null);
    assert.include(kept?.last_error ?? "", "kept: ");
    assert.include(kept?.last_error ?? "", "did not finish");
    expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:cut:failed"]);

    // Deleted by hand: the next pass finds no box and closes the row.
    yield* instabox.client.remove(boxId);
    yield* SlowClock.adjust("30 minutes");
    yield* controller.retryCleanups();
    assert.isNotNull((yield* readBox(sql, "cut"))?.ended_at ?? null);
    expect(wakes).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a failed launch keeps a box with unsaved work instead of deleting it", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, wakes } = yield* harness(
      gitAnswering(instabox, () => dirtyCheck),
      { launchFails: true },
    );
    yield* controller.launch(request());
    assert.notInclude(instabox.ops(), "remove");
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.state, "failed");
    assert.isNull(row?.ended_at ?? null);
    assert.include(row?.last_error ?? "", "kept: deleting it would lose");
    expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:box-req-1:failed"]);
    assert.include(wakes[0]?.text ?? "", 'failed at step "launch"');
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a cut-short box is kept while a thread runs there or starts as it closes", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let threads = "@@THREAD\tbox-thread\t2026-12-09T00:00:00.000Z\t1\n@@THREADSDONE\n";
    let afterClose: string | null = null;
    const client: InstaboxClientShape = {
      ...instabox.client,
      ssh: fakeSsh((id, command, timeoutMs) => {
        if (command === boxThreadsCommand) return Effect.succeed({ exitCode: 0, stdout: threads });
        if (command === closeBoxCommand && afterClose !== null) threads = afterClose;
        return instabox.client.ssh(id, loginShell(command), timeoutMs);
      }),
    };
    const { controller, sql, wakes } = yield* harness(client);
    yield* cutShortDelegate(instabox, sql);
    yield* controller.sweep();
    assert.notInclude(instabox.ops(), "remove");
    assert.equal((yield* readBox(sql, "cut"))?.last_error, "kept: a thread there is still running");
    expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:cut:failed"]);

    // Idle and clean at the first look, then a reply starts a run once the box is being closed.
    threads = "@@THREAD\tbox-thread\t2026-12-09T00:00:00.000Z\t0\n@@THREADSDONE\n";
    afterClose = "@@THREAD\tbox-thread\t2026-12-09T01:00:00.000Z\t1\n@@THREADSDONE\n";
    yield* SlowClock.adjust("30 minutes");
    yield* controller.retryCleanups();
    assert.notInclude(instabox.ops(), "remove");
    expect(instabox.ops().filter((op) => op === "close" || op === "open")).toEqual([
      "close",
      "open",
    ]);
    assert.include(
      (yield* readBox(sql, "cut"))?.last_error ?? "",
      "changed while it was being closed",
    );
    expect(wakes).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const listingThreads = (
  instabox: ReturnType<typeof fakeInstabox>,
  threads: () => string | null,
): InstaboxClientShape => ({
  ...instabox.client,
  ssh: fakeSsh((id, command, timeoutMs) => {
    if (command !== boxThreadsCommand)
      return instabox.client.ssh(id, loginShell(command), timeoutMs);
    const listed = threads();
    return listed === null
      ? Effect.fail(new InstaboxError({ op: "ssh", message: "connection refused" }))
      : Effect.succeed({ exitCode: 0, stdout: `${listed}@@THREADSDONE\n` });
  }),
});

const startedThere = "mcp:launch:started-there";
const idleThread = `@@THREAD\t${startedThere}\t2026-12-24T00:00:00.000Z\t0\t1\tfirst-run\n`;

it.effect(
  "a launch whose reply is lost is asked again under its id and told once, as running",
  () =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const { controller, forwarded, wakes } = yield* harness(instabox.client, { repliesLost: 2 });
      const launching = yield* controller.launch(request()).pipe(Effect.forkChild);
      yield* SlowClock.adjust("15 seconds");
      yield* Fiber.join(launching);
      expect(forwarded.map((call) => call.params.clientRequestId)).toEqual(
        Array(3).fill("nuko-box:box-req-1"),
      );
      expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:box-req-1:ready"]);
      assert.notInclude(instabox.ops(), "remove");
      managedBoxes.clear();
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["the reply never comes", "Nuko restarts first"] as const)(
  "a thread that started is told and kept with its answer when %s",
  (lost) =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const client = listingThreads(instabox, () => idleThread);
      const first = yield* harness(client, { repliesLost: 99 });
      const launching = yield* first.controller.launch(request()).pipe(Effect.forkChild);
      yield* SlowClock.adjust(lost === "Nuko restarts first" ? "1 second" : "2 minutes");
      yield* Fiber.interrupt(launching);
      managedBoxes.clear();
      const next = yield* harness(client);
      yield* next.controller.restore();
      yield* next.controller.sweep();
      yield* SlowClock.adjust("40 minutes");
      yield* next.controller.retryCleanups();
      const wakes = [...first.wakes, ...next.wakes];
      expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:box-req-1:ready"]);
      assert.include(wakes[0]?.text ?? "", `threadId "${startedThere}"`);
      expect(yield* readBox(next.sql, "box-req-1")).toMatchObject({
        state: "ready",
        thread_id: startedThere,
      });
      assert.isTrue(isManagedBox(boxEnv));
      assert.notInclude(instabox.ops(), "remove");
      managedBoxes.clear();
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a launch the box never took is reported once, and its box deleted", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, wakes } = yield* harness(instabox.client, { repliesLost: 99 });
    const launching = yield* controller.launch(request()).pipe(Effect.forkChild);
    yield* SlowClock.adjust("2 minutes");
    yield* Fiber.join(launching);
    yield* controller.retryCleanups();
    expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:box-req-1:failed"]);
    assert.include(wakes[0]?.text ?? "", "did not confirm the start in 5 tries");
    assert.include(instabox.ops(), "remove");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "while the box cannot say whether the thread started, it is neither failed nor gone",
  () =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      let threads: string | null = null;
      const { controller, wakes } = yield* harness(
        listingThreads(instabox, () => threads),
        { repliesLost: 99 },
      );
      const launching = yield* controller.launch(request()).pipe(Effect.forkChild);
      yield* SlowClock.adjust("2 minutes");
      yield* Fiber.join(launching);
      expect(wakes.map((wake) => wake.outcome)).toEqual(["unknown"]);
      const again = yield* controller.launch(request());
      assert.include(again.message, "Do not start the work again");
      assert.notInclude(again.message, "failed");
      threads = idleThread;
      yield* SlowClock.adjust("30 minutes");
      yield* controller.retryCleanups();
      expect(wakes.map((wake) => wake.key)).toEqual([
        "nuko-box:box-req-1:unknown",
        "nuko-box:box-req-1:ready",
      ]);
      assert.notInclude(instabox.ops(), "remove");
      managedBoxes.clear();
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a thread that appears while its box is being closed keeps the box, open again", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, wakes } = yield* harness(
      listingThreads(instabox, () => (instabox.ops().includes("close") ? idleThread : "")),
      { repliesLost: 99 },
    );
    const launching = yield* controller.launch(request()).pipe(Effect.forkChild);
    yield* SlowClock.adjust("2 minutes");
    yield* Fiber.join(launching);
    expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:box-req-1:ready"]);
    expect(instabox.ops().slice(-2)).toEqual(["close", "open"]);
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box task a restart left unrecorded goes on as a thread its parent hears of", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, wakes } = yield* harness(listingThreads(instabox, () => idleThread));
    yield* cutShortDelegate(instabox, sql);
    yield* updateBox(sql, "cut", { environment_id: boxEnv, box_url: "https://box.example" });
    yield* controller.sweep();
    expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:cut:ready"]);
    assert.include(wakes[0]?.text ?? "", startedThere);
    const box = yield* readBox(sql, "cut");
    expect(yield* workerLaunchClaims(sql).pending).toMatchObject([
      {
        bot_thread_id: caller,
        environment_id: boxEnv,
        thread_id: startedThere,
        run_id: "first-run",
        title: box?.box_name,
        launch_owner_run: null,
      },
    ]);
    expect(box).toMatchObject({
      state: "ready",
      kind: "launch",
      parent_thread_id: null,
      thread_id: startedThere,
    });
    assert.notInclude(instabox.ops(), "remove");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a kept nested box is told to the caller here, not only to its parent box", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, wakes } = yield* harness(gitAnswering(instabox, () => dirtyCheck));
    const made = yield* instabox.client.create({
      name: "nuko-box-n9",
      snapshot: "nuko-worker",
      idempotencyKey: "box-nested-9",
      autoSuspend: "10m",
      metadata: { "nuko-request": "box-nested-9", "managed-by": "nuko", "owner-env": owner },
    });
    yield* insertBox(sql, {
      id: "box-nested-9",
      box_name: "nuko-box-n9",
      size: 4,
      owner_environment: owner,
      caller_thread_id: caller,
      kind: "nested",
      parent_thread_id: "thread-on-parent",
      parent_environment_id: "parent-env",
      depth: 2,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "2026-12-09T00:00:00.000Z",
    });
    yield* sql`UPDATE nuko_boxes SET box_id = ${made.id}, step = 'attach' WHERE id = 'box-nested-9'`;
    yield* controller.sweep();
    assert.notInclude(instabox.ops(), "remove");
    expect(wakes.map((wake) => wake.key)).toEqual(["nuko-box:box-nested-9:failed"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested box kept for its work is probed every 30 minutes, and deleted once saved", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let check = dirtyCheck;
    let checks = 0;
    const { controller, wakes } = yield* harness(
      gitAnswering(instabox, () => {
        checks++;
        return check;
      }),
    );
    yield* controller.nested({
      parent: parentRow(1),
      id: "box-nested-8",
      threadId: "thread-on-parent",
      boxName: "nuko-box-n8",
      size: 4,
      repository: null,
    });
    yield* controller.retireNested("box-nested-8");
    // The reader's next pass, a minute later, leaves it alone: probing would keep it awake.
    yield* SlowClock.adjust("1 minute");
    yield* controller.retireNested("box-nested-8");
    assert.equal(checks, 1);
    assert.notInclude(instabox.ops(), "remove");
    check = cleanCheck;
    yield* SlowClock.adjust("29 minutes");
    yield* controller.retireNested("box-nested-8");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
    expect(wakes.filter((wake) => wake.key === "nuko-box:box-nested-8:kept")).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a file saved after the first git look, before the box closed, keeps the box", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let closed = false;
    const client: InstaboxClientShape = {
      ...instabox.client,
      ssh: fakeSsh((id, command, timeoutMs) => {
        if (command === closeBoxCommand) closed = true;
        if (command === openBoxCommand) closed = false;
        return command.includes("@@DONE")
          ? closed
            ? dirtyCheck
            : cleanCheck
          : instabox.client.ssh(id, loginShell(command), timeoutMs);
      }),
    };
    const { controller, sql } = yield* harness(client);
    yield* cutShortDelegate(instabox, sql);
    yield* controller.sweep();
    assert.notInclude(instabox.ops(), "remove");
    expect(instabox.ops().filter((op) => op === "close" || op === "open")).toEqual([
      "close",
      "open",
    ]);
    assert.include((yield* readBox(sql, "cut"))?.last_error ?? "", "kept: deleting it would lose");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a failed removal is not tried again before the guard checks git again", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    let check = cleanCheck;
    let attempts = 0;
    const client: InstaboxClientShape = {
      ...gitAnswering(instabox, () => check),
      // The first removal fails, and meanwhile a file is saved there.
      remove: (id) =>
        Effect.suspend(() => {
          attempts++;
          if (attempts > 1) return instabox.client.remove(id);
          check = dirtyCheck;
          return Effect.fail(new InstaboxError({ op: "rm", message: "busy" }));
        }),
    };
    const { controller, sql } = yield* harness(client);
    yield* cutShortDelegate(instabox, sql);
    yield* controller.sweep();
    assert.equal(attempts, 1);
    assert.include((yield* readBox(sql, "cut"))?.last_error ?? "", "kept: deleting it would lose");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "two cleanups of one box run one after the other, the second seeing the first's end",
  () =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const gate = yield* Deferred.make<void>();
      let removes = 0;
      const client: InstaboxClientShape = {
        ...instabox.client,
        // The first removal is still in flight when the second cleanup starts.
        remove: (id) =>
          Effect.suspend(() => {
            removes++;
            return removes === 1
              ? Deferred.await(gate).pipe(Effect.andThen(instabox.client.remove(id)))
              : instabox.client.remove(id);
          }),
      };
      const { controller, sql } = yield* harness(client);
      yield* cutShortDelegate(instabox, sql);
      yield* sql`UPDATE nuko_boxes SET state = 'failed' WHERE id = 'cut'`;
      const both = yield* Effect.all([controller.retryCleanups(), controller.retryCleanups()], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      for (let turn = 0; turn < 200; turn++) yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(both);
      assert.equal(removes, 1);
      assert.isNotNull((yield* readBox(sql, "cut"))?.ended_at ?? null);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("names a clone folder that could leave the request's folder `project`", () => {
  assert.equal(cloneFolder("https://github.com/acme/nuko.git"), "nuko");
  for (const url of ["https://github.com/acme/.", "https://github.com/acme/..", "git@h:a/..git"])
    assert.equal(cloneFolder(url), "project", url);
  assert.equal(cloneFolder("https://github.com/acme/.github"), ".github");
});

it.effect("the sweep retries a delete that failed, and restore marks ready boxes as managed", () =>
  Effect.gen(function* () {
    let removeFails = true;
    const instabox = fakeInstabox();
    const removes: Array<string> = [];
    const client: InstaboxClientShape = {
      ...instabox.client,
      remove: (id) =>
        Effect.suspend(() => {
          removes.push(id);
          return removeFails
            ? Effect.fail(new InstaboxError({ op: "rm", message: "busy" }))
            : Effect.void;
        }),
    };
    const { controller, sql } = yield* harness(client, { launchFails: true });
    yield* controller.launch(request());
    const kept = yield* readBox(sql, "box-req-1");
    assert.isNull(kept?.ended_at ?? null);
    removeFails = false;
    yield* controller.sweep();
    assert.isNotNull((yield* readBox(sql, "box-req-1"))?.ended_at ?? null);

    const db = yield* SqlClient.SqlClient;
    yield* db`UPDATE nuko_boxes SET state = 'ready', environment_id = 'env-r', box_url = 'https://r.example' WHERE id = 'box-req-1'`;
    yield* controller.restore();
    assert.isTrue(isManagedBox("env-r"));
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("link failures are retried, then the box is deleted", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const sql = yield* boxStore;
    let attempts = 0;
    const controller = yield* makeBoxController({
      sql,
      instabox: instabox.client,
      ownerEnvironmentId: owner,
      ownerLabel: "test",
      links: {
        link: () =>
          Effect.suspend(() => {
            attempts++;
            return Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: "code pairing-code-123456 refused",
              }),
            );
          }),
        unlink: () => Effect.void,
      },
      forward: (() => Effect.die("not reached")) as never,
      registerProject: () => Effect.die("not reached"),
      answersAs: () => Effect.succeed(boxEnv),
      wake: () => Effect.void,
      followEnd: () => Effect.void,
      fork: (effect) => effect,
      limits: Effect.succeed({ spendStopUsd: 5, maxLiveBoxes: MAX_LIVE_BOXES }),
      identify: () => Effect.void,
      deliver: () => Effect.succeed(true),
      attach: () => Effect.void,
    });
    const fiber = yield* controller.launch(request()).pipe(Effect.forkChild);
    // Two 5-second pauses between the three attempts; extra time moves nothing else.
    for (let step = 0; step < 4; step++) yield* SlowClock.adjust("5 seconds");
    yield* Fiber.join(fiber);
    assert.equal(attempts, 3);
    const row = yield* readBox(sql, "box-req-1");
    assert.equal(row?.step, "link");
    assert.notInclude(row?.last_error ?? "", "pairing-code-123456");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts creates still in flight, and a same-key retry replays instead of failing", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ workers: MAX_LIVE_BOXES - 1 });
    // Provisioning never starts, so the first box is still in flight and not listed.
    const { controller } = yield* harness(instabox.client, { fork: () => Effect.void });
    const [first, again] = yield* Effect.all(
      [controller.launch(request()), controller.launch(request())],
      {
        concurrency: "unbounded",
      },
    );
    assert.equal(again.box, first.box);
    const refused = yield* Effect.flip(controller.launch(request({ requestId: "box-req-2" })));
    assert.include(refused.message, `limit ${MAX_LIVE_BOXES}`);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a failed lookup during cleanup stays open and is not reported as deleted", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ lookupFails: true });
    const { controller, sql, wakes } = yield* harness(instabox.client);
    yield* insertBox(sql, {
      id: "cut",
      box_name: "cut-short",
      size: 4,
      owner_environment: owner,
      caller_thread_id: caller,
      parent_thread_id: null,
      depth: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "2026-12-09T00:00:00.000Z",
    });
    yield* controller.sweep();
    assert.isNull((yield* readBox(sql, "cut"))?.ended_at ?? null);
    assert.notInclude(wakes[0]?.text ?? "", "was deleted");
    assert.include(wakes[0]?.text ?? "", "could not look for the box");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a recovered box is deleted only when this server made it for that request", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql } = yield* harness(instabox.client);
    yield* instabox.client.create({
      name: "someone-elses",
      snapshot: "nuko-worker",
      idempotencyKey: "x",
      autoSuspend: "10m",
      metadata: { "nuko-request": "cut", "managed-by": "nuko", "owner-env": "another-env" },
    });
    yield* insertBox(sql, {
      id: "cut",
      box_name: "cut-short",
      size: 4,
      owner_environment: owner,
      caller_thread_id: caller,
      parent_thread_id: null,
      depth: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "2026-12-09T00:00:00.000Z",
    });
    yield* controller.sweep();
    assert.notInclude(instabox.ops(), "remove");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a box deleted by hand stops counting toward the day's spend", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql } = yield* harness(instabox.client);
    yield* insertBox(sql, {
      id: "gone",
      box_name: "gone",
      size: 8,
      owner_environment: owner,
      caller_thread_id: caller,
      parent_thread_id: null,
      depth: 1,
      expires_at: "2099-01-01T00:00:00.000Z",
      created_at: "1970-01-01T00:00:00.000Z",
    });
    yield* sql`UPDATE nuko_boxes SET box_id = 'm_gone', state = 'ready' WHERE id = 'gone'`;
    yield* controller.launch(request());
    const row = yield* readBox(sql, "gone");
    assert.isNotNull(row?.ended_at ?? null);
    assert.equal(row?.state, "ready", "the lifetime closes its card, then marks it deleted");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("counts a listed create once, and a worktree request clones the default branch", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ workers: MAX_LIVE_BOXES - 2 });
    const { controller, sql } = yield* harness(instabox.client, { fork: () => Effect.void });
    yield* controller.launch(request());
    // instabox already lists the first box, whose create has not answered here yet.
    yield* instabox.client.create({
      name: "listed",
      snapshot: "nuko-worker",
      idempotencyKey: "box-req-1",
      autoSuspend: "10m",
      metadata: { role: "nuko-worker", "owner-env": owner, "nuko-request": "box-req-1" },
    });
    yield* controller.launch(request({ requestId: "box-req-2" }));
    assert.equal((yield* readBox(sql, "box-req-2"))?.state, "creating");

    const cloning = fakeInstabox();
    const { controller: worktree } = yield* harness(cloning.client);
    yield* worktree.launch(
      request({
        requestId: "box-req-3",
        repository: {
          remoteUrl: "https://github.com/acme/app.git",
          title: "app",
          branch: "feature/x",
        },
        params: {
          title: "Box work",
          message: "Go.",
          workspaceStrategy: { type: "worktree", baseRef: "origin/main", branch: "feature/x" },
        },
      }),
    );
    assert.notInclude(String(cloning.calls.find((call) => call.op === "clone")?.args), "--branch");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a create that turns ready while the org is listed still takes its slot", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ workers: MAX_LIVE_BOXES - 1 });
    const { controller, sql } = yield* harness(instabox.client, { fork: () => Effect.void });
    yield* controller.launch(request());
    // The listing misses the first box, which becomes ready before the count is taken.
    const listing: InstaboxClientShape = {
      ...instabox.client,
      list: (meta) =>
        instabox.client
          .list(meta)
          .pipe(
            Effect.tap(() =>
              meta.role === "nuko-worker"
                ? sql`UPDATE nuko_boxes SET state = 'ready', box_id = 'm_late' WHERE id = 'box-req-1'`.pipe(
                    Effect.orDie,
                  )
                : Effect.void,
            ),
          ),
    };
    const racing = yield* harness(listing, { fork: () => Effect.void });
    const refused = yield* Effect.flip(
      racing.controller.launch(request({ requestId: "box-req-2" })),
    );
    assert.include(refused.message, `limit ${MAX_LIVE_BOXES}`);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a create that fails while the org is listed frees its slot", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ workers: MAX_LIVE_BOXES - 1 });
    const { controller, sql } = yield* harness(instabox.client, { fork: () => Effect.void });
    yield* controller.launch(request());
    const listing: InstaboxClientShape = {
      ...instabox.client,
      list: (meta) =>
        instabox.client
          .list(meta)
          .pipe(
            Effect.tap(() =>
              meta.role === "nuko-worker"
                ? sql`UPDATE nuko_boxes SET state = 'failed', ended_at = '2026-12-09T00:00:00.000Z' WHERE id = 'box-req-1'`.pipe(
                    Effect.orDie,
                  )
                : Effect.void,
            ),
          ),
    };
    const racing = yield* harness(listing, { fork: () => Effect.void });
    const pending = yield* racing.controller.launch(request({ requestId: "box-req-2" }));
    assert.equal(pending.status, "provisioning");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a failed create keeps its slot until its box is confirmed gone", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ workers: MAX_LIVE_BOXES - 1 });
    const { controller, sql } = yield* harness(instabox.client, { fork: () => Effect.void });
    yield* controller.launch(request());
    // The listing misses the first box, whose provisioning fails but whose delete is still pending.
    const listing: InstaboxClientShape = {
      ...instabox.client,
      list: (meta) =>
        instabox.client
          .list(meta)
          .pipe(
            Effect.tap(() =>
              meta.role === "nuko-worker"
                ? sql`UPDATE nuko_boxes SET state = 'failed', box_id = 'm_late' WHERE id = 'box-req-1'`.pipe(
                    Effect.orDie,
                  )
                : Effect.void,
            ),
          ),
    };
    const racing = yield* harness(listing, { fork: () => Effect.void });
    const refused = yield* Effect.flip(
      racing.controller.launch(request({ requestId: "box-req-2" })),
    );
    assert.include(refused.message, `limit ${MAX_LIVE_BOXES}`);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a request that failed before admission holds its slot until its box is gone", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox({ workers: MAX_LIVE_BOXES - 1 });
    const { controller, sql } = yield* harness(instabox.client, { fork: () => Effect.void });
    yield* controller.launch(request());
    yield* sql`UPDATE nuko_boxes SET state = 'failed', box_id = 'm_unlisted' WHERE id = 'box-req-1'`;
    const refused = yield* Effect.flip(controller.launch(request({ requestId: "box-req-2" })));
    assert.include(refused.message, `limit ${MAX_LIVE_BOXES}`);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const repository = {
  remoteUrl: "https://github.com/acme/app",
  title: "app",
  branch: "feature/x",
};

const delegateRequest = (overrides: Record<string, unknown> = {}) => ({
  scope: scope as never,
  callerThreadId: caller,
  size: 4 as const,
  repository,
  input: { task: "Answer with OK." },
  requestId: "box-del-1",
  switchSize: 8,
  ...overrides,
});

it.effect("a delegate box links, learns it is a box, gets the caller's branch, then delivers", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, links, identified, delivered, prepared, forwarded } = yield* harness(
      instabox.client,
    );
    const pending = yield* controller.delegate(delegateRequest());
    assert.equal(pending.status, "provisioning");
    assert.include(pending.message, "woken when the task starts there");
    expect(links).toEqual([`https://box.example full-access ${boxEnv}`]);
    expect(identified).toEqual([
      { environmentId: boxEnv, box: pending.box, depth: 1, switchSize: 8 },
    ]);
    const clone = loginScript(instabox.calls.find((call) => call.op === "clone")?.args);
    assert.include(clone, "--branch 'feature/x'");
    assert.equal(prepared[0]?.params.title, "app");
    // Delegation starts the task; nothing is launched by the controller itself.
    expect(forwarded).toEqual([]);
    // Still `creating` while the task starts, so a restart then leaves it to the start sweep.
    expect(delivered).toEqual([
      {
        requestId: "box-del-1",
        environmentId: boxEnv,
        projectId: "box-project",
        boxName: pending.box,
        stateDuringDelivery: "creating",
      },
    ]);
    const row = yield* readBox(sql, "box-del-1");
    assert.equal(row?.kind, "delegate");
    assert.equal(row?.parent_thread_id, caller);
    assert.equal(row?.state, "ready");
    managedBoxes.clear();
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const parentRow = (depth: number) =>
  ({
    id: "box-parent",
    box_id: "m_parent",
    box_name: "nuko-box-parent",
    size: 4,
    owner_environment: owner,
    caller_thread_id: caller,
    kind: "launch",
    parent_thread_id: null,
    parent_environment_id: null,
    depth,
    switch_size: null,
    environment_id: "parent-env",
    box_url: "https://parent.example",
    thread_id: "parent-thread",
    state: "ready",
    step: "running",
    last_error: null,
    expires_at: "2099-01-01T00:00:00.000Z",
    created_at: "2026-12-09T00:00:00.000Z",
    ready_at: null,
    ended_at: null,
  }) as const;

it.effect("a nested box is made, not linked here, and handed to its parent box with the code", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, links, attached } = yield* harness(instabox.client);
    yield* controller.nested({
      parent: parentRow(1),
      id: "box-nested-1",
      threadId: "thread-on-parent",
      boxName: "nuko-box-1209-1500-ed1a",
      size: 2,
      repository,
    });
    expect(links).toEqual([]);
    assert.equal(attached.length, 1);
    assert.equal(attached[0]?.parentEnvironmentId, "parent-env");
    assert.equal(attached[0]?.pairingCode, "pairing-code-123456");
    // The code travels apart from the arguments.
    assert.notInclude(JSON.stringify(attached[0]?.input), "pairing-code-123456");
    expect(attached[0]?.input).toMatchObject({
      requestId: "box-nested-1",
      environmentId: boxEnv,
      url: "https://box.example",
      title: "app",
    });
    assert.isTrue(String(attached[0]?.input.workspaceRoot).endsWith("/box-nested-1/app"));
    const create = instabox.calls.find((call) => call.op === "create")?.args as {
      metadata: Record<string, string>;
    };
    expect(create.metadata).toMatchObject({
      thread: "thread-on-parent",
      "parent-env": "parent-env",
    });
    expect(instabox.calls.filter((call) => call.op === "resize")).toHaveLength(1);
    const row = yield* readBox(sql, "box-nested-1");
    assert.equal(row?.kind, "nested");
    assert.equal(row?.depth, 2);
    assert.equal(row?.parent_thread_id, "thread-on-parent");
    assert.equal(row?.parent_environment_id, "parent-env");
    assert.equal(row?.box_name, "nuko-box-1209-1500-ed1a");
    assert.equal(row?.state, "ready");
    assert.isFalse(isManagedBox(boxEnv));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested request past the depth limit makes nothing and tells the parent box", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, attached } = yield* harness(instabox.client);
    yield* controller.nested({
      parent: parentRow(2),
      id: "box-nested-deep",
      threadId: "thread-on-parent",
      boxName: "nuko-box-deep",
      size: 4,
      repository: null,
    });
    expect(instabox.ops()).not.toContain("create");
    assert.equal(attached.length, 1);
    assert.include(String(attached[0]?.input.failed), "2 levels deep");
    assert.isNull(attached[0]?.pairingCode ?? null);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested box its parent could not use is deleted without unlinking anything here", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { controller, sql, unlinks, attached } = yield* harness(instabox.client);
    yield* controller.nested({
      parent: parentRow(1),
      id: "box-nested-2",
      threadId: "thread-on-parent",
      boxName: "nuko-box-n2",
      size: 4,
      repository: null,
    });
    yield* controller.failNested("box-nested-2", 'step "link": refused');
    const row = yield* readBox(sql, "box-nested-2");
    assert.equal(row?.state, "failed");
    assert.isNotNull(row?.ended_at ?? null);
    expect(unlinks).toEqual([]);
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
    // The parent box hears the failure (it ignores one it reported itself).
    assert.include(String(attached.at(-1)?.input.failed), "refused");
    // Running it again changes nothing.
    yield* controller.failNested("box-nested-2", "again");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested box with unsaved work is kept when its parent goes, and its caller told", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const dirty: InstaboxClientShape = {
      ...instabox.client,
      ssh: fakeSsh((id, command, timeoutMs) =>
        command === boxThreadsCommand
          ? Effect.succeed({ exitCode: 0, stdout: "@@THREADSDONE\n" })
          : command.includes("@@DONE")
            ? Effect.succeed({
                exitCode: 0,
                stdout: "@@REPO /data/home/work/x/app\nS /w: M a.ts\n@@DONE\n",
              })
            : instabox.client.ssh(id, loginShell(command), timeoutMs),
      ),
    };
    const { controller, sql, wakes } = yield* harness(dirty);
    yield* controller.nested({
      parent: parentRow(1),
      id: "box-nested-3",
      threadId: "thread-on-parent",
      boxName: "nuko-box-n3",
      size: 4,
      repository: null,
    });
    yield* controller.retireNested("box-nested-3");
    const row = yield* readBox(sql, "box-nested-3");
    assert.equal(row?.state, "ready");
    assert.include(row?.last_error ?? "", "kept: ");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(0);
    assert.include(wakes.at(-1)?.text ?? "", "was kept");
    // Told once: a second pass changes nothing.
    yield* controller.retireNested("box-nested-3");
    expect(wakes.filter((wake) => wake.text.includes("was kept"))).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a clean nested box is deleted when its parent goes, once nothing runs there", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const threads = { busy: 0, open: 0 };
    const clean: InstaboxClientShape = {
      ...instabox.client,
      ssh: fakeSsh((id, command, timeoutMs) =>
        command === boxThreadsCommand
          ? Effect.succeed({
              exitCode: 0,
              stdout: `@@THREAD\tother-thread\t2026-12-09T20:00:00Z\t${threads.busy}\t${threads.open}\n@@THREADSDONE\n`,
            })
          : command.includes("@@DONE")
            ? Effect.succeed({ exitCode: 0, stdout: "@@REPO /data/home/work/x/app\n@@DONE\n" })
            : command === closeBoxCommand
              ? Effect.succeed({ exitCode: 0, stdout: "@@CLOSED\n" })
              : command === openBoxCommand
                ? Effect.succeed({ exitCode: 0, stdout: "@@OPENED\n" })
                : instabox.client.ssh(id, loginShell(command), timeoutMs),
      ),
    };
    const { controller, sql } = yield* harness(clean);
    yield* controller.nested({
      parent: parentRow(1),
      id: "box-nested-4",
      threadId: "thread-on-parent",
      boxName: "nuko-box-n4",
      size: 4,
      repository: null,
    });
    yield* updateBox(sql, "box-nested-4", { thread_id: "child-thread" });
    // Another thread runs there, then sits idle and open: git is clean, but the box waits.
    threads.busy = 1;
    yield* controller.retireNested("box-nested-4");
    assert.equal((yield* readBox(sql, "box-nested-4"))?.state, "ready");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(0);
    Object.assign(threads, { busy: 0, open: 1 });
    yield* SlowClock.adjust("30 minutes");
    yield* controller.retireNested("box-nested-4");
    assert.equal((yield* readBox(sql, "box-nested-4"))?.state, "ready");
    threads.open = 0;
    yield* SlowClock.adjust("30 minutes");
    yield* controller.retireNested("box-nested-4");
    assert.equal((yield* readBox(sql, "box-nested-4"))?.state, "deleted");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a nested box stays when a side chat starts between its parent-gone checks", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const box = { lists: 0, open: true, opened: 0 };
    const racing: InstaboxClientShape = {
      ...instabox.client,
      ssh: fakeSsh((id, command, timeoutMs) =>
        command === boxThreadsCommand
          ? Effect.sync(() => {
              box.lists += 1;
              // A paired client starts a side chat after the first look.
              const side = box.lists > 1 ? "@@THREAD\tside-chat\t2026-12-09T20:05:00Z\t1\n" : "";
              return { exitCode: 0, stdout: `${side}@@THREADSDONE\n` };
            })
          : command.includes("@@DONE")
            ? Effect.succeed({ exitCode: 0, stdout: "@@REPO /data/home/work/x/app\n@@DONE\n" })
            : command === closeBoxCommand
              ? Effect.sync(() => {
                  box.open = false;
                  return { exitCode: 0, stdout: "@@CLOSED\n" };
                })
              : command === openBoxCommand
                ? Effect.sync(() => {
                    box.open = true;
                    box.opened += 1;
                    return { exitCode: 0, stdout: "@@OPENED\n" };
                  })
                : instabox.client.ssh(id, loginShell(command), timeoutMs),
      ),
    };
    const { controller, sql } = yield* harness(racing);
    yield* controller.nested({
      parent: parentRow(1),
      id: "box-nested-5",
      threadId: "thread-on-parent",
      boxName: "nuko-box-n5",
      size: 4,
      repository: null,
    });
    yield* controller.retireNested("box-nested-5");
    assert.equal((yield* readBox(sql, "box-nested-5"))?.state, "ready");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(0);
    assert.isTrue(box.open);
    assert.equal(box.opened, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const nestedBoxWithFront = (instabox: ReturnType<typeof fakeInstabox>, removeFails: boolean) => {
  const front = { open: true, opened: 0 };
  const client: InstaboxClientShape = {
    ...instabox.client,
    ssh: fakeSsh((id, command, timeoutMs) =>
      command === boxThreadsCommand
        ? Effect.succeed({ exitCode: 0, stdout: "@@THREADSDONE\n" })
        : command.includes("@@DONE")
          ? Effect.succeed({ exitCode: 0, stdout: "@@REPO /data/home/work/x/app\n@@DONE\n" })
          : command === closeBoxCommand
            ? Effect.sync(() => {
                front.open = false;
                return { exitCode: 0, stdout: "@@CLOSED\n" };
              })
            : command === openBoxCommand
              ? Effect.sync(() => {
                  front.open = true;
                  front.opened += 1;
                  return { exitCode: 0, stdout: "@@OPENED\n" };
                })
              : instabox.client.ssh(id, loginShell(command), timeoutMs),
    ),
    remove: (id) =>
      removeFails
        ? Effect.fail(new InstaboxError({ op: "rm", message: "busy" }))
        : instabox.client.remove(id),
  };
  return { client, front };
};

it.effect("a nested box Alex chose to keep stays when its parent goes", () =>
  Effect.gen(function* () {
    const instabox = fakeInstabox();
    const { client, front } = nestedBoxWithFront(instabox, false);
    const { controller, sql } = yield* harness(client);
    yield* controller.nested({
      parent: parentRow(1),
      id: "box-nested-6",
      threadId: "thread-on-parent",
      boxName: "nuko-box-n6",
      size: 4,
      repository: null,
    });
    yield* ensureLifetimeTables(sql);
    yield* updateLifetime(sql, "box-nested-6", { kept_by_owner: 1 });
    yield* controller.retireNested("box-nested-6");
    assert.equal((yield* readBox(sql, "box-nested-6"))?.state, "ready");
    expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(0);
    assert.isTrue(front.open);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a nested box past its delete checkpoint stays closed when the fallback's removal fails",
  () =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const { client, front } = nestedBoxWithFront(instabox, true);
      const { controller, sql } = yield* harness(client);
      yield* controller.nested({
        parent: parentRow(1),
        id: "box-nested-7",
        threadId: "thread-on-parent",
        boxName: "nuko-box-n7",
        size: 4,
        repository: null,
      });
      yield* ensureLifetimeTables(sql);
      yield* updateLifetime(sql, "box-nested-7", {
        delete_reason: "task-ended",
        archive_path: "/tmp/archive.json",
      });
      yield* controller.retireNested("box-nested-7");
      assert.notEqual((yield* readBox(sql, "box-nested-7"))?.state, "deleted");
      assert.isFalse(front.open);
      assert.equal(front.opened, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a nested box past its delete checkpoint that restarted with a running chat stays, closed",
  () =>
    Effect.gen(function* () {
      const instabox = fakeInstabox();
      const { client: base, front } = nestedBoxWithFront(instabox, false);
      const client: InstaboxClientShape = {
        ...base,
        ssh: fakeSsh((id, command, timeoutMs) =>
          command === boxThreadsCommand
            ? Effect.succeed({
                exitCode: 0,
                stdout: "@@THREAD\tside-chat\t2026-12-09T21:00:00Z\t1\n@@THREADSDONE\n",
              })
            : base.ssh(id, loginShell(command), timeoutMs),
        ),
      };
      const { controller, sql } = yield* harness(client);
      yield* controller.nested({
        parent: parentRow(1),
        id: "box-nested-8",
        threadId: "thread-on-parent",
        boxName: "nuko-box-n8",
        size: 4,
        repository: null,
      });
      yield* ensureLifetimeTables(sql);
      yield* updateLifetime(sql, "box-nested-8", {
        delete_reason: "task-ended",
        archive_path: "/tmp/archive.json",
      });
      yield* controller.retireNested("box-nested-8");
      assert.equal((yield* readBox(sql, "box-nested-8"))?.state, "ready");
      expect(instabox.calls.filter((call) => call.op === "remove")).toHaveLength(0);
      assert.isFalse(front.open);
      assert.equal(front.opened, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
