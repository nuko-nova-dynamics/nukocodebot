import * as SlowClock from "../../../testkit/slowClock.ts";
// oxlint-disable effecttsgo/node-builtin-import -- A throwaway git checkout stands in for the project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { transportFailure } from "../../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import type { BoxDelegateRequest } from "./controller.ts";
import { makeDeliver, nukoBoxDelegate } from "./delegate.ts";
import { OriginBranchTip } from "./repository.ts";
import { readRequest, requestStore } from "./requests.ts";
import { type BoxRuntime, setBoxRuntime } from "./runtime.ts";
import { nukoInheritBoxSwitch } from "./service.ts";
import { readSwitch, switchStore, writeSelf, writeSwitch } from "./switches.ts";

const thread = ThreadId.make("parent-thread");
const scope = {
  environmentId: EnvironmentId.make("owner-env"),
  requestNamespace: "ns",
  thread: { threadId: thread, providerInstanceId: "claude", providerSessionId: "s1" },
  client: undefined,
} as unknown as McpInvocationScope;

/** Origin's branch tip as this checkout last fetched it: no network in tests. */
const localOriginTip = (checkout: string, branch: string) =>
  Effect.sync(() =>
    NodeChildProcess.execFileSync("git", [
      "-C",
      checkout,
      "rev-parse",
      `refs/remotes/origin/${branch}`,
    ])
      .toString()
      .trim(),
  );

/** A checkout whose branch tracks origin/main, with nothing unpushed. */
const publishedCheckout = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-box-delegate-"));
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "one",
  );
  git("remote", "add", "origin", "https://github.com/acme/app.git");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("config", "branch.main.remote", "origin");
  git("config", "branch.main.merge", "refs/heads/main");
  return {
    dir,
    commit: () =>
      git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "two",
      ),
  };
};

/** A runtime whose project is a published checkout (an HTTPS origin), recording box delegations. */
const fakeRuntime = Effect.fn(function* (root: string = publishedCheckout().dir) {
  const sql = yield* switchStore;
  yield* requestStore;
  const delegated: Array<BoxDelegateRequest> = [];
  const runtime = {
    sql,
    environmentId: EnvironmentId.make("owner-env"),
    linksEnabled: Effect.succeed(true),
    callerThread: () =>
      Effect.succeed({ projectId: ProjectId.make("project-1"), worktreePath: null }),
    projectRoot: () => Effect.succeed({ root, title: "app" }),
    parentOf: () => Effect.succeed(null),
    requestIdFor: (_namespace: string, clientRequestId: string | undefined) =>
      Effect.succeed(`box-${clientRequestId ?? "fresh"}`),
    requestScopes: new Map(),
    controller: {
      delegate: (request: BoxDelegateRequest) =>
        Effect.sync(() => {
          delegated.push(request);
          return {
            status: "provisioning" as const,
            box: "nuko-box-x",
            requestId: request.requestId,
            message: "making",
          };
        }),
    },
  } as unknown as BoxRuntime;
  setBoxRuntime(runtime);
  return { sql, delegated };
});

const switchOn = (sql: Parameters<typeof writeSwitch>[0], size: number) =>
  writeSwitch(sql, {
    scope: "thread",
    id: thread,
    on: true,
    size,
    setBy: "test",
    setAt: "2026-12-09T20:00:00Z",
  });

