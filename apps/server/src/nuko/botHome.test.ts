import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  type ThreadBotConfig,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { nukoHomeProjectChanges, nukoHomeSessionsEnd, nukoLayerBotHome } from "./botHome.ts";

const here = EnvironmentId.make("env:laptop");
const scratchId = ProjectId.make("project:scratch");
const homeId = ProjectId.make("project:mwa");
const goneId = ProjectId.make("project:gone");
const emptyId = ProjectId.make("project:no-folder");
const instanceId = ProviderInstanceId.make("claude");
const modelSelection = { instanceId, model: "claude-haiku-5-5" } satisfies ModelSelection;

// A Bot launched in scratch works in its own folder there, kept as the thread's worktreePath.
const thread = (
  botConfig: ThreadBotConfig | null,
  now: DateTime.Utc,
  worktreePath: string | null = null,
): OrchestrationV2AppThread => {
  const id = ThreadId.make("thread:bot");
  return {
    createdBy: "user",
    creationSource: "server",
    id,
    projectId: scratchId,
    title: "MWA",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    botConfig,
  };
};

const bot = (homeProject?: { environmentId: EnvironmentId; projectId: ProjectId }) =>
  ({
    enabled: true,
    muteChildren: false,
    ...(homeProject === undefined ? {} : { homeProject }),
  }) as ThreadBotConfig;

// Folders that exist, so only a missing project or folder sends the Bot back to scratch.
const roots = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nuko-bot-home-" });
  const scratch = path.join(base, "scratch");
  const home = path.join(base, "mwa");
  yield* fileSystem.makeDirectory(scratch);
  yield* fileSystem.makeDirectory(home);
  const own = path.join(scratch, "2026-12-01-new-bot");
  yield* fileSystem.makeDirectory(own);
  return { scratch, home, own, missing: path.join(base, "deleted") };
});

const policyFor = (folders: { scratch: string; home: string; missing: string }) => {
  const rootOf = new Map([
    [scratchId, folders.scratch],
    [homeId, folders.home],
    [emptyId, folders.missing],
  ]);
  const base = RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest({})),
    Layer.provide(
      Layer.mock(WorkspaceFolders.WorkspaceFolders)({
        // Echoes the project, standing in for its tracked folders.
        forThread: (input) =>
          Effect.succeed({
            folders: [
              { name: input.projectId, path: `/tracked/${input.projectId}`, isGitRepository: true },
            ],
            extraRoots: [`/tracked/${input.projectId}`],
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: () =>
          Effect.succeed({
            snapshot: { getSnapshot: Effect.succeed({} as ServerProvider) },
          } as ProviderInstance),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
  );
  return nukoLayerBotHome.pipe(
    Layer.provide(base),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: (projectId) => {
          const workspaceRoot = rootOf.get(projectId);
          return Effect.succeed(
            workspaceRoot === undefined
              ? Option.none()
              : Option.some({ projectId, workspaceRoot } as ProjectStore.ProjectRow),
          );
        },
      }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(here),
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
};

const resolve = (botConfig: ThreadBotConfig | null) =>
  Effect.gen(function* () {
    const folders = yield* roots;
    const now = yield* DateTime.now;
    const policy = yield* RuntimePolicy.RuntimePolicyV2.pipe(Effect.provide(policyFor(folders)));
    const resolved = yield* policy.resolve({
      thread: thread(botConfig, now, folders.own),
      modelSelection,
    });
    return { folders, cwd: resolved.cwd, extraRoots: resolved.workspace?.extraRoots };
  });

it.layer(NodeServices.layer)("A Bot's home project", (it) => {
  it.effect("runs a Bot with a home in that project's folder and tracked folders", () =>
    Effect.gen(function* () {
      const { folders, cwd, extraRoots } = yield* resolve(
        bot({ environmentId: here, projectId: homeId }),
      );
      assert.equal(cwd, folders.home);
      assert.deepEqual(extraRoots, [`/tracked/${homeId}`]);
    }),
  );

  it.effect("keeps a Bot without a home, and every other thread, in its own project", () =>
    Effect.gen(function* () {
      for (const config of [bot(), null]) {
        const { folders, cwd, extraRoots } = yield* resolve(config);
        assert.equal(cwd, folders.own);
        assert.deepEqual(extraRoots, [`/tracked/${scratchId}`]);
      }
    }),
  );

  it.effect("falls back to scratch when the home is not on this machine or not there", () =>
    Effect.gen(function* () {
      const elsewhere = bot({ environmentId: EnvironmentId.make("env:hermes"), projectId: homeId });
      const gone = bot({ environmentId: here, projectId: goneId });
      const noFolder = bot({ environmentId: here, projectId: emptyId });
      // A stand-in on a standby carries the copy's fields but is never this machine's Bot.
      const standIn = {
        ...bot({ environmentId: here, projectId: homeId }),
        standbyOf: { homeEnvironmentId: here, botThreadId: ThreadId.make("thread:home-bot") },
      } as ThreadBotConfig;
      for (const config of [elsewhere, gone, noFolder, standIn]) {
        const { folders, cwd } = yield* resolve(config);
        assert.equal(cwd, folders.own);
      }
    }),
  );
});

it("tells whether an update points a Bot at another home", () => {
  const now = DateTime.makeUnsafe(0);
  const home = { environmentId: here, projectId: homeId };
  const homed = thread(bot(home), now);
  const unhomed = thread(bot(), now);
  assert.isFalse(nukoHomeProjectChanges(homed, undefined));
  assert.isFalse(nukoHomeProjectChanges(homed, { ...home }));
  assert.isTrue(nukoHomeProjectChanges(homed, null));
  assert.isTrue(nukoHomeProjectChanges(homed, { environmentId: here, projectId: goneId }));
  assert.isFalse(nukoHomeProjectChanges(unhomed, null));
  assert.isTrue(nukoHomeProjectChanges(unhomed, home));
});

it("ends a Bot's sessions when its own tools change, not when they stay", () => {
  const now = DateTime.makeUnsafe(0);
  const land = { skills: [{ name: "land", from: { kind: "machine" as const } }] };
  const plain = thread(bot(), now);
  assert.isFalse(nukoHomeSessionsEnd(plain, { tools: null }));
  assert.isTrue(nukoHomeSessionsEnd(plain, { tools: land }));
  const tooled = { ...plain, botConfig: { ...plain.botConfig!, tools: land } };
  assert.isFalse(nukoHomeSessionsEnd(tooled, { tools: { ...land } }));
  assert.isTrue(nukoHomeSessionsEnd(tooled, { tools: null }));
});
