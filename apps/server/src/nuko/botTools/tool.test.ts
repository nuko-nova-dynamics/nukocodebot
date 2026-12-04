import { assert, it } from "@effect/vitest";
import {
  applyNukoBotChainUpdate,
  EnvironmentId,
  type NukoBotTools,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { describe } from "vite-plus/test";

import { makeOrchestration, provideBots } from "../../bots/BotTestkit.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../project/ProjectService.ts";
import { NUKO_TOOLS_HOME_CHANGED, nukoHomeSessionsEnd } from "../botHome.ts";
import {
  makeNukoDeferredBotTools,
  NukoDeferredBotTools,
  nukoToolsRefusalTeller,
} from "./deferred.ts";
import { nukoPlaceAdd } from "./place.ts";
import { nukoPlaceBotTools, type NukoToolInventory } from "./resolve.ts";
import { NukoBotToolsService } from "./tag.ts";
import { nukoTestBotRun } from "../testing/botRun.ts";
import { nukoBotToolsUpdateAction } from "./tool.ts";

const here = EnvironmentId.make("env:here");
const chiefId = ThreadId.make("bot-chief");
const reportId = ThreadId.make("bot-report");
const deepId = ThreadId.make("bot-deep");
const peerId = ThreadId.make("bot-peer");
const server = (name: string) => ({ name, from: { kind: "nuko" as const } });
const behest = { name: "behest", from: { kind: "nuko" } } as const;
const sentry = { name: "sentry", from: { kind: "nuko" } } as const;

const bot = (fields: Partial<ThreadBotConfig>) =>
  ({ enabled: true, muteChildren: false, ...fields }) as ThreadBotConfig;

/** The Bot chain updates the orchestrator saved, in order. */
const sentChanges = (orchestration: ReturnType<typeof makeOrchestration>) =>
  orchestration.dispatched.map((command) =>
    command.type === "thread.metadata.update" ? command.nukoBotChain : undefined,
  );

const WAIT = "Stop the Bot's current turn, then change its skills and tools.";
type Moment =
  | "before the chief reads the report"
  | "after it reads the report"
  | "as its save is refused";

/**
 * A chief in Julio's turn and Bots under it. Dispatch saves tools as the orchestrator does: one
 * command at a time, names added to and removed from the set saved at that moment, and refused
 * while the Bot is in a turn. `hooks` run at the points where another save can land.
 */
const chain = (
  hooks: {
    /** After a read of the report has taken its copy, so the reader holds the older one. */
    readonly onReportRead?: () => Effect.Effect<void>;
    readonly onRefused?: () => Effect.Effect<void>;
    /** While the tool looks up where each name is, before it validates and saves. */
    readonly onPlace?: () => Effect.Effect<void>;
    /** Before a read of the report takes its copy. */
    readonly beforeReportRead?: () => Effect.Effect<void>;
    readonly placed?: (tools: NukoBotTools) => unknown;
  } = {},
) => {
  const orchestration = makeOrchestration();
  /** Bots whose active run Julio only steered: nothing of his started it. */
  const onlySteered = new Set<ThreadId>();
  orchestration.addThread(chiefId, {
    botConfig: bot({ chief: true }),
    activeRunId: RunId.make("run-julio"),
  });
  orchestration.addThread(reportId, { botConfig: bot({ reportsTo: chiefId }) });
  orchestration.addThread(deepId, { botConfig: bot({ reportsTo: reportId }) });
  orchestration.addThread(peerId, { botConfig: bot({ reportsTo: reportId }) });
  const dispatch: ThreadManagementService.ThreadManagementService["Service"]["dispatch"] = (
    command,
  ) =>
    Effect.suspend(() => {
      if (command.type !== "thread.metadata.update" || command.nukoBotChain === undefined)
        return Effect.die("Only tool changes are sent here.");
      const thread = orchestration.threads.get(command.threadId)!;
      if (thread.deletedAt !== null)
        return Effect.fail(
          new Orchestrator.OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Thread ${command.threadId} is deleted.`,
          }),
        );
      if (thread.activeRunId !== null && nukoHomeSessionsEnd(thread as never, command.nukoBotChain))
        return (hooks.onRefused?.() ?? Effect.void).pipe(
          Effect.andThen(
            Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: WAIT,
              }),
            ),
          ),
        );
      orchestration.dispatched.push(command as never);
      thread.botConfig = applyNukoBotChainUpdate(thread.botConfig!, command.nukoBotChain);
      return Effect.succeed({ sequence: orchestration.dispatched.length, storedEvents: [] });
    });
  /** Messages sent to a Bot's thread: the refusals of changes it was told would apply. */
  const sent: Array<ThreadManagementService.ThreadManagementSendInput> = [];
  const threadsImpl: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {
    sendToThread: (input) =>
      Effect.sync(() => {
        sent.push(input);
        return {} as ThreadManagementService.ThreadManagementSendResult;
      }),
    getThreadShell: (threadId) =>
      Effect.suspend(() =>
        threadId === reportId ? (hooks.beforeReportRead?.() ?? Effect.void) : Effect.void,
      ).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const thread = orchestration.threads.get(threadId);
            // A copy, as a read of the projection is: a later save does not change it.
            const copy = (thread === undefined ? null : { ...thread }) as never;
            return (
              threadId === reportId ? (hooks.onReportRead?.() ?? Effect.void) : Effect.void
            ).pipe(Effect.as(copy));
          }),
        ),
      ),
    // Julio's message started the thread's active run, unless a notification did and he steered it.
    getThreadRecords: (threadId) =>
      Effect.sync(() => {
        const runId = orchestration.threads.get(threadId)?.activeRunId ?? null;
        if (runId === null) return { messages: [], runs: [], turnItems: [] } as never;
        return onlySteered.has(threadId)
          ? nukoTestBotRun({ threadId, runId, start: null, steer: {} })
          : nukoTestBotRun({ threadId, runId });
      }),
    dispatch,
  };
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)(threadsImpl);
  const service = Layer.mock(NukoBotToolsService)({
    placeNames: (tools: NukoBotTools) =>
      (hooks.onPlace?.() ?? Effect.void).pipe(
        Effect.as(
          (hooks.placed?.(tools) ?? { tools, moved: [], refusal: null, nowhere: {} }) as {
            tools: NukoBotTools;
            moved: [];
            refusal: null;
            nowhere: NukoBotTools;
          },
        ),
      ),
    projectTools: () => Effect.succeed({ skills: [], mcpServers: [] }),
    inspect: () =>
      Effect.succeed({
        environmentId: here,
        checkedAt: "2026-12-03T00:00:00.000Z",
        driver: "claudeAgent",
        checks: [],
        refusal: null,
        choices: { skills: [], mcpServers: [] },
      } as never),
  });
  const update = (
    callerId: ThreadId,
    botThreadId: ThreadId | undefined,
    action: "add" | "remove" = "add",
    server = "behest",
    names: Partial<Parameters<typeof nukoBotToolsUpdateAction>[0]> = {
      mcpServers: [{ name: server, from: "nuko" }],
    },
  ) =>
    nukoBotToolsUpdateAction({
      action,
      ...(botThreadId === undefined ? {} : { botThreadId }),
      ...names,
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: here,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "tools-test",
        client: undefined,
        thread: {
          threadId: callerId,
          providerSessionId: `provider-${callerId}`,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
    );
  const deferred = makeNukoDeferredBotTools();
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(NukoDeferredBotTools, deferred),
      Effect.provide(service),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  /** The Bot's turn ends: it has no run, and the reactor saves what waited (botHomeMoves.ts). */
  const settle = (threadId: ThreadId) =>
    Effect.suspend(() => {
      orchestration.threads.get(threadId)!.activeRunId = null;
      return deferred.save(threadId, {
        dispatch,
        read: Effect.sync(() => {
          const thread = orchestration.threads.get(threadId);
          return thread === undefined || thread.deletedAt !== null
            ? null
            : { tools: thread.botConfig?.tools, home: thread.botConfig?.homeProject };
        }),
        homeSkills: () => Effect.succeed([]),
        tell: nukoToolsRefusalTeller(
          threadsImpl as ThreadManagementService.ThreadManagementService["Service"],
        ),
        place: (given, home) =>
          nukoPlaceAdd({ threadId }, given, home).pipe(
            Effect.catch((error) => Effect.succeed(error.message)),
          ),
      });
    });
  return { orchestration, update, provide, deferred, settle, sent, onlySteered };
};

describe("t3_bot_tools_update with botThreadId", () => {
  it.effect("changes a report's tools in Julio's turn and refuses a Bot that is not one", () => {
    const { orchestration, update, provide } = chain();
    const toolsOf = (id: ThreadId) => orchestration.threads.get(id)?.botConfig?.tools;
    return provide(
      Effect.gen(function* () {
        // A direct report with no turn running takes the change at once.
        const direct = yield* update(chiefId, reportId);
        assert.isUndefined(direct.appliesAfterThisTurn);
        assert.deepStrictEqual(toolsOf(reportId)?.mcpServers, [behest]);
        // Removing it and adding it again in the same turn leaves it added.
        yield* update(chiefId, reportId, "remove");
        assert.isUndefined(toolsOf(reportId));
        yield* update(chiefId, reportId);
        assert.deepStrictEqual(toolsOf(reportId)?.mcpServers, [behest]);
        // So does a Bot reporting through another.
        yield* update(chiefId, deepId);
        assert.deepStrictEqual(toolsOf(deepId)?.mcpServers, [behest]);
        // A Bot that reports elsewhere is refused, and keeps its tools.
        orchestration.threads.get(deepId)!.activeRunId = RunId.make("run-deep");
        const refused = yield* Effect.flip(update(deepId, peerId));
        assert.strictEqual(refused.code, "capability_denied");
        assert.isUndefined(toolsOf(peerId));
      }),
    );
  });

  // nuko: regression: every message in the run was Julio's, so a run he only steered passed as his
  // turn though his message did not start it.
  it.effect("refuses a tools change in a run Julio only steered", () => {
    const { orchestration, update, provide, onlySteered } = chain();
    onlySteered.add(chiefId);
    return provide(
      Effect.gen(function* () {
        const refused = yield* Effect.flip(update(chiefId, reportId));
        assert.include(refused.message, "Only a turn Julio's own message started");
        assert.isUndefined(orchestration.threads.get(reportId)?.botConfig?.tools);
      }),
    );
  });

  // The report added sentry in its own turn, which ends while the chief adds behest.
  it.effect.each<Moment>([
    "before the chief reads the report",
    "after it reads the report",
    "as its save is refused",
  ])("keeps the report's own change and the chief's when its turn ends %s", (moment) => {
    // Reads of the report during the chief's call: who it reports to, then the report itself.
    let reads: number | undefined;
    let settling: Fiber.Fiber<void> | undefined;
    const world: ReturnType<typeof chain> = chain({
      onReportRead: () =>
        Effect.suspend(() => {
          if (reads === undefined) return Effect.void;
          reads += 1;
          // Its turn ends before the chief reads the report it changes.
          if (moment === "before the chief reads the report" && reads === 1)
            return world.settle(reportId);
          // The chief holds a copy without the report's own change, which is saved next.
          if (moment === "after it reads the report" && reads === 2) return world.settle(reportId);
          return Effect.void;
        }),
      // The turn ends the moment the chief's save is refused for it; its save waits for the lock.
      onRefused: () =>
        moment !== "as its save is refused" || reads === undefined || settling !== undefined
          ? Effect.void
          : Effect.forkChild(world.settle(reportId)).pipe(
              Effect.tap((fiber) => Effect.sync(() => (settling = fiber))),
              Effect.asVoid,
            ),
    });
    const { orchestration, update, provide, deferred } = world;
    orchestration.threads.get(reportId)!.activeRunId = RunId.make("run-report");
    return provide(
      Effect.gen(function* () {
        const own = yield* update(reportId, undefined, "add", "sentry").pipe(
          Effect.provideService(NukoDeferredBotTools, deferred),
        );
        assert.isTrue(own.appliesAfterThisTurn);
        reads = 0;
        const chiefs = yield* update(chiefId, reportId);
        assert.isAbove(reads, 1);
        if (moment === "as its save is refused") {
          assert.isTrue(chiefs.appliesAfterThisTurn);
          yield* Fiber.join(settling!);
        } else {
          assert.isUndefined(chiefs.appliesAfterThisTurn);
        }
        assert.deepStrictEqual(orchestration.threads.get(reportId)?.botConfig?.tools, {
          mcpServers: [sentry, behest],
        });
        assert.deepStrictEqual(deferred.queued(reportId), []);
        // Each change was saved once, as its names alone; a turn end saves all that waited at once.
        assert.deepStrictEqual(
          sentChanges(orchestration),
          moment === "as its save is refused"
            ? [{ toolsChange: { add: { mcpServers: [sentry, behest] }, requestedBy: [chiefId] } }]
            : [
                { toolsChange: { add: { mcpServers: [sentry] } } },
                { toolsChange: { add: { mcpServers: [behest] }, requestedBy: [chiefId] } },
              ],
        );
      }),
    );
  });

  it.effect("saves an add and a later remove that waited as one change, so no turn has it", () => {
    const { orchestration, update, provide, deferred, settle } = chain();
    orchestration.threads.get(reportId)!.activeRunId = RunId.make("run-report");
    return provide(
      Effect.gen(function* () {
        const added = yield* update(chiefId, reportId);
        const removed = yield* update(chiefId, reportId, "remove");
        assert.isTrue(added.appliesAfterThisTurn);
        // Together they change nothing, so the one save goes through at once, busy or not.
        assert.isUndefined(removed.appliesAfterThisTurn);
        yield* settle(reportId);
        // One command, which never adds behest, so no turn ever has it.
        assert.deepStrictEqual(sentChanges(orchestration), [
          { toolsChange: { remove: { mcpServers: [behest] }, requestedBy: [chiefId] } },
        ]);
        assert.isUndefined(orchestration.threads.get(reportId)?.botConfig?.tools);
        assert.deepStrictEqual(deferred.queued(reportId), []);
      }),
    );
  });

  it.effect("checks the limit on the tools and waiting changes it read together", () => {
    const servers = Array.from({ length: 20 }, (_, index) => ({
      name: index === 0 ? "sentry" : `server-${index}`,
      from: { kind: "nuko" as const },
    }));
    // The report's own removal of sentry waited; its turn ends while the chief looks behest up.
    // Only while the chief's call looks behest up; its own save looks it up again under the lock.
    let settled = false;
    const world: ReturnType<typeof chain> = chain({
      onPlace: () => (settled ? Effect.void : ((settled = true), world.settle(reportId))),
    });
    const { orchestration, update, provide, deferred } = world;
    const report = orchestration.threads.get(reportId)!;
    report.botConfig = { ...report.botConfig!, tools: { mcpServers: servers } };
    report.activeRunId = RunId.make("run-report");
    return provide(
      Effect.gen(function* () {
        // Queued directly, as the report's own call does while its turn runs.
        deferred.add(reportId, { remove: { mcpServers: [sentry] } }, reportId);
        const result = yield* update(chiefId, reportId);
        assert.isUndefined(result.appliesAfterThisTurn);
        const saved = orchestration.threads.get(reportId)?.botConfig?.tools?.mcpServers ?? [];
        assert.lengthOf(saved, 20);
        assert.deepStrictEqual(saved.at(-1), behest);
        assert.isFalse(saved.some((server) => server.name === "sentry"));
      }),
    );
  });

  it.effect("saves a skill left to the home project only while that is still its home", () => {
    const home = { environmentId: here, projectId: ProjectId.make("project:app") };
    const fromHome = { kind: "project", project: home } as const;
    const { orchestration, update, provide } = chain({
      // deploy was named from the machine, and only the home project has it.
      placed: () => ({
        tools: { skills: [{ name: "deploy", from: fromHome }] },
        moved: [
          {
            kind: "skill",
            name: "deploy",
            from: fromHome,
            where: "It is not in this machine; it is in project app",
            note: "It is not in this machine; it is in project app, so it is saved from there.",
          },
        ],
        refusal: null,
      }),
    });
    const report = orchestration.threads.get(reportId)!;
    report.botConfig = { ...report.botConfig!, homeProject: home };
    return provide(
      Effect.gen(function* () {
        yield* update(chiefId, reportId, "add", "unused", {
          skills: [{ name: "deploy", from: "machine" }],
        });
        // No pick is saved, and the save names the home it relied on; the orchestrator refuses it
        // if the home changed since (botChain.test.ts).
        assert.deepStrictEqual(sentChanges(orchestration), [
          {
            toolsChange: {
              remove: { skills: [{ name: "deploy", from: { kind: "machine" } }] },
              whenHome: home,
              requestedBy: [chiefId],
            },
          },
        ]);
        assert.isUndefined(orchestration.threads.get(reportId)?.botConfig?.tools);
      }),
    );
  });

  it.effect("refuses a change to a report deleted while it was being made, and drops it", () => {
    const world: ReturnType<typeof chain> = chain({
      onPlace: () =>
        Effect.sync(() => {
          world.orchestration.threads.get(reportId)!.deletedAt = "2026-12-03T00:00:00.000Z";
        }),
    });
    const { update, provide, deferred, sent } = world;
    return provide(
      Effect.gen(function* () {
        const refused = yield* Effect.flip(update(chiefId, reportId));
        assert.strictEqual(refused.message, `Bot ${reportId} no longer exists.`);
        assert.deepStrictEqual(deferred.queued(reportId), []);
        // The call answered it, so the chief gets no message too.
        assert.deepStrictEqual(sent, []);
      }),
    );
  });

  const fromMachine = { name: "behest", from: { kind: "machine" } } as const;
  // behest was named from the machine, and only Nuko's MCP settings have it.
  const movedToNuko = {
    tools: { mcpServers: [behest] },
    moved: [
      {
        kind: "mcpServer",
        name: "behest",
        from: behest.from,
        where: "It is not in this machine; it is in Nuko's MCP settings",
        note: "It is not in this machine; it is in Nuko's MCP settings, so it is saved from there.",
      },
    ],
    refusal: null,
  };

  it.effect("saves a name moved to where it is in place of the stale pick, in one save", () => {
    const { orchestration, update, provide } = chain({ placed: () => movedToNuko });
    const report = orchestration.threads.get(reportId)!;
    report.botConfig = { ...report.botConfig!, tools: { mcpServers: [fromMachine] } };
    return provide(
      Effect.gen(function* () {
        yield* update(chiefId, reportId, "add", "unused", {
          mcpServers: [{ name: "behest", from: "machine" }],
        });
        assert.deepStrictEqual(sentChanges(orchestration), [
          {
            toolsChange: {
              add: { mcpServers: [behest] },
              remove: { mcpServers: [fromMachine] },
              requestedBy: [chiefId],
            },
          },
        ]);
        assert.deepStrictEqual(orchestration.threads.get(reportId)?.botConfig?.tools, {
          mcpServers: [behest],
        });
      }),
    );
  });

  // Each name is placed by the real resolver on this machine's sources, which change while the
  // report's turn runs: after the chief's call showed one result and before the turn-end save.
  const appProject = { environmentId: here, projectId: ProjectId.make("project:app") };
  const sources = (servers: {
    machine?: true;
    nuko?: true;
    unreadable?: true;
    /** Project app defines behest, or is deleted from this machine. */
    app?: "has" | "deleted";
  }) =>
    ({
      environmentId: here,
      driver: "claudeAgent",
      homeProjectId: undefined,
      machineSkills: [],
      otherMachineSkills: [],
      machineServers: servers.machine ? ["behest"] : [],
      otherMachineServers: new Map(),
      nukoServers: servers.nuko
        ? {
            behest: {
              enabled: false,
              transport: { type: "http", url: "https://b/mcp", headers: [] },
            },
          }
        : {},
      projects: new Map(
        servers.app === undefined
          ? []
          : [
              [
                `${here}/${appProject.projectId}`,
                servers.app === "deleted"
                  ? null
                  : {
                      title: "acme/app",
                      root: "/work/app",
                      skills: [],
                      servers: new Map([
                        ["behest", { type: "http", url: "https://a/mcp", headers: [] }],
                      ]),
                      mcpJsonServers: ["behest"],
                    },
              ],
            ],
      ),
      secrets: new Map(),
      environment: () => undefined,
      ...(servers.unreadable
        ? {
            unreadable: [
              { kind: "mcpServer", from: { kind: "machine" }, what: "Codex's MCP config" },
            ],
          }
        : {}),
    }) as NukoToolInventory;
  it.effect.each([
    {
      // Round 5: Julio puts behest back on the machine; Nuko's settings keep their copy.
      case: "the source named has it again",
      saved: [fromMachine],
      named: "machine",
      before: sources({ nuko: true }),
      after: sources({ machine: true, nuko: true }),
      tools: [fromMachine],
      told: ["[Tool change saved differently]", "It saved: add MCP server behest from machine."],
    },
    {
      // Round 6: as above, and the copy it was moving to is gone, so the move would lose it.
      case: "the source named has it again and the other lost it",
      saved: [fromMachine],
      named: "machine",
      before: sources({ nuko: true }),
      after: sources({ machine: true }),
      tools: [fromMachine],
      told: ["[Tool change saved differently]", "It saved: add MCP server behest from machine."],
    },
    {
      // Round 7: the only definition is deleted while the change waits.
      case: "the name disappears from every source",
      saved: [],
      named: "nuko",
      before: sources({ nuko: true }),
      after: sources({}),
      tools: [behest],
      told: ["[Tool change saved differently]", "shown as missing: MCP server behest from nuko."],
    },
    {
      case: "a source that may hold it can no longer be read",
      saved: [fromMachine],
      named: "machine",
      before: sources({ nuko: true }),
      after: sources({ nuko: true, unreadable: true }),
      tools: [fromMachine],
      told: ["[Tool change not saved]", "Nuko can't read Codex's MCP config"],
    },
    {
      // Round-1 blocker: the project named is deleted while the change waits.
      case: "the project named is deleted and no other place has it",
      saved: [],
      named: "project",
      before: sources({ app: "has" }),
      after: sources({ app: "deleted" }),
      tools: [],
      told: ["[Tool change not saved]", "no longer on this machine"],
    },
  ] as const)("decides a waiting add when it saves, and tells the chief when $case", (row) => {
    let inventory: NukoToolInventory = row.before;
    const { orchestration, update, provide, settle, sent } = chain({
      placed: (tools) => nukoPlaceBotTools(tools, inventory),
    });
    const report = orchestration.threads.get(reportId)!;
    report.botConfig = {
      ...report.botConfig!,
      ...(row.saved.length === 0 ? {} : { tools: { mcpServers: [...row.saved] } }),
    };
    report.activeRunId = RunId.make("run-report");
    return provide(
      Effect.gen(function* () {
        const result = yield* update(chiefId, reportId, "add", "unused", {
          mcpServers: [
            {
              name: "behest",
              from: row.named,
              ...(row.named === "project" ? { projectId: appProject.projectId } : {}),
            },
          ],
        }).pipe(
          // The call checks a project it still saves a name from; this one exists then.
          Effect.provideService(Project.ProjectService, {
            getById: () => Effect.succeedSome({}),
          } as never),
        );
        assert.isTrue(result.appliesAfterThisTurn);
        inventory = row.after;
        report.activeRunId = null;
        yield* settle(reportId);
        assert.deepStrictEqual(report.botConfig?.tools?.mcpServers ?? [], row.tools);
        assert.lengthOf(sent, 1);
        assert.strictEqual(sent[0]!.threadId, chiefId);
        for (const line of row.told) assert.include(sent[0]!.text, line);
      }),
    );
  });

  it.effect("moves a pick off a deleted project to where it is now, in one call", () => {
    const gone = { environmentId: here, projectId: ProjectId.make("project:gone") };
    const fromGone = { name: "behest", from: { kind: "project", project: gone } } as const;
    // This harness has no projects at all, so only a name still under the project checks it.
    const { orchestration, update, provide } = chain({
      placed: () => ({ ...movedToNuko, moved: [] }),
    });
    const report = orchestration.threads.get(reportId)!;
    report.botConfig = { ...report.botConfig!, tools: { mcpServers: [fromGone] } };
    return provide(
      Effect.gen(function* () {
        yield* update(chiefId, reportId, "add", "unused", {
          mcpServers: [{ name: "behest", from: "project", projectId: gone.projectId }],
        });
        assert.deepStrictEqual(report.botConfig?.tools, { mcpServers: [behest] });
      }),
    );
  });

  it.effect("tells nobody when a waiting add saves as its call showed", () => {
    const { orchestration, update, provide, settle, sent } = chain({ placed: () => movedToNuko });
    const report = orchestration.threads.get(reportId)!;
    report.botConfig = { ...report.botConfig!, tools: { mcpServers: [fromMachine] } };
    report.activeRunId = RunId.make("run-report");
    return provide(
      Effect.gen(function* () {
        yield* update(chiefId, reportId, "add", "unused", {
          mcpServers: [{ name: "behest", from: "machine" }],
        });
        report.activeRunId = null;
        yield* settle(reportId);
        assert.deepStrictEqual(report.botConfig?.tools, { mcpServers: [behest] });
        assert.deepStrictEqual(sent, []);
      }),
    );
  });

  it.effect("tells the chief when its waiting change is refused after its call returned", () => {
    const { orchestration, update, provide, deferred, settle, sent } = chain();
    const report = orchestration.threads.get(reportId)!;
    report.activeRunId = RunId.make("run-report");
    return provide(
      Effect.gen(function* () {
        const result = yield* update(chiefId, reportId);
        assert.isTrue(result.appliesAfterThisTurn);
        // The report's turn ends, and Julio's page save fills its last slot before the turn-end
        // save runs.
        report.activeRunId = null;
        report.botConfig = {
          ...report.botConfig!,
          tools: { mcpServers: Array.from({ length: 20 }, (_, index) => server(`page-${index}`)) },
        };
        yield* settle(reportId);
        assert.deepStrictEqual(deferred.queued(reportId), []);
        assert.lengthOf(sent, 1);
        assert.strictEqual(sent[0]!.threadId, chiefId);
        assert.include(sent[0]!.text, "A Bot names at most 20 MCP servers.");
        assert.include(sent[0]!.text, "add MCP server behest from nuko");
        assert.include(sent[0]!.text, `botThreadId ${reportId}`);
        assert.strictEqual(sent[0]!.notification?.outcome, "failed");
      }),
    );
  });

  it.effect("refuses only a waiting change that fails, and saves the rest as one", () => {
    const { orchestration, provide, deferred, settle } = chain();
    orchestration.threads.get(reportId)!.activeRunId = RunId.make("run-report");
    const extra = Array.from({ length: 20 }, (_, index) => server(`extra-${index}`));
    return provide(
      Effect.gen(function* () {
        deferred.add(reportId, { add: { mcpServers: [behest, sentry] } }, chiefId);
        deferred.add(reportId, { remove: { mcpServers: [sentry] } }, chiefId);
        // Valid when it was asked for, over the limit by the time the Bot's turn ends.
        const late = deferred.add(reportId, { add: { mcpServers: extra } }, chiefId);
        yield* settle(reportId);
        assert.strictEqual(late.refused, "A Bot names at most 20 MCP servers.");
        // sentry was never saved, so no turn could open with it.
        assert.deepStrictEqual(sentChanges(orchestration), [
          {
            toolsChange: {
              add: { mcpServers: [behest] },
              remove: { mcpServers: [sentry] },
              requestedBy: [chiefId],
            },
          },
        ]);
        assert.deepStrictEqual(orchestration.threads.get(reportId)?.botConfig?.tools, {
          mcpServers: [behest],
        });
        assert.deepStrictEqual(deferred.queued(reportId), []);
      }),
    );
  });

  it.effect(
    "refuses a waiting change made for the Bot's old home, and saves one for its new",
    () => {
      const { orchestration, provide, deferred, settle } = chain();
      const home = (id: string) => ({ environmentId: here, projectId: ProjectId.make(id) });
      const report = orchestration.threads.get(reportId)!;
      report.botConfig = { ...report.botConfig!, homeProject: home("new") };
      report.activeRunId = RunId.make("run-report");
      return provide(
        Effect.gen(function* () {
          const current = deferred.add(
            reportId,
            { add: { mcpServers: [behest] }, whenHome: home("new") },
            chiefId,
          );
          const old = deferred.add(
            reportId,
            { add: { mcpServers: [sentry] }, whenHome: home("old") },
            chiefId,
          );
          yield* settle(reportId);
          assert.isUndefined(current.refused);
          assert.strictEqual(old.refused, NUKO_TOOLS_HOME_CHANGED);
          assert.deepStrictEqual(sentChanges(orchestration), [
            {
              toolsChange: {
                add: { mcpServers: [behest] },
                whenHome: home("new"),
                requestedBy: [chiefId],
              },
            },
          ]);
        }),
      );
    },
  );

  it.effect("checks an add at the limit against the Bot as saved when it saves", () => {
    const servers = Array.from({ length: 19 }, (_, index) => server(`server-${index}`));
    let reads = 0;
    // The report's twentieth waited; it is saved, then removed on its page, just before the
    // chief reads the report it changes.
    const world: ReturnType<typeof chain> = chain({
      beforeReportRead: () =>
        (reads += 1) !== 2
          ? Effect.void
          : world.settle(reportId).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  const report = world.orchestration.threads.get(reportId)!;
                  report.botConfig = { ...report.botConfig!, tools: { mcpServers: servers } };
                }),
              ),
            ),
    });
    const { orchestration, update, provide, deferred } = world;
    const report = orchestration.threads.get(reportId)!;
    report.botConfig = { ...report.botConfig!, tools: { mcpServers: servers } };
    return provide(
      Effect.gen(function* () {
        deferred.add(reportId, { add: { mcpServers: [server("server-20")] } }, reportId);
        const result = yield* update(chiefId, reportId);
        assert.isUndefined(result.appliesAfterThisTurn);
        const saved = orchestration.threads.get(reportId)?.botConfig?.tools?.mcpServers ?? [];
        assert.lengthOf(saved, 20);
        assert.deepStrictEqual(saved.at(-1), behest);
      }),
    );
  });
});
