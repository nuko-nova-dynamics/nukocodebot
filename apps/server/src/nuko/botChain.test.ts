import { nukoClientAuthorityEditor } from "./actsForMe.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  type NukoBotChainUpdate,
  type NukoBotTools,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makeNukoDeferredBotTools, type NukoToolsNotice } from "./botTools/deferred.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const claudeModelSelection = { instanceId: claudeInstanceId, model: "claude-sonnet-4-5" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const claudeAdapter = {
  instanceId: claudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerServerSettings = ServerSettings.layerTest();
const layerTest = Layer.mergeAll(
  layerDatabase,
  layerServerSettings,
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "nuko-bot-chain" },
    ProviderAdapterRegistry.layerFromAdapters([adapter, claudeAdapter]),
    {
      databaseLayer: layerDatabase,
      serverSettingsLayer: layerServerSettings,
      runEffectWorker: false,
    },
  ),
);

it.effect("keeps one chief, refuses cycles and leaves an upstream Bot's config alone", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const [nico, ada, bea, plain] = ["nico", "ada", "bea", "plain"].map((name) =>
      ThreadId.make(`thread:chain-${name}`),
    ) as [ThreadId, ThreadId, ThreadId, ThreadId];
    let commands = 0;
    const create = (threadId: ThreadId, bot: boolean) =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:scratch"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "server",
        ...(bot ? { botConfig: { enabled: true, muteChildren: false } } : {}),
      });
    const chain = (threadId: ThreadId, nukoBotChain: NukoBotChainUpdate) =>
      orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`chain:${(commands += 1)}`),
        threadId,
        nukoBotChain,
      });
    const refused = (threadId: ThreadId, update: NukoBotChainUpdate) =>
      Effect.exit(chain(threadId, update)).pipe(Effect.map(Exit.isFailure));
    const configOf = (threadId: ThreadId) =>
      projections.getThread(threadId).pipe(Effect.map((thread) => thread.botConfig));

    yield* create(nico, true);
    yield* create(ada, true);
    yield* create(bea, true);
    yield* create(plain, false);

    assert.isTrue(yield* refused(plain, { title: "Head of nothing" }));
    yield* chain(nico, { chief: true, title: "Chief of staff" });
    assert.isTrue(yield* refused(ada, { chief: true }));
    assert.isTrue(yield* refused(nico, { reportsTo: ada }));
    assert.isTrue(yield* refused(ada, { reportsTo: ada }));
    assert.isTrue(yield* refused(ada, { reportsTo: plain }));

    yield* chain(ada, { reportsTo: nico, title: "Head of security" });
    yield* chain(bea, { reportsTo: ada });
    assert.isTrue(yield* refused(ada, { reportsTo: bea }));

    assert.deepEqual(yield* configOf(nico), {
      enabled: true,
      muteChildren: false,
      chief: true,
      title: "Chief of staff",
    });
    assert.deepEqual(yield* configOf(bea), {
      enabled: true,
      muteChildren: false,
      reportsTo: ada,
    });

    // Clearing a field removes it, so the Bot reads as an upstream Bot again.
    yield* chain(bea, { reportsTo: null });
    assert.deepEqual(yield* configOf(bea), { enabled: true, muteChildren: false });
    // A new chief takes the top only after the old one steps down, and reports to no one.
    yield* chain(nico, { chief: false });
    yield* chain(ada, { chief: true });
    assert.deepEqual(yield* configOf(ada), {
      enabled: true,
      muteChildren: false,
      title: "Head of security",
      chief: true,
    });
  }).pipe(Effect.provide(layerTest)),
);

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  let commands = 0;
  const id = () => CommandId.make(`nuko:${(commands += 1)}`);
  const create = (threadId: ThreadId, botConfig: ThreadBotConfig, selection = modelSelection) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: id(),
      threadId,
      projectId: ProjectId.make("project:scratch"),
      title: threadId,
      modelSelection: selection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
      botConfig,
    });
  return {
    create,
    created: (threadId: ThreadId, botConfig: ThreadBotConfig, selection = modelSelection) =>
      Effect.exit(create(threadId, botConfig, selection)).pipe(Effect.map(Exit.isSuccess)),
    chain: (threadId: ThreadId, nukoBotChain: NukoBotChainUpdate) =>
      orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: id(),
        threadId,
        nukoBotChain,
      }),
    archive: (threadId: ThreadId) =>
      orchestrator.dispatch({ type: "thread.archive", commandId: id(), threadId }),
    unarchive: (threadId: ThreadId) =>
      orchestrator.dispatch({ type: "thread.unarchive", commandId: id(), threadId }),
    configOf: (threadId: ThreadId) =>
      projections.getThread(threadId).pipe(Effect.map((thread) => thread.botConfig)),
  };
});

