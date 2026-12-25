import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskError } from "@t3tools/contracts/scheduledTask";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectionReplay from "../../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { makeThreadProjectMove } from "./service.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed to move threads"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerServerSettings = ServerSettings.layerTest();
const layerStores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  EffectOutbox.layer,
  EventStore.layer,
).pipe(Layer.provide(layerDatabase));
const layerHarness = ProviderReplayHarness.layerWithRegistry(
  { name: "nuko-thread-project-move" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  {
    databaseLayer: layerDatabase,
    serverSettingsLayer: layerServerSettings,
    runEffectWorker: false,
  },
);
const movedTasks: Array<{
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly projectId: ProjectId;
}> = [];
let failTaskMoves = false;
const layerThreadServices = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return Layer.mergeAll(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: orchestrator.dispatch,
        getThreadShell: orchestrator.getThreadShell,
        getShellSnapshot: orchestrator.getShellSnapshot,
      }),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        moveThreadTasks: (input) =>
          failTaskMoves
            ? Effect.fail(new ScheduledTaskError({ message: "Injected failure" }))
            : Effect.sync(() => void movedTasks.push(input)),
      }),
    );
  }),
);
const layerProjectService = Layer.effect(ProjectService.ProjectService, ProjectService.make).pipe(
  Layer.provide(
    Layer.mergeAll(
      LegacyV1ThreadImporter.layer,
      IdAllocator.layer,
      Layer.succeed(WorkspacePaths.WorkspacePaths, {
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
        resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
          Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
      }),
      ProjectEnrichmentService.layer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: () => Effect.succeed(null),
            }),
            Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
              invalidate: () => Effect.void,
              resolvePath: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
      ServerConfig.layerTest(process.cwd(), { prefix: "nuko-thread-project-move-" }),
    ),
  ),
);
const layerTest = Layer.mergeAll(
  layerThreadServices,
  layerProjectService,
  ProjectionReplay.layer,
).pipe(
  Layer.provideMerge(layerHarness),
  Layer.provideMerge(layerStores),
  Layer.provideMerge(layerServerSettings),
  Layer.provideMerge(layerDatabase),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

const SITE = ProjectId.make("project:site");
const CHURCH = ProjectId.make("project:church");
const createdAt = DateTime.makeUnsafe("2026-11-28T12:00:00.000Z");

const seedProject = Effect.fn("ThreadProjectMoveTest.seedProject")(function* (
  projectId: ProjectId,
  archivedAt: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, default_model_selection_json,
      scripts_json, created_at, updated_at, archived_at, deleted_at
    ) VALUES (
      ${projectId}, ${projectId}, ${`/work/${projectId}`}, NULL,
      '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${archivedAt}, NULL
    )
  `;
});

const appThread = (
  id: string,
  projectId: ProjectId,
  options: {
    readonly parent?: ThreadId;
    readonly root?: ThreadId;
    readonly sideChat?: boolean;
    readonly archived?: boolean;
    readonly bot?: boolean;
    readonly rooted?: boolean;
    readonly groupedUnder?: ThreadId;
  } = {},
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    createdBy: options.parent === undefined ? "user" : "agent",
    creationSource: options.parent === undefined ? "web" : "provider",
    id: threadId,
    projectId,
    title: `Thread ${id}`,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: options.rooted === true ? null : `nuko/${id}`,
    worktreePath: options.rooted === true ? null : `/work/worktrees/site/${id}`,
    activeProviderThreadId: null,
    lineage:
      options.parent === undefined
        ? { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }
        : {
            parentThreadId: options.parent,
            relationshipToParent: options.sideChat === true ? "fork" : "subagent",
            rootThreadId: options.root ?? options.parent,
            ...(options.sideChat === true ? { sideChat: true } : {}),
          },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: options.archived === true ? createdAt : null,
    settledOverride: null,
    settledAt: createdAt,
    lastVisitedAt: null,
    deletedAt: null,
    ...(options.bot === true ? { botConfig: { enabled: true, muteChildren: false } } : {}),
    ...(options.groupedUnder === undefined ? {} : { groupedUnderThreadId: options.groupedUnder }),
  };
};

const created = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${thread.id}`),
  type: "thread.created",
  threadId: thread.id,
  providerInstanceId: instanceId,
  occurredAt: createdAt,
  payload: thread,
});

