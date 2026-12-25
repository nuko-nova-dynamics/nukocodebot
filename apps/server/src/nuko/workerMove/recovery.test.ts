import * as SlowClock from "../../../testkit/slowClock.ts";
import { EnvironmentId, GitRefName, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Mock the destination path lookup so preflight needs no project directory.
import * as NodeFSP from "node:fs/promises";
import { vi } from "vite-plus/test";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { linkedWorkerScope } from "../linkedWorkerLaunches.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { ensureOpenWorkTable } from "../openWork/openWorkStore.ts";
import * as Git from "./git.ts";
import { runPeerMove } from "./peer.ts";
import type { Manifest, PeerMoveInput, PeerMoveResult } from "./protocol.ts";
import { PREPARING_STALE_MS, sweepWorkerMoveCleanup, sweepWorkerMoves } from "./recovery.ts";
import { guardWorkerMoveDispatch, SOURCE_LEASE_MS, workerMoveStore } from "./store.ts";
import { abortWorkerMoveCleanup, recoverWorkerMove, runMove } from "./tool.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, realpath: vi.fn(actual.realpath) };
});

vi.mock("./git.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git.ts")>();
  return { ...actual, git: vi.fn(actual.git) };
});

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const home = EnvironmentId.make("home");
const source = EnvironmentId.make("source");
const target = EnvironmentId.make("target");
const bot = ThreadId.make("bot");
const worker = ThreadId.make("worker");
const request = { threadId: worker, environmentId: source, destinationEnvironmentId: target };
const moveId = "11111111-1111-4111-8111-111111111111";
const destination = {
  threadId: ThreadId.make(`nuko-worker-move:${moveId}`),
  environmentId: target,
  link: "t3-thread://destination",
};
const scope = linkedWorkerScope(home, bot, ProviderInstanceId.make("fixture"));
const destinationJson = JSON.stringify(destination);

const fixture = (
  relay: (
    request: PeerMoveInput,
    target: EnvironmentId,
  ) => Effect.Effect<PeerMoveResult, OrchestratorMcpFailure>,
  wakes: string[] = [],
) =>
  Layer.mergeAll(
    SqlitePersistence.layerMemory,
    Layer.mock(BotService.BotService)({
      rebindWorkerWatch: () => Effect.void,
      wakeLinkedLaunch: ({ text }) =>
        Effect.sync(() => {
          wakes.push(text);
          return true;
        }),
    }),
    Layer.mock(OpenWork)({ refreshWorkerMove: () => Effect.void }),
    Layer.mock(PeerForwarding)({
      call: (_scope, _tool, _target, params) =>
        relay((params as { request: PeerMoveInput }).request, _target) as never,
    }),
    Layer.mock(PeerMcpClient)({
      call: ({ arguments: args, environmentId }) =>
        relay((args as { request: PeerMoveInput }).request, environmentId) as never,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(null),
    }),
    Layer.mock(ProjectService.ProjectService)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.succeed(ServerConfig.ServerConfig, {
      worktreesDir: "/fixture-unused",
    } as ServerConfig.ServerConfig["Service"]),
    Layer.mock(SecureRandom.SecureRandom)({
      uuidV4: () => Effect.succeed("22222222-2222-4222-8222-222222222222"),
    }),
    Layer.succeed(McpInvocationContext, scope),
  );

const seedOpenWork = Effect.fn("Fixture.seedOpenWork")(function* () {
  const sql = yield* workerMoveStore;
  yield* ensureOpenWorkTable(sql);
  yield* sql`INSERT INTO nuko_open_work
    (id, bot_thread_id, environment_id, thread_id, title, machine, state, outcome, started_at, changed_at, last_activity_at, escalated_at)
    VALUES ('item', ${bot}, ${source}, ${worker}, 'Work', 'Source laptop', 'ended', 'completed', 'start', 'end', 'end', 'escalated')`;
  return sql;
});

const seed = Effect.fn("Fixture.seedMove")(function* (
  phase: "preparing" | "committed" | "done",
  next = 0,
  activationAttempted = 0,
) {
  const sql = yield* seedOpenWork();
  yield* sql`INSERT INTO nuko_worker_moves
    (bot_thread_id, source_environment, source_thread, destination_environment, move_id, work_id, phase, result, next_attempt, start_turn, activation_attempted, source_machine)
    VALUES (${bot}, ${source}, ${worker}, ${target}, ${moveId}, 'item', ${phase}, ${destinationJson}, ${next}, 0, ${activationAttempted}, 'Source laptop')`;
  return sql;
});

const missingLink = (environmentId: EnvironmentId) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
  });