const bot = { enabled: true, muteChildren: false } as const;
const named = (name: string) => ThreadId.make(`thread:${name}`);

it.effect("checks a Bot's place in the chain when it is created", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.create(named("nico"), { ...bot, chief: true });
    assert.isFalse(yield* t.created(named("second-chief"), { ...bot, chief: true }));
    assert.isFalse(yield* t.created(named("orphan"), { ...bot, reportsTo: named("nobody") }));
    yield* t.create(named("ada"), { ...bot, reportsTo: named("nico"), title: "Head of security" });
    assert.deepEqual(yield* t.configOf(named("ada")), {
      ...bot,
      reportsTo: named("nico"),
      title: "Head of security",
    });
    yield* t.archive(named("ada"));
    assert.isFalse(yield* t.created(named("bea"), { ...bot, reportsTo: named("ada") }));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("repairs a restored Bot instead of letting it break the chain", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    for (const name of ["nico", "ada", "bea", "cal"]) yield* t.create(named(name), bot);
    yield* t.chain(named("nico"), { chief: true });
    yield* t.chain(named("ada"), { reportsTo: named("cal") });
    yield* t.chain(named("bea"), { reportsTo: named("ada") });

    // Ada is archived, Cal now reports to Bea; restoring Ada would close Ada → Cal → Bea → Ada.
    yield* t.archive(named("ada"));
    yield* t.chain(named("cal"), { reportsTo: named("bea") });
    yield* t.unarchive(named("ada"));
    assert.deepEqual(yield* t.configOf(named("ada")), bot);

    // The archived chief comes back as an ordinary Bot when another took the top.
    yield* t.archive(named("nico"));
    yield* t.chain(named("cal"), { chief: true });
    yield* t.unarchive(named("nico"));
    assert.deepEqual(yield* t.configOf(named("nico")), bot);
    assert.deepEqual(yield* t.configOf(named("cal")), { ...bot, chief: true });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("saves notification settings and marks a failed-night message with its messagedAt", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* t.create(named("nico"), { ...bot, chief: true });
    const notifications = {
      message: "list",
      quietHours: { start: "22:00", end: "07:00", timeZone: "America/New_York" },
    } as const;
    yield* t.chain(named("nico"), { notifications });
    assert.deepEqual(yield* t.configOf(named("nico")), { ...bot, chief: true, notifications });
    const refused = (update: NukoBotChainUpdate) =>
      Effect.exit(t.chain(named("nico"), update)).pipe(Effect.map(Exit.isFailure));
    assert.isTrue(
      yield* refused({
        notifications: { quietHours: { start: "22:00", end: "07:00", timeZone: "Mars/Olympus" } },
      }),
    );
    // Only the server marks a message, and only together with messagedAt.
    assert.isTrue(yield* refused({ messagedKind: "failedNight" }));

    const messagedAt = "2026-11-28T08:00:00.000Z";
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("nuko:messaged"),
      threadId: named("nico"),
      botMessagedAt: messagedAt,
      nukoBotChain: { messagedKind: "failedNight" },
    });
    assert.deepEqual(yield* t.configOf(named("nico")), {
      ...bot,
      chief: true,
      notifications,
      messagedAt,
      messagedKind: "failedNight",
    });

    // A heartbeat's quiet message is marked list only; the next ordinary message clears it.
    assert.isTrue(yield* refused({ messagedListOnly: true }));
    const quietAt = "2026-11-28T09:00:00.000Z";
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("nuko:messaged-quiet"),
      threadId: named("nico"),
      botMessagedAt: quietAt,
      nukoBotChain: { messagedKind: null, messagedListOnly: true },
    });
    assert.isTrue((yield* t.configOf(named("nico")))?.messagedListOnly);
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("nuko:messaged-plain"),
      threadId: named("nico"),
      botMessagedAt: "2026-11-28T10:00:00.000Z",
      nukoBotChain: { messagedKind: null, messagedListOnly: null },
    });
    assert.isUndefined((yield* t.configOf(named("nico")))?.messagedListOnly);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a Bot's projects through the chain update, one entry at a time", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const app = {
      environmentId: EnvironmentId.make("environment:laptop"),
      projectId: ProjectId.make("app"),
    };
    const infra = {
      environmentId: EnvironmentId.make("environment:server"),
      projectId: ProjectId.make("infra"),
    };
    yield* t.create(named("ada"), bot);
    yield* t.chain(named("ada"), { addProject: app });
    yield* t.chain(named("ada"), { addProject: infra });
    yield* t.chain(named("ada"), { addProject: app });
    assert.deepEqual(yield* t.configOf(named("ada")), { ...bot, projects: [app, infra] });
    yield* t.chain(named("ada"), { removeProject: app });
    yield* t.chain(named("ada"), { removeProject: infra });
    // An empty list leaves the field out, so the Bot reads as an upstream Bot again.
    assert.deepEqual(yield* t.configOf(named("ada")), bot);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a Bot's goals one change at a time and refuses a change to a missing goal", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const goal = {
      id: "g1",
      text: "Keep the release notes current",
      priority: "normal",
      state: "open",
      setBy: "julio",
      createdAt: "2026-11-30T10:00:00.000Z",
      changedAt: "2026-11-30T10:00:00.000Z",
    } as const;
    yield* t.create(named("ada"), bot);
    yield* t.chain(named("ada"), { addGoal: goal });
    const changedAt = "2026-11-30T12:00:00.000Z";
    yield* t.chain(named("ada"), { changeGoal: { id: "g1", state: "done", changedAt } });
    assert.deepEqual(yield* t.configOf(named("ada")), {
      ...bot,
      goals: [{ ...goal, state: "done", revision: 1, changedAt }],
    });
    assert.isTrue(
      yield* t
        .chain(named("ada"), { changeGoal: { id: "gone", state: "done", changedAt } })
        .pipe(Effect.isFailure),
    );
    assert.isTrue(yield* t.chain(named("ada"), { addGoal: goal }).pipe(Effect.isFailure));
    yield* t.chain(named("ada"), { removeGoal: "g1" });
    assert.deepEqual(yield* t.configOf(named("ada")), bot);
    assert.isTrue(
      yield* t
        .chain(named("ada"), {
          addGoal: {
            ...goal,
            id: "g-secret",
            text: "Use ghp_abcdefghijklmnop1234567890",
          },
        })
        .pipe(Effect.isFailure),
    );
    assert.isTrue(
      yield* t
        .chain(named("ada"), {
          addGoal: {
            ...goal,
            id: "g-cred-cmd",
            verifyCommand: "cat ~/.ssh/id_rsa",
          },
        })
        .pipe(Effect.isFailure),
    );
    assert.isTrue(
      yield* t
        .create(named("bad-goals"), {
          ...bot,
          goals: [{ ...goal, id: "g-create-secret", criteria: "token=supersecret123" }],
        })
        .pipe(Effect.isFailure),
    );
    assert.isTrue(
      yield* t
        .create(named("dup-goals"), {
          ...bot,
          goals: [goal, goal],
        })
        .pipe(Effect.isFailure),
    );
    assert.isTrue(
      yield* t
        .create(named("many-goals"), {
          ...bot,
          goals: Array.from({ length: 21 }, (_, index) => ({ ...goal, id: `g-${index}` })),
        })
        .pipe(Effect.isFailure),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("only a settings-capable client can give or revoke Bot standing authority", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const id = named("nico");
    yield* t.create(id, bot);
    assert.isUndefined((yield* t.configOf(id))?.actsForMe);
    assert.isTrue(yield* t.chain(id, { actsForMe: true }).pipe(Effect.isFailure));
    assert.isTrue(
      yield* t.chain(id, { actsForMe: true }).pipe(nukoClientAuthorityEditor([]), Effect.isFailure),
    );
    yield* t.chain(id, { actsForMe: true }).pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.isTrue((yield* t.configOf(id))?.actsForMe);
    assert.isTrue(yield* t.chain(id, { actsForMe: false }).pipe(Effect.isFailure));
    yield* t.chain(id, { actsForMe: false }).pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.isUndefined((yield* t.configOf(id))?.actsForMe);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a Bot's tools need the settings grant from a client, and a page save on an older set is refused",
  () =>
    Effect.gen(function* () {
      const t = yield* harness;
      const id = named("nico");
      yield* t.create(id, bot);
      const land = { skills: [{ name: "land", from: { kind: "machine" as const } }] };
      const seed = { skills: [{ name: "seed", from: { kind: "machine" as const } }] };
      assert.isTrue(
        yield* t.chain(id, { tools: land }).pipe(nukoClientAuthorityEditor([]), Effect.isFailure),
      );
      yield* t.chain(id, { tools: land }).pipe(nukoClientAuthorityEditor(["settings:write"]));
      assert.deepEqual((yield* t.configOf(id))?.tools, land);
      // A device edited the Bot's tools when it had none; another device has saved `land` since.
      assert.isTrue(yield* t.chain(id, { tools: seed, toolsBase: null }).pipe(Effect.isFailure));
      yield* t.chain(id, { tools: seed, toolsBase: land });
      assert.deepEqual((yield* t.configOf(id))?.tools, seed);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("saves tool changes made at once by name, so neither undoes the other", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const chiefId = ThreadId.make("chief");
    const id = named("report");
    yield* t.create(chiefId, { ...bot, chief: true });
    yield* t.create(id, { ...bot, reportsTo: chiefId });
    const server = (name: string) => ({ name, from: { kind: "nuko" as const } });
    yield* t.chain(id, { tools: { mcpServers: [server("linear")] } });
    // The Bot's own change, its chief's and a removal, each made on the same saved set.
    const deferred = makeNukoDeferredBotTools();
    const saveTarget = {
      dispatch: orchestrator.dispatch,
      read: t.configOf(id).pipe(
        Effect.map((config) => ({ tools: config?.tools, home: config?.homeProject })),
        Effect.orElseSucceed(() => undefined),
      ),
      homeSkills: () => Effect.succeed([]),
      tell: () => Effect.void,
    };
    deferred.add(id, { add: { mcpServers: [server("sentry")] } }, id);
    const chief = deferred.add(
      id,
      { add: { mcpServers: [server("behest")] } },
      ThreadId.make("chief"),
    );
    yield* Effect.all(
      [
        deferred.save(id, saveTarget),
        deferred.save(id, saveTarget),
        t.chain(id, { toolsChange: { remove: { mcpServers: [server("linear")] } } }),
      ],
      { concurrency: "unbounded" },
    );
    assert.sameDeepMembers(
      [...((yield* t.configOf(id))?.tools?.mcpServers ?? [])],
      [server("sentry"), server("behest")],
    );
    assert.deepEqual(deferred.queued(id), []);
    assert.isUndefined(chief.refused);
    // A page edit made before those saves keeps them; an older server would use its set and base.
    yield* t
      .chain(id, {
        toolsChange: { add: { mcpServers: [server("github")] } },
        tools: { mcpServers: [server("linear"), server("github")] },
        toolsBase: { mcpServers: [server("linear")] },
      })
      .pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.sameDeepMembers(
      [...((yield* t.configOf(id))?.tools?.mcpServers ?? [])],
      [server("sentry"), server("behest"), server("github")],
    );
    // A page edit whose set would be over a limit sends the base alone, for an older server to
    // refuse; this one saves the names.
    yield* t
      .chain(id, {
        toolsChange: { add: { mcpServers: [server("jira")] } },
        toolsBase: { mcpServers: [server("linear")] },
      })
      .pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.sameDeepMembers(
      [...((yield* t.configOf(id))?.tools?.mcpServers ?? [])],
      [server("sentry"), server("behest"), server("github"), server("jira")],
    );
    // One more server than a Bot may name is refused for good, with the reason, and not left queued.
    const tooMany = deferred.add(
      id,
      { add: { mcpServers: Array.from({ length: 18 }, (_, index) => server(`extra-${index}`)) } },
      id,
    );
    yield* deferred.save(id, saveTarget);
    assert.strictEqual(tooMany.refused, "A Bot names at most 20 MCP servers.");
    assert.deepEqual(deferred.queued(id), []);
    assert.lengthOf((yield* t.configOf(id))?.tools?.mcpServers ?? [], 4);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a tools change made for a home project the Bot no longer has", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const id = named("homeless");
    yield* t.create(id, bot);
    const app = { environmentId: EnvironmentId.make("env:here"), projectId: ProjectId.make("app") };
    const linear = { name: "linear", from: { kind: "nuko" as const } };
    const refusal = yield* Effect.flip(
      t.chain(id, { toolsChange: { add: { mcpServers: [linear] }, whenHome: app } }),
    );
    assert.include(
      String((refusal as { readonly cause?: unknown }).cause),
      "The tools change was refused: The Bot's home project changed",
    );
    assert.isUndefined((yield* t.configOf(id))?.tools);
    // Made for no home, which it still has: saved.
    yield* t.chain(id, { toolsChange: { add: { mcpServers: [linear] }, whenHome: null } });
    assert.deepEqual((yield* t.configOf(id))?.tools, { mcpServers: [linear] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("only the server sets whether a Bot's tools need you", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const id = named("nico");
    yield* t.create(id, bot);
    const needYou = { count: 2, since: "2026-12-01T00:00:00.000Z" };
    assert.isTrue(
      yield* t
        .chain(id, { toolsNeedYou: needYou })
        .pipe(nukoClientAuthorityEditor(["settings:write"]), Effect.isFailure),
    );
    yield* t.chain(id, { toolsNeedYou: needYou });
    assert.deepEqual((yield* t.configOf(id))?.toolsNeedYou, needYou);
    assert.isTrue(
      yield* t
        .chain(id, { toolsNeedYou: null })
        .pipe(nukoClientAuthorityEditor(["settings:write"]), Effect.isFailure),
    );
    assert.isFalse(
      yield* t
        .created(named("forged"), { ...bot, toolsNeedYou: needYou })
        .pipe(nukoClientAuthorityEditor(["settings:write"])),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a client needs the providers grant to give a Bot new secret names", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const id = named("nico");
    yield* t.create(id, bot);
    const withSecret = { secrets: ["LINEAR_TOKEN"] };
    assert.isTrue(
      yield* t
        .chain(id, { tools: withSecret })
        .pipe(nukoClientAuthorityEditor(["settings:write"]), Effect.isFailure),
    );
    yield* t
      .chain(id, { tools: withSecret })
      .pipe(nukoClientAuthorityEditor(["settings:write", "providers:manage"]));
    // Keeping or removing names it already has needs no providers grant.
    const both = { ...withSecret, skills: [{ name: "land", from: { kind: "machine" as const } }] };
    yield* t.chain(id, { tools: both }).pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.deepEqual((yield* t.configOf(id))?.tools, both);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("marks a Bot named once its title changes, and only then", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* t.create(named("penny"), bot);
    yield* t.chain(named("penny"), { title: "Bookkeeper" });
    assert.isUndefined((yield* t.configOf(named("penny")))?.named);
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("nuko:rename-penny"),
      threadId: named("penny"),
      title: "Penny",
    });
    assert.deepEqual(yield* t.configOf(named("penny")), {
      ...bot,
      title: "Bookkeeper",
      named: true,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses saving a queued pick whose project is deleted while another add is placed", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const now = yield* DateTime.now;
    const here = EnvironmentId.make("env:here");
    const first = ProjectId.make("project:first");
    const second = ProjectId.make("project:second");
    const occurredAt = DateTime.formatIso(now);
    const addProject = (projectId: ProjectId, title: string, workspaceRoot: string) => {
      const commandId = CommandId.make(`create:${projectId}`);
      return eventSink.commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: {
          eventId: EventId.make(`evt-create:${projectId}`),
          type: "project.created",
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt,
          commandId,
          causationEventId: null,
          correlationId: commandId,
          metadata: {},
          payload: {
            projectId,
            title,
            workspaceRoot,
            defaultModelSelection: null,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            createdAt: occurredAt,
            updatedAt: occurredAt,
          },
        },
      });
    };
    const deleteProject = (projectId: ProjectId) => {
      const commandId = CommandId.make(`delete:${projectId}`);
      return eventSink.commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.delete",
        acceptedAt: now,
        event: {
          eventId: EventId.make(`evt-delete:${projectId}`),
          type: "project.deleted",
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt,
          commandId,
          causationEventId: null,
          correlationId: commandId,
          metadata: {},
          payload: { projectId, deletedAt: occurredAt },
        },
      });
    };
    yield* addProject(first, "acme/first", "/work/first");
    yield* addProject(second, "acme/second", "/work/second");

    const id = named("report-del-project");
    const chief = named("chief-del-project");
    yield* t.create(chief, { ...bot, chief: true });
    yield* t.create(id, { ...bot, reportsTo: chief });
    const linear = {
      name: "linear",
      from: { kind: "project" as const, project: { environmentId: here, projectId: first } },
    };
    const sentry = {
      name: "sentry",
      from: { kind: "project" as const, project: { environmentId: here, projectId: second } },
    };

    const deferred = makeNukoDeferredBotTools();
    const notices: Array<NukoToolsNotice> = [];
    let deletedFirst = false;
    const firstItem = deferred.add(id, { add: { mcpServers: [linear] } }, chief, {
      given: { mcpServers: [linear] },
    });
    const secondItem = deferred.add(id, { add: { mcpServers: [sentry] } }, chief, {
      given: { mcpServers: [sentry] },
    });
    yield* deferred.save(id, {
      dispatch: orchestrator.dispatch,
      read: t.configOf(id).pipe(
        Effect.map((config) => ({ tools: config?.tools, home: config?.homeProject })),
        Effect.orElseSucceed(() => undefined),
      ),
      homeSkills: () => Effect.succeed([]),
      tell: (notice) => Effect.sync(() => void notices.push(notice)),
      place: (given: NukoBotTools) =>
        Effect.gen(function* () {
          const ref = given.mcpServers?.[0];
          if (
            ref !== undefined &&
            ref.from.kind === "project" &&
            ref.from.project.projectId === second &&
            !deletedFirst
          ) {
            deletedFirst = true;
            // The first add's project is deleted while the second add's sources are read.
            yield* deleteProject(first);
          }
          if (ref !== undefined && ref.from.kind === "project") {
            const row = yield* projects.get(ref.from.project.projectId);
            if (Option.isNone(row)) {
              return `Project ${ref.from.project.projectId} is no longer on this machine, so names from it can't be saved.`;
            }
          }
          return { change: { add: given }, moved: [], nowhere: {} };
        }).pipe(Effect.orDie),
    });

    // Only the live project's pick saves; the deleted project's pick is refused and reported.
    assert.deepEqual((yield* t.configOf(id))?.tools, { mcpServers: [sentry] });
    assert.include(firstItem.refused ?? "", "no longer on this machine");
    assert.isUndefined(secondItem.refused);
    assert.lengthOf(notices, 1);
    assert.strictEqual(notices[0]!.requestedBy, chief);
    // Creating a new Bot with a deleted project's pick is refused by the orchestrator too.
    assert.isFalse(
      yield* t.created(named("born-gone"), { ...bot, tools: { mcpServers: [linear] } }),
    );
    // Keeping an already-saved pick after its project is deleted still allows other tool edits.
    yield* deleteProject(second);
    const nukoServer = { name: "behest", from: { kind: "nuko" as const } };
    yield* t.chain(id, { toolsChange: { add: { mcpServers: [nukoServer] } } });
    assert.sameDeepMembers(
      [...((yield* t.configOf(id))?.tools?.mcpServers ?? [])],
      [sentry, nukoServer],
    );
    // Even if a project is deleted after planning, EventSink rejects inside the write transaction.
    const commitRejection = yield* eventSink.commitCommand({
      commandId: CommandId.make("tx-deleted-project"),
      threadId: id,
      commandType: "thread.metadata.update",
      acceptedAt: now,
      events: [],
      effects: [],
      nukoCommitGuard: {
        projectIds: [first],
        refusalPrefix: "The tools change was refused: ",
      },
    });
    assert.strictEqual(commitRejection.receipt.status, "rejected");
    assert.isFalse(commitRejection.committed);
    assert.include(
      commitRejection.receipt.error ?? "",
      "The tools change was refused: Project project:first is no longer on this machine",
    );
    // Creating a Bot with a deleted local homeProject is refused even when its tools set is empty.
    assert.isFalse(
      yield* t.created(named("born-home-gone"), {
        ...bot,
        homeProject: { environmentId: here, projectId: first },
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "refuses a former manager's queued tool edit after the report moves under another Bot",
  () =>
    Effect.gen(function* () {
      const t = yield* harness;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const chief = named("chain-chief");
      const managerA = named("manager-a");
      const managerB = named("manager-b");
      const report = named("moved-report");
      yield* t.create(chief, { ...bot, chief: true });
      yield* t.create(managerA, { ...bot, reportsTo: chief });
      yield* t.create(managerB, { ...bot, reportsTo: chief });
      yield* t.create(report, { ...bot, reportsTo: managerA });

      const linear = { name: "linear", from: { kind: "nuko" as const } };
      const sentry = { name: "sentry", from: { kind: "nuko" as const } };
      const deferred = makeNukoDeferredBotTools();
      const notices: Array<NukoToolsNotice> = [];
      const fromA = deferred.add(report, { add: { mcpServers: [linear] } }, managerA);
      // Julio moves the report under managerB before the queued edit saves.
      yield* t.chain(report, { reportsTo: managerB });
      const fromB = deferred.add(report, { add: { mcpServers: [sentry] } }, managerB);

      // Without canChange, the orchestrator itself refuses under nukoWithChainLock; with canChange,
      // only the former manager's edit is dropped and the new manager's edit still saves.
      const refusedDirect = yield* Effect.flip(
        t.chain(report, {
          toolsChange: { add: { mcpServers: [linear] }, requestedBy: [managerA] },
        }),
      );
      assert.include(
        String((refusedDirect as { readonly cause?: unknown }).cause),
        `no longer reports to ${managerA}`,
      );

      let reportManager: ThreadId = managerB;
      yield* deferred.save(report, {
        dispatch: orchestrator.dispatch,
        read: t.configOf(report).pipe(
          Effect.map((config) => ({ tools: config?.tools, home: config?.homeProject })),
          Effect.orElseSucceed(() => undefined),
        ),
        homeSkills: () => Effect.succeed([]),
        tell: (notice) => Effect.sync(() => void notices.push(notice)),
        canChange: (requestedBy) =>
          Effect.succeed(requestedBy === reportManager || requestedBy === chief),
      });
      assert.deepEqual((yield* t.configOf(report))?.tools, { mcpServers: [sentry] });
      assert.include(fromA.refused ?? "", `no longer reports to ${managerA}`);
      assert.isUndefined(fromB.refused);
      assert.lengthOf(notices, 1);
      assert.strictEqual(notices[0]!.requestedBy, managerA);
      reportManager = managerA;
      assert.isDefined(reportManager);

      // Even if a non-chief manager is archived after planning and without the Bot chain lock,
      // EventSink rejects the queued save inside its commit transaction.
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* t.archive(managerB);
      const archivedRejection = yield* eventSink.commitCommand({
        commandId: CommandId.make("tx-archived-manager"),
        threadId: report,
        commandType: "thread.metadata.update",
        acceptedAt: now,
        events: [],
        effects: [],
        nukoCommitGuard: {
          managers: [managerB],
          refusalPrefix: "The tools change was refused: ",
        },
      });
      assert.strictEqual(archivedRejection.receipt.status, "rejected");
      assert.isFalse(archivedRejection.committed);
      assert.include(
        archivedRejection.receipt.error ?? "",
        `The tools change was refused: Bot ${report} no longer reports to ${managerB}`,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "refuses page saves and Bot creation that displace a Claude home skill by link folder",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const t = yield* harness;
        const eventSink = yield* EventSink.EventSinkV2;
        const fileSystem = yield* FileSystem.FileSystem;
        const now = yield* DateTime.now;
        const occurredAt = DateTime.formatIso(now);
        const here = EnvironmentId.make("env:here");
        const homeRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-chain-home-" });
        const libRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-chain-lib-" });
        const writeSkill = (dir: string, name: string) =>
          fileSystem
            .makeDirectory(dir, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  `${dir}/SKILL.md`,
                  `---\nname: ${name}\n---\nDo ${name}.\n`,
                ),
              ),
            );
        // Non-native home skill on Claude (.agents/skills) linked by folder name.
        yield* writeSkill(`${homeRoot}/.agents/skills/review`, "review");
        yield* writeSkill(`${homeRoot}/.agents/skills/caf\u00e9`, "cafe-home");
        // Picked skills in another project whose folders clash case-insensitively and by NFC/NFD.
        yield* writeSkill(`${libRoot}/.claude/skills/Review`, "lint");
        yield* writeSkill(`${libRoot}/.claude/skills/cafe\u0301`, "brew");

        const register = (projectId: ProjectId, title: string, workspaceRoot: string) => {
          const commandId = CommandId.make(`create:${projectId}`);
          return eventSink.commitProjectCommand({
            commandId,
            projectId,
            commandType: "project.create",
            acceptedAt: now,
            event: {
              eventId: EventId.make(`evt-create:${projectId}`),
              type: "project.created",
              aggregateKind: "project",
              aggregateId: projectId,
              occurredAt,
              commandId,
              causationEventId: null,
              correlationId: commandId,
              metadata: {},
              payload: {
                projectId,
                title,
                workspaceRoot,
                defaultModelSelection: null,
                faviconPath: null,
                projectIcon: null,
                scripts: [],
                createdAt: occurredAt,
                updatedAt: occurredAt,
              },
            },
          });
        };
        const homeId = ProjectId.make("project:claude-home");
        const libId = ProjectId.make("project:claude-lib");
        yield* register(homeId, "acme/home", homeRoot);
        yield* register(libId, "acme/lib", libRoot);

        const homeProject = { environmentId: here, projectId: homeId };
        const fromLib = {
          kind: "project" as const,
          project: { environmentId: here, projectId: libId },
        };
        const id = named("claude-bot");
        yield* t.create(id, { ...bot, homeProject }, claudeModelSelection);

        // Page save adding a case-colliding folder is refused under the command lock.
        const caseRefusal = yield* Effect.flip(
          t.chain(id, { tools: { skills: [{ name: "lint", from: fromLib }] } }),
        );
        assert.include(
          String((caseRefusal as { readonly cause?: unknown }).cause),
          "stop the home project's skill review from loading",
        );
        // Page save adding a Unicode NFC/NFD-colliding folder is refused too.
        const nfdRefusal = yield* Effect.flip(
          t.chain(id, { tools: { skills: [{ name: "brew", from: fromLib }] } }),
        );
        assert.include(
          String((nfdRefusal as { readonly cause?: unknown }).cause),
          "stop the home project's skill cafe-home from loading",
        );
        // Creating a new Claude Bot with a folder-colliding pick is refused too.
        assert.isFalse(
          yield* t.created(
            named("claude-bot-clash"),
            { ...bot, homeProject, tools: { skills: [{ name: "lint", from: fromLib }] } },
            claudeModelSelection,
          ),
        );
        // A machine skill found only in a configured provider instance's HOME override is caught
        // by the same save guard when its link folder would displace a Claude home skill.
        const emptyHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-chain-empty-" });
        const cursorHome = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-chain-cursor-",
        });
        // Cursor names skills by folder, so "CAFÉ" differs in name from home skill "cafe-home"
        // while colliding with its normalized link folder "café".
        yield* writeSkill(`${cursorHome}/.cursor/skills/CAF\u00c9`, "ignored-by-cursor");
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          providerInstances: {
            [ProviderInstanceId.make("cursor_alt")]: {
              driver: ProviderDriverKind.make("cursor"),
              enabled: true,
              environment: [{ name: "HOME", value: cursorHome, sensitive: false }],
            },
          },
        });
        const configuredMachineRefusal = yield* Effect.flip(
          t
            .chain(id, {
              tools: { skills: [{ name: "CAF\u00c9", from: { kind: "machine" } }] },
            })
            .pipe(
              Effect.provideService(HostProcess.HomeDirectory, emptyHome),
              Effect.provideService(HostProcess.Environment, { HOME: emptyHome }),
            ),
        );
        assert.include(
          String((configuredMachineRefusal as { readonly cause?: unknown }).cause),
          "stop the home project's skill cafe-home from loading",
        );
      }),
    ).pipe(Effect.provide(Layer.merge(layerTest, NodeFileSystem.layer))),
);