const message = (threadId: ThreadId, index: number): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${threadId}:${index}`),
  type: "message.updated",
  threadId,
  occurredAt: createdAt,
  payload: {
    id: MessageId.make(`message:${threadId}:${index}`),
    threadId,
    runId: null,
    nodeId: null,
    role: "user",
    text: `Message ${index}`,
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt,
    updatedAt: createdAt,
  },
});

const seed = (threads: ReadonlyArray<OrchestrationV2AppThread>, messagesPerThread = 0) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      events: threads.flatMap((thread) => [
        created(thread),
        ...Array.from({ length: messagesPerThread }, (_, index) => message(thread.id, index)),
      ]),
    });
  });

let commandCount = 0;
const move = (threadId: string, projectId: ProjectId, commandId?: CommandId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.project.move",
      commandId: commandId ?? CommandId.make(`move:${(commandCount += 1)}`),
      threadId: ThreadId.make(threadId),
      projectId,
    }),
  );
const refusal = <A>(
  effect: Effect.Effect<A, Orchestrator.OrchestratorV2Error, Orchestrator.OrchestratorV2>,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => ("cause" in error ? String(error.cause) : error.message)),
  );
const threadOf = (id: string) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) => store.getThread(ThreadId.make(id)));
const withoutMove = ({
  projectId: _projectId,
  updatedAt: _updatedAt,
  ...rest
}: OrchestrationV2AppThread) => rest;

it.effect("moves a thread with its subagents and side chats, and a replay agrees", () =>
  Effect.gen(function* () {
    yield* seedProject(SITE);
    yield* seedProject(CHURCH);
    const parent = appThread("parent", SITE);
    const child = appThread("child", SITE, { parent: parent.id });
    const grandchild = appThread("grandchild", SITE, { parent: child.id, root: parent.id });
    const sideChat = appThread("side-chat", SITE, { parent: parent.id, sideChat: true });
    const other = appThread("other", SITE);
    const family = [parent, child, grandchild, sideChat];
    yield* seed([...family, other], 2);

    // A child never moves away from its parent.
    assert.include(
      yield* refusal(move("child", CHURCH)),
      `moves with its parent thread ${parent.id}`,
    );

    const commandId = CommandId.make("move:family");
    const result = yield* move("parent", CHURCH, commandId);
    assert.sameMembers(
      result.storedEvents.map((stored) => stored.event.threadId),
      family.map((thread) => thread.id),
    );
    for (const before of family) {
      const after = yield* threadOf(before.id);
      assert.equal(after.projectId, CHURCH);
      // Folder, branch, lineage, settle and archive state stay.
      assert.deepEqual(withoutMove(after), withoutMove(before));
    }
    assert.equal((yield* threadOf("other")).projectId, SITE);

    // A thread with no worktree works in its project's folder, and keeps working there.
    yield* seed([appThread("rooted", SITE, { rooted: true })]);
    yield* move("rooted", CHURCH);
    const rooted = yield* threadOf("rooted");
    assert.equal(rooted.projectId, CHURCH);
    assert.equal(rooted.worktreePath, `/work/${SITE}`);

    // A retry of the same command, or a new one, changes nothing more.
    yield* move("parent", CHURCH, commandId);
    assert.lengthOf((yield* move("parent", CHURCH)).storedEvents, 0);

    const store = yield* ProjectionStore.ProjectionStoreV2;
    const projected = yield* Effect.forEach([...family, other], (thread) =>
      store.getThreadProjection(thread.id),
    );
    const replay = yield* ProjectionReplay.ProjectionReplay;
    assert.isTrue((yield* replay.rebuild).valid);
    const replayed = yield* Effect.forEach([...family, other], (thread) =>
      store.getThreadProjection(thread.id),
    );
    assert.deepEqual(replayed, projected);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a project that is not on this server, an archived project and a Bot", () =>
  Effect.gen(function* () {
    yield* seedProject(SITE);
    const archived = ProjectId.make("project:archived");
    yield* seedProject(archived, "2026-12-01T00:00:00.000Z");
    yield* seed([appThread("lone", SITE), appThread("bot", SITE, { bot: true })]);

    // A project id from another server is unknown here.
    const elsewhere = ProjectId.make("project:on-another-server");
    assert.include(yield* refusal(move("lone", elsewhere)), "no such project on this server");
    assert.include(yield* refusal(move("lone", archived)), "archived project");
    assert.include(yield* refusal(move("bot", archived)), "archived project");
    yield* seedProject(CHURCH);
    assert.include(yield* refusal(move("bot", CHURCH)), "is a Bot");
    assert.equal((yield* threadOf("lone")).projectId, SITE);

    const mover = yield* makeThreadProjectMove;
    const failure = yield* mover
      .move({ projectId: elsewhere, fromProjectId: SITE })
      .pipe(Effect.flip);
    assert.include(failure.message, "not on this server");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("moves 516 threads, archives them, and the emptied project deletes without force", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedProject(SITE);
    yield* seedProject(CHURCH);
    // The laptop's shape: 12 top-level threads (2 archived) with 42 subagents each.
    const threads = Array.from({ length: 12 }, (_, index) => {
      const parent = appThread(`top-${index}`, SITE, { archived: index < 2 });
      const children = Array.from({ length: 42 }, (_, childIndex) =>
        appThread(`top-${index}-sub-${childIndex}`, SITE, { parent: parent.id }),
      );
      return [parent, ...children];
    }).flat();
    yield* seed(threads, 1);
    yield* seed([appThread("church-own", CHURCH)], 1);

    const counts = sql<{ readonly threads: number; readonly messages: number }>`
      SELECT
        (SELECT COUNT(*) FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL) AS threads,
        (SELECT COUNT(*) FROM orchestration_v2_projection_messages) AS messages
    `;
    const before = (yield* counts)[0];
    assert.deepEqual(before, { threads: 517, messages: 517 });

    const mover = yield* makeThreadProjectMove;
    movedTasks.length = 0;
    const result = yield* mover.move({ projectId: CHURCH, fromProjectId: SITE, archive: true });
    assert.deepEqual(result, {
      projectId: CHURCH,
      moved: 516,
      archived: 514,
      leftInSource: 0,
      failed: [],
    });
    assert.sameMembers(
      movedTasks.filter((call) => call.projectId === CHURCH).flatMap((call) => call.threadIds),
      threads.map((thread) => thread.id),
    );

    const projects = yield* ProjectService.ProjectService;
    yield* projects.delete({ commandId: CommandId.make("delete:site"), projectId: SITE });

    assert.deepEqual((yield* counts)[0], before);
    const placed = yield* sql<{
      readonly project_id: string;
      readonly archived: number;
      readonly count: number;
    }>`
      SELECT project_id, archived_at IS NOT NULL AS archived, COUNT(*) AS count
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
      GROUP BY project_id, archived
      ORDER BY project_id, archived
    `;
    assert.deepEqual(
      placed.map((row) => ({ ...row })),
      [
        { project_id: CHURCH, archived: 0, count: 1 },
        { project_id: CHURCH, archived: 1, count: 516 },
      ],
    );
    const worktrees = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads
      WHERE thread_id LIKE 'top-%'
        AND json_extract(payload_json, '$.worktreePath') = '/work/worktrees/site/' || thread_id
        AND json_extract(payload_json, '$.branch') = 'nuko/' || thread_id
    `;
    assert.equal(worktrees[0]?.count, 516);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ungroups a moved worker and a moved leader's left-behind workers", () =>
  Effect.gen(function* () {
    yield* seedProject(SITE);
    yield* seedProject(CHURCH);
    const leaderA = appThread("leader-a", SITE);
    const workerA = appThread("worker-a", SITE, { groupedUnder: leaderA.id });
    const leaderB = appThread("leader-b", SITE);
    const workerB = appThread("worker-b", SITE, { groupedUnder: leaderB.id });
    yield* seed([leaderA, workerA, leaderB, workerB]);

    const workerMoved = yield* move("worker-a", CHURCH);
    assert.sameMembers(
      workerMoved.storedEvents.map((stored) => stored.event.threadId),
      [workerA.id],
    );
    assert.equal((yield* threadOf("worker-a")).projectId, CHURCH);
    assert.isNull((yield* threadOf("worker-a")).groupedUnderThreadId);

    yield* move("leader-b", CHURCH);
    assert.equal((yield* threadOf("leader-b")).projectId, CHURCH);
    assert.equal((yield* threadOf("worker-b")).projectId, SITE);
    assert.isNull((yield* threadOf("worker-b")).groupedUnderThreadId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a left-behind worker in place and leaves its scheduled tasks alone", () =>
  Effect.gen(function* () {
    yield* seedProject(SITE);
    yield* seedProject(CHURCH);
    const leader = appThread("move-leader", SITE);
    const worker = appThread("move-worker", SITE, { groupedUnder: leader.id });
    yield* seed([leader, worker]);
    const mover = yield* makeThreadProjectMove;
    movedTasks.length = 0;

    const result = yield* mover.move({ projectId: CHURCH, threadId: leader.id, archive: true });

    assert.equal(result.moved, 1);
    assert.equal(result.archived, 1);
    const movedWorker = yield* threadOf(worker.id);
    assert.equal(movedWorker.projectId, SITE);
    assert.isNull(movedWorker.groupedUnderThreadId);
    assert.isNull(movedWorker.archivedAt);
    assert.sameMembers(
      movedTasks.flatMap((call) => call.threadIds),
      [leader.id],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reports scheduled tasks that did not follow a move it kept", () =>
  Effect.gen(function* () {
    yield* seedProject(SITE);
    yield* seedProject(CHURCH);
    const parent = appThread("tasked", SITE);
    yield* seed([parent, appThread("tasked-sub", SITE, { parent: parent.id })]);
    const mover = yield* makeThreadProjectMove;
    failTaskMoves = true;
    const result = yield* mover
      .move({ projectId: CHURCH, threadId: parent.id, archive: true })
      .pipe(Effect.ensuring(Effect.sync(() => void (failTaskMoves = false))));
    assert.equal(result.moved, 2);
    assert.equal(result.archived, 2);
    assert.deepEqual(
      result.failed.map((failure) => failure.threadId),
      [parent.id],
    );
    assert.include(result.failed[0]?.reason ?? "", "scheduled tasks");
    assert.equal((yield* threadOf("tasked-sub")).projectId, CHURCH);
  }).pipe(Effect.provide(layerTest)),
);