it.effect("cleans up a stale move after both its source link and owning Bot are gone", () => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    const sql = yield* seed("preparing", PREPARING_STALE_MS);
    const sweep = sweepWorkerMoves(sql, (entry) => recoverWorkerMove(home, entry));
    yield* sweep;
    assert.deepEqual(calls, []);
    yield* SlowClock.adjust(PREPARING_STALE_MS);
    yield* sweep;
    assert.deepEqual(yield* sql`SELECT phase FROM nuko_worker_moves`, []);
    yield* sweepWorkerMoveCleanup(sql, (entry) => abortWorkerMoveCleanup(home, entry));
    assert.deepEqual(calls, ["release", "abort"]);
    assert.deepEqual(yield* sql`SELECT * FROM nuko_worker_move_cleanup`, []);
  }).pipe(
    Effect.provide(
      fixture((input, environmentId) => {
        calls.push(input.action);
        return input.action === "release"
          ? Effect.fail(missingLink(environmentId))
          : Effect.succeed({ kind: "ok" });
      }),
    ),
  );
});

it.effect(
  "backs off an unreachable destination while a move to another destination can start",
  () => {
    const other = EnvironmentId.make("other");
    const calls: string[] = [];
    let aborts = 0;
    return Effect.gen(function* () {
      const sql = yield* seed("preparing");
      const cleanup = sweepWorkerMoveCleanup(sql, (entry) => abortWorkerMoveCleanup(home, entry));
      const failed = yield* Effect.flip(runMove({ ...request, destinationEnvironmentId: other }));
      assert.equal(failed.message, "New move reached source inspection.");
      assert.deepEqual(calls, ["release:source", "inspect:source"]);
      yield* cleanup;
      assert.equal(aborts, 1);
      yield* cleanup;
      assert.equal(aborts, 1);
      yield* SlowClock.adjust("15 seconds");
      yield* cleanup;
      assert.equal(aborts, 2);
      assert.deepEqual(yield* sql`SELECT * FROM nuko_worker_move_cleanup`, []);
    }).pipe(
      Effect.provide(
        fixture((input, environmentId) => {
          calls.push(`${input.action}:${environmentId}`);
          if (input.action === "release") return Effect.succeed({ kind: "released" });
          if (input.action === "inspect")
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "New move reached source inspection.",
              }),
            );
          return ++aborts === 1
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Unreachable.",
                }),
              )
            : Effect.fail(missingLink(environmentId));
        }),
      ),
    );
  },
);

it.effect(
  "takes back the worker and wakes its Bot after the first activation cannot be sent",
  () => {
    const calls: string[] = [];
    const wakes: string[] = [];
    return Effect.gen(function* () {
      const sql = yield* seed("committed");
      yield* sweepWorkerMoves(sql, (entry) => runMove(request, entry.move_id));
      assert.deepEqual(calls, ["finish", "activate", "takeback"]);
      const [row] =
        yield* sql`SELECT environment_id, thread_id, machine, escalated_at FROM nuko_open_work`;
      assert.deepEqual(
        { ...row },
        {
          environment_id: source,
          thread_id: worker,
          machine: "Source laptop",
          escalated_at: "escalated",
        },
      );
      const [journal] = yield* sql`SELECT phase FROM nuko_worker_moves`;
      assert.equal(journal?.phase, "failed");
      assert.match(wakes[0]!, /original address/u);
    }).pipe(
      Effect.provide(
        fixture((input, environmentId) => {
          calls.push(input.action);
          if (input.action === "activate") return Effect.fail(missingLink(environmentId));
          return Effect.succeed({ kind: input.action === "takeback" ? "released" : "ok" });
        }, wakes),
      ),
    );
  },
);

it.effect("requires destination cancellation before taking back an ambiguous activation", () => {
  let linked = false;
  const calls: string[] = [];
  const wakes: string[] = [];
  return Effect.gen(function* () {
    const sql = yield* seed("committed", 0, 1);
    yield* sweepWorkerMoves(sql, (entry) => runMove(request, entry.move_id));
    assert.deepEqual(calls, ["activate"]);
    const [journal] = yield* sql`SELECT phase FROM nuko_worker_moves`;
    assert.equal(journal?.phase, "activation_unknown");
    assert.match(wakes[0]!, /may have accepted work/u);
    const release = runMove({ threadId: worker, environmentId: source, action: "release" });
    yield* Effect.flip(release);
    assert.deepEqual(calls, ["activate", "abort"]);
    linked = true;
    assert.isTrue((yield* release)?.released);
    assert.deepEqual(calls, ["activate", "abort", "abort", "takeback"]);
  }).pipe(
    Effect.provide(
      fixture((input, environmentId) => {
        calls.push(input.action);
        if (!linked) return Effect.fail(missingLink(environmentId));
        return Effect.succeed({ kind: input.action === "takeback" ? "released" : "ok" });
      }, wakes),
    ),
  );
});