it.effect("the switch gives a delegation a box; box: false and a linked target skip it", () =>
  Effect.gen(function* () {
    const { sql, delegated } = yield* fakeRuntime();
    assert.isUndefined(yield* nukoBoxDelegate(scope, { task: "do it" }));
    yield* switchOn(sql, 8);
    const pending = yield* nukoBoxDelegate(scope, { task: "do it", clientRequestId: "a" });
    assert.equal(pending?.status, "provisioning");
    assert.equal(delegated[0]?.size, 8);
    assert.equal(delegated[0]?.switchSize, 8);
    assert.equal(delegated[0]?.repository.title, "app");
    assert.equal(delegated[0]?.repository.branch, "main");
    // The child gets the task without box or isolation: the box is its isolation.
    assert.deepEqual(delegated[0]?.input, { task: "do it", clientRequestId: "a" });
    assert.isUndefined(yield* nukoBoxDelegate(scope, { task: "here", target: { box: false } }));
    assert.isUndefined(
      yield* nukoBoxDelegate(scope, {
        task: "there",
        target: { environmentId: EnvironmentId.make("vps") },
      }),
    );
    expect(delegated).toHaveLength(1);
    const refused = yield* Effect.flip(
      nukoBoxDelegate(scope, {
        task: "both",
        target: { environmentId: EnvironmentId.make("vps"), box: true },
      }),
    );
    assert.include(refused.message, "omit target.environmentId");
    setBoxRuntime(undefined);
  }).pipe(
    Effect.provideService(OriginBranchTip, localOriginTip),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("on a box, a box child waits in the box's ledger for its owner", () =>
  Effect.gen(function* () {
    const { sql, delegated } = yield* fakeRuntime();
    yield* writeSelf(sql, {
      box_name: "nuko-box-a",
      owner_environment: "owner",
      depth: 1,
      switch_size: null,
      set_at: "2026-12-09T20:00:00Z",
    });
    const pending = yield* nukoBoxDelegate(scope, {
      task: "nested work",
      target: { box: { size: 2 } },
      clientRequestId: "n1",
    });
    assert.equal(pending?.requestId, "box-n1");
    assert.include(pending?.message ?? "", "owner");
    expect(delegated).toHaveLength(0);
    const row = yield* readRequest(sql, "box-n1");
    assert.equal(row?.state, "pending");
    assert.equal(row?.size, 2);
    assert.equal(row?.thread_id, thread);
    assert.notInclude(row?.input_json ?? "", '"box"');
    setBoxRuntime(undefined);
  }).pipe(
    Effect.provideService(OriginBranchTip, localOriginTip),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect(
  "at the deepest level a box, asked or switched, is refused; box: false runs it there",
  () =>
    Effect.gen(function* () {
      const { sql } = yield* fakeRuntime();
      yield* writeSelf(sql, {
        box_name: "nuko-box-b",
        owner_environment: "box-a",
        depth: 2,
        switch_size: 4,
        set_at: "2026-12-09T20:00:00Z",
      });
      const switched = yield* Effect.flip(nukoBoxDelegate(scope, { task: "switched child" }));
      assert.include(switched.message, "instabox switch is on");
      assert.include(switched.message, "target.box: false");
      const refused = yield* Effect.flip(
        nukoBoxDelegate(scope, { task: "deeper", target: { box: true } }),
      );
      assert.include(refused.message, "2 levels deep");
      assert.isUndefined(yield* nukoBoxDelegate(scope, { task: "here", target: { box: false } }));
      setBoxRuntime(undefined);
    }).pipe(
      Effect.provideService(OriginBranchTip, localOriginTip),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
);

it.effect("a branch with commits origin lacks is refused: the box would run other code", () =>
  Effect.gen(function* () {
    const checkout = publishedCheckout();
    checkout.commit();
    yield* fakeRuntime(checkout.dir);
    const refused = yield* Effect.flip(
      nukoBoxDelegate(scope, { task: "do it", target: { box: true } }),
    );
    assert.include(refused.message, "Push the branch first");
    setBoxRuntime(undefined);
  }).pipe(
    Effect.provideService(OriginBranchTip, localOriginTip),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

const deliveryHarness = (runStatuses: Array<string>, delegateFails = false, repliesLost = 0) => {
  const wakes: Array<string> = [];
  const delegations: Array<Record<string, unknown>> = [];
  const recorded: Array<string> = [];
  const threads = {
    getThreadShell: () =>
      Effect.succeed({ modelSelection: { instanceId: "claude", model: "claude-opus-5-5" } }),
    getThreadRecords: (_threadId: string, kinds: ReadonlyArray<string>) =>
      Effect.sync(() =>
        kinds.includes("runs")
          ? {
              runs: [
                {
                  status: runStatuses.length > 1 ? runStatuses.shift() : runStatuses[0],
                  rootNodeId: "node-1",
                  providerInstanceId: "claude",
                },
              ],
            }
          : { subagents: [{ remoteChild: { threadId: "child-on-box" } }] },
      ),
  };
  const remote = {
    delegate: (_scope: unknown, input: Record<string, unknown>) =>
      delegateFails
        ? Effect.fail({ message: "Parent run run-1 is not active." })
        : Effect.suspend(() => {
            delegations.push(input);
            return delegations.length <= repliesLost
              ? Effect.fail(transportFailure.replyLost)
              : Effect.succeed({ taskId: "task-9" });
          }),
  };
  const deliver = makeDeliver({
    remote: remote as never,
    threads: threads as never,
    wake: (input) => Effect.sync(() => void wakes.push(input.text)),
    driverOf: () => Effect.succeed("claudeAgent" as never),
    recorded: (requestId, child) => Effect.sync(() => void recorded.push(`${requestId} ${child}`)),
  });
  const run = deliver(
    {
      scope: scope as never,
      callerThreadId: thread,
      size: 4,
      repository: { remoteUrl: "https://github.com/acme/app", title: "app", branch: null },
      input: { task: "do it", mode: "wait" },
      requestId: "box-r1",
      switchSize: null,
    },
    {
      environmentId: EnvironmentId.make("box-env"),
      projectId: ProjectId.make("box-project"),
      boxName: "nuko-box-r1",
      requestId: "box-r1",
    },
  );
  return { run, wakes, delegations, recorded };
};

it.effect("a running parent records the box task at once, async, in the box's project", () =>
  Effect.gen(function* () {
    const { run, wakes, delegations, recorded } = deliveryHarness(["running"]);
    assert.isTrue(yield* run);
    expect(wakes).toEqual([]);
    expect(delegations[0]).toMatchObject({
      task: "do it",
      mode: "async",
      clientRequestId: "nuko-box:box-r1",
      target: {
        environmentId: "box-env",
        projectId: "box-project",
        driverKind: "claudeAgent",
        model: "claude-opus-5-5",
      },
    });
    expect(recorded).toEqual(["box-r1 child-on-box"]);
  }),
);

it.effect("an ended parent is woken, and the task starts once its turn runs", () =>
  Effect.gen(function* () {
    const { run, wakes, delegations } = deliveryHarness(["completed", "completed", "running"]);
    const fiber = yield* run.pipe(Effect.forkChild);
    yield* SlowClock.adjust("3 seconds");
    yield* Fiber.join(fiber);
    assert.equal(wakes.length, 1);
    assert.include(wakes[0] ?? "", "starting there now");
    assert.equal(delegations.length, 1);
  }),
);

it.effect("a parent that never runs again, or a refused start, gets the manual way", () =>
  Effect.gen(function* () {
    const idle = deliveryHarness(["completed"]);
    const fiber = yield* idle.run.pipe(Effect.forkChild);
    yield* SlowClock.adjust("2 minutes");
    yield* Fiber.join(fiber);
    expect(idle.delegations).toEqual([]);
    // The manual start names the same provider, model and project the automatic one would use.
    assert.include(
      idle.wakes.at(-1) ?? "",
      'target: { driverKind: "claudeAgent", model: "claude-opus-5-5", environmentId: "box-env", projectId: "box-project" }',
    );

    const refused = deliveryHarness(["running"], true);
    // Not started: the caller marks the box handed over, not as running the task.
    assert.isFalse(yield* refused.run);
    assert.include(refused.wakes.at(-1) ?? "", "not active");
    assert.include(refused.wakes.at(-1) ?? "", "delegate_task again");
  }),
);

it.effect("a box task whose start reply is lost runs once, recorded on its parent", () =>
  Effect.gen(function* () {
    const { run, wakes, delegations, recorded } = deliveryHarness(
      ["running", "completed", "running"],
      false,
      1,
    );
    const fiber = yield* run.pipe(Effect.forkChild);
    yield* SlowClock.adjust("10 seconds");
    assert.isTrue(yield* Fiber.join(fiber));
    expect(delegations.map((input) => input.clientRequestId)).toEqual([
      "nuko-box:box-r1",
      "nuko-box:box-r1",
    ]);
    expect(recorded).toEqual(["box-r1 child-on-box"]);
    expect(wakes).toEqual([expect.stringContaining("Do not delegate it again")]);
  }),
);

it.effect("a box task the box never confirms is not handed back to its parent to start", () =>
  Effect.gen(function* () {
    const { run, wakes } = deliveryHarness(["running"], false, 99);
    const fiber = yield* run.pipe(Effect.flip, Effect.forkChild);
    yield* SlowClock.adjust("2 minutes");
    assert.include((yield* Fiber.join(fiber)).message, "did not confirm the start");
    expect(wakes).toEqual([]);
  }),
);

it.effect("origin moved past what this checkout fetched: fetch before a box", () =>
  Effect.gen(function* () {
    yield* fakeRuntime();
    // Origin now points at a commit this checkout does not have: fetch first.
    const refused = yield* Effect.flip(
      nukoBoxDelegate(scope, { task: "do it", target: { box: true } }).pipe(
        Effect.provideService(OriginBranchTip, () => Effect.succeed("1".repeat(40))),
      ),
    );
    assert.include(refused.message, "Run git fetch");
    setBoxRuntime(undefined);
  }).pipe(
    Effect.provideService(OriginBranchTip, localOriginTip),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("another provider without a model is refused before any box is made", () =>
  Effect.gen(function* () {
    const { delegated } = yield* fakeRuntime();
    const refused = yield* Effect.flip(
      nukoBoxDelegate(scope, {
        task: "review",
        target: { box: true, driverKind: "codex" as never },
      }),
    );
    assert.include(refused.message, "target.model");
    expect(delegated).toHaveLength(0);
    setBoxRuntime(undefined);
  }).pipe(
    Effect.provideService(OriginBranchTip, localOriginTip),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("a launched thread keeps its launcher's explicit off inside a switched project", () =>
  Effect.gen(function* () {
    const { sql } = yield* fakeRuntime();
    yield* writeSwitch(sql, {
      scope: "project",
      id: "project-1",
      on: true,
      size: 4,
      setBy: "test",
      setAt: "2026-12-09T20:00:00Z",
    });
    yield* writeSwitch(sql, {
      scope: "thread",
      id: thread,
      on: false,
      size: 4,
      setBy: "test",
      setAt: "2026-12-09T20:00:00Z",
    });
    yield* nukoInheritBoxSwitch(thread, "launched-child");
    const child = yield* readSwitch(sql, "thread", "launched-child");
    assert.equal(child?.on, false);
    setBoxRuntime(undefined);
  }).pipe(
    Effect.provideService(OriginBranchTip, localOriginTip),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("a box's default switch is not copied into a launched thread", () =>
  Effect.gen(function* () {
    const { sql } = yield* fakeRuntime();
    yield* writeSelf(sql, {
      box_name: "nuko-box-a",
      owner_environment: "owner",
      depth: 1,
      switch_size: 4,
      set_at: "2026-12-09T20:00:00Z",
    });
    yield* nukoInheritBoxSwitch(thread, "launched-on-box");
    assert.isUndefined(yield* readSwitch(sql, "thread", "launched-on-box"));
    setBoxRuntime(undefined);
  }).pipe(
    Effect.provideService(OriginBranchTip, localOriginTip),
    Effect.provide(SqlitePersistence.layerMemory),
  ),
);
