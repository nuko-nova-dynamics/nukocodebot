import { nukoClientAuthorityEditor } from "./actsForMe.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import type { NukoBotChainUpdate } from "@t3tools/contracts/nuko";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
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
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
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
      setBy: "owner",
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

it.effect("only a settings-capable client can add, change or remove approval rules", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const id = named("rules");
    yield* t.create(id, bot);
    const rule = {
      id: "r1",
      kind: "allow" as const,
      text: "Running the test suite",
      createdAt: "2026-12-01T10:00:00.000Z",
    };
    // A Bot's own tools run on the server with no grant; a client without settings has none.
    assert.isTrue(yield* t.chain(id, { addApprovalRule: rule }).pipe(Effect.isFailure));
    assert.isTrue(
      yield* t
        .chain(id, { addApprovalRule: rule })
        .pipe(nukoClientAuthorityEditor(["orchestration:operate"]), Effect.isFailure),
    );
    yield* t
      .chain(id, { addApprovalRule: rule })
      .pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.deepEqual((yield* t.configOf(id))?.approvalRules, [rule]);
    assert.isTrue(
      yield* t.chain(id, { changeApprovalRule: { id: "r1", kind: "ask" } }).pipe(Effect.isFailure),
    );
    assert.isTrue(yield* t.chain(id, { removeApprovalRule: "r1" }).pipe(Effect.isFailure));
    yield* t
      .chain(id, { changeApprovalRule: { id: "r1", kind: "ask" } })
      .pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.strictEqual((yield* t.configOf(id))?.approvalRules?.[0]?.kind, "ask");
    yield* t
      .chain(id, { removeApprovalRule: "r1" })
      .pipe(nukoClientAuthorityEditor(["settings:write"]));
    assert.isUndefined((yield* t.configOf(id))?.approvalRules);
    assert.isTrue(
      yield* t
        .create(named("born-with-rules"), { ...bot, approvalRules: [rule] })
        .pipe(nukoClientAuthorityEditor(["settings:write"]), Effect.isFailure),
    );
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

it.effect("refuses a former manager's requestedBy tools change after the report moves", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const chief = named("chain-chief");
    const managerA = named("manager-a");
    const managerB = named("manager-b");
    const report = named("moved-report");
    yield* t.create(chief, { ...bot, chief: true });
    yield* t.create(managerA, { ...bot, reportsTo: chief });
    yield* t.create(managerB, { ...bot, reportsTo: chief });
    yield* t.create(report, { ...bot, reportsTo: managerA });
    yield* t.chain(report, { reportsTo: managerB });
    const linear = { name: "linear", from: { kind: "nuko" as const } };
    const refused = yield* Effect.flip(
      t.chain(report, {
        toolsChange: { add: { mcpServers: [linear] }, requestedBy: [managerA] },
      }),
    );
    assert.include(
      String((refused as { readonly cause?: unknown }).cause),
      `no longer reports to ${managerA}`,
    );
  }).pipe(Effect.provide(layerTest)),
);