it.effect("recovers a committed move without starting a turn for ended work", () => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    const sql = yield* seed("committed");
    yield* sweepWorkerMoves(sql, (entry) => runMove(request, entry.move_id));
    assert.deepEqual(calls, ["finish", "activate"]);
    const [row] = yield* sql`SELECT thread_id, state, outcome, escalated_at FROM nuko_open_work`;
    assert.deepEqual(
      { ...row },
      {
        thread_id: destination.threadId,
        state: "ended",
        outcome: "completed",
        escalated_at: "escalated",
      },
    );
    yield* sweepWorkerMoves(sql, (entry) => runMove(request, entry.move_id));
    assert.deepEqual(yield* runMove(request), destination);
    assert.deepEqual(calls, ["finish", "activate"]);
  }).pipe(
    Effect.provide(
      fixture((input) => {
        calls.push(input.action);
        if (input.action === "activate") assert.isFalse(input.start);
        return Effect.succeed({ kind: "ok" });
      }),
    ),
  );
});

it.effect(
  "discards a committed destination after the source lease expires and leaves ownership at source",
  () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      const sql = yield* seed("committed");
      yield* sweepWorkerMoves(sql, (entry) => runMove(request, entry.move_id));
      yield* sweepWorkerMoveCleanup(sql, (entry) => abortWorkerMoveCleanup(home, entry));
      assert.deepEqual(calls, ["finish", "abort"]);
      assert.deepEqual(yield* sql`SELECT phase FROM nuko_worker_moves`, []);
      const [row] = yield* sql`SELECT thread_id, environment_id FROM nuko_open_work`;
      assert.equal(row?.thread_id, worker);
      assert.equal(row?.environment_id, source);
    }).pipe(
      Effect.provide(
        fixture((input) => {
          calls.push(input.action);
          return Effect.succeed({ kind: input.action === "finish" ? "released" : "ok" });
        }),
      ),
    );
  },
);

it.effect("fences expired source leases and late finish calls after takeback", () =>
  Effect.gen(function* () {
    const sql = yield* workerMoveStore;
    yield* guardWorkerMoveDispatch(
      () => Effect.void,
      () => worker,
      OrchestratorDispatchError,
    );
    const owner = { environmentId: home, threadId: bot, local: true };
    const deadline = (yield* Clock.currentTimeMillis) + SOURCE_LEASE_MS;
    yield* sql`INSERT INTO nuko_worker_move_peers VALUES (${worker}, ${moveId}, ${home}, ${bot}, 'reserved', ${String(deadline)})`;
    yield* SlowClock.adjust(SOURCE_LEASE_MS);
    assert.deepEqual(
      yield* runPeerMove({ action: "finish", threadId: worker, moveId, destination }, owner),
      { kind: "released" },
    );

    yield* sql`INSERT OR REPLACE INTO nuko_worker_move_peers VALUES (${worker}, ${moveId}, ${home}, ${bot}, 'moved', 'destination')`;
    const takeback = { action: "takeback", threadId: worker, moveId } as const;
    yield* runPeerMove(takeback, { ...owner, threadId: ThreadId.make("different-bot") });
    assert.equal((yield* sql`SELECT state FROM nuko_worker_move_peers`)[0]?.state, "moved");
    assert.deepEqual(yield* runPeerMove(takeback, owner), { kind: "released" });
    assert.deepEqual(yield* sql`SELECT state FROM nuko_worker_move_peers`, []);
    assert.deepEqual(yield* runPeerMove({ ...takeback, action: "finish", destination }, owner), {
      kind: "released",
    });
  }).pipe(Effect.provide(fixture(() => Effect.die("No peer call was expected.")))),
);

const fixturePreflight = (
  gitSteps: ReadonlyArray<"commit missing" | "commit found" | "fetch fails" | "fetch succeeds">,
  fails: boolean,
) => {
  const base = "a".repeat(40);
  const repository = "example.invalid/team/project";
  const workspaceRoot = "/fixture-destination";
  const createdAt = "2026-01-01T00:00:00.000Z";
  const instanceId = ProviderInstanceId.make("fixture");
  const driver = ProviderDriverKind.make("codex");
  const project = {
    id: ProjectId.make("destination-project"),
    title: "Destination project",
    workspaceRoot,
    repositoryIdentity: {
      canonicalKey: repository,
      locator: {
        source: "git-remote",
        remoteName: GitRefName.make("origin"),
        remoteUrl: `https://${repository}.git`,
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
  } satisfies Project;
  const provider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "unknown" },
    checkedAt: createdAt,
    models: [{ slug: "fixture-model", name: "Fixture model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  } satisfies ServerProvider;
  const manifest = {
    repository,
    base,
    branch: null,
    title: "Worker",
    driver,
    modelSelection: { instanceId, model: "fixture-model" },
    runtimeMode: "approval-required",
    interactionMode: "default",
  } satisfies Manifest;
  const owner = { environmentId: home, threadId: bot, local: false };
  const expectedGitArgs = gitSteps.map((step) =>
    step.startsWith("fetch")
      ? ["fetch", "--no-tags", "--no-write-fetch-head", "--", "origin", base]
      : ["cat-file", "-e", `${base}^{commit}`],
  );
  const peerCalls: string[] = [];
  let relay: (input: PeerMoveInput) => Effect.Effect<PeerMoveResult, OrchestratorMcpFailure> = () =>
    Effect.die("Peer fixture was not initialized.");
  return Effect.gen(function* () {
    using _realpath = vi.spyOn(NodeFSP, "realpath").mockImplementation((async (path: string) => {
      assert.equal(path, workspaceRoot);
      return workspaceRoot;
    }) as typeof NodeFSP.realpath);
    let stepIndex = 0;
    using git = vi.spyOn(Git, "git").mockImplementation(async (cwd, args) => {
      const index = stepIndex++;
      assert.equal(cwd, workspaceRoot);
      assert.deepEqual(args, expectedGitArgs[index]);
      const step = gitSteps[index];
      if (step === "commit missing" || step === "fetch fails") {
        throw new Error(`Git could not ${args[0]} in the worker's repository.`);
      }
      return Buffer.alloc(0);
    });
    const sql = yield* seedOpenWork();
    yield* guardWorkerMoveDispatch(
      () => Effect.die("No worker command should be dispatched."),
      () => worker,
      OrchestratorDispatchError,
    );
    const services = yield* Effect.context<Effect.Services<ReturnType<typeof runPeerMove>>>();
    relay = (input) => runPeerMove(input, owner).pipe(Effect.provide(services));
    const openWorkBefore = yield* sql`SELECT * FROM nuko_open_work`;
    const result = fails
      ? yield* Effect.flip(runMove(request))
      : yield* relay({ action: "preflight", threadId: destination.threadId, moveId, manifest });

    assert.deepEqual(peerCalls, fails ? [`inspect:${source}`, `preflight:${target}`] : []);
    assert.deepEqual(
      git.mock.calls,
      expectedGitArgs.map((args) => [workspaceRoot, args]),
    );
    assert.deepEqual(yield* sql`SELECT * FROM nuko_worker_moves`, []);
    assert.deepEqual(yield* sql`SELECT * FROM nuko_worker_move_peers`, []);
    assert.deepEqual(yield* sql`SELECT * FROM nuko_worker_move_cleanup`, []);
    assert.deepEqual(yield* sql`SELECT * FROM nuko_worker_move_cancellations`, []);
    assert.deepEqual(yield* sql`SELECT * FROM nuko_open_work`, openWorkBefore);
    if (isMcpFailure(result)) {
      assert.equal(result.code, "orchestration_error");
      assert.include(result.message, base);
      assert.notMatch(result.message, /push the branch first/iu);
      assert.match(result.message, /check the destination repository's remote and connection/iu);
    } else {
      assert.deepEqual(result, {
        kind: "destination",
        projectId: project.id,
        leaseSupport: true,
        recoverySupport: true,
      });
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        fixture((input, environmentId) => {
          peerCalls.push(`${input.action}:${environmentId}`);
          if (input.action === "inspect" && environmentId === source) {
            return Effect.succeed({
              kind: "source",
              manifest,
              running: false,
              recoverySupport: true,
            });
          }
          if (input.action === "preflight" && environmentId === target) return relay(input);
          return Effect.die("Destination preflight must finish before a worker can move.");
        }),
        Layer.mock(ProjectService.ProjectService)({
          listPage: () => Effect.succeed({ projects: [project], nextCursor: null }),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([provider]) }),
      ),
    ),
  );
};

it.effect.each([
  {
    name: "accepts a missing worker base after fetching and verifying the exact commit",
    gitSteps: ["commit missing", "fetch succeeds", "commit found"] as const,
    fails: false,
  },
  {
    name: "leaves move state unchanged when verification still fails after fetching",
    gitSteps: ["commit missing", "fetch succeeds", "commit missing"] as const,
    fails: true,
  },
])("destination preflight: $name", ({ gitSteps, fails }) => fixturePreflight(gitSteps, fails));
