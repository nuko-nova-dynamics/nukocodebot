import { assert, beforeEach, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import { applyNukoBotChainUpdate } from "@t3tools/contracts/nuko";
import type { NukoBotTools } from "@t3tools/contracts/nuko/botTools";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { describe } from "vite-plus/test";

import { makeOrchestration, provideBots } from "../../bots/BotTestkit.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoHomeSessionsEnd } from "../botHome.ts";
import * as ReadOutcome from "../readOutcome.ts";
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
import { swapNukoOwner } from "../owner.ts";
import { TEST_OWNER } from "../testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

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

/**
 * A chief in Alex's turn and Bots under it. Dispatch saves tools as the orchestrator does: one
 * command at a time, names added to and removed from the set saved at that moment, and refused
 * while the Bot is in a turn. `hooks` run at the points where another save can land.
 */
const chain = (
  hooks: {
    readonly onRefused?: () => Effect.Effect<void>;
    readonly placed?: (tools: NukoBotTools) => unknown;
  } = {},
) => {
  const orchestration = makeOrchestration();
  /** Bots whose active run Alex only steered: nothing of his started it. */
  const onlySteered = new Set<ThreadId>();
  orchestration.addThread(chiefId, {
    botConfig: bot({ chief: true }),
    activeRunId: RunId.make("run-owner"),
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
      Effect.sync(() => {
        const thread = orchestration.threads.get(threadId);
        return (thread === undefined ? null : { ...thread }) as never;
      }),
    // Alex's message started the thread's active run, unless a notification did and he steered it.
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
      Effect.succeed(
        (hooks.placed?.(tools) ?? { tools, moved: [], refusal: null, nowhere: {} }) as {
          tools: NukoBotTools;
          moved: [];
          refusal: null;
          nowhere: NukoBotTools;
        },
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
            ? ReadOutcome.absent
            : ReadOutcome.present({
                tools: thread.botConfig?.tools,
                home: thread.botConfig?.homeProject,
              });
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
  it.effect("changes a report's tools in Alex's turn and refuses a Bot that is not one", () => {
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

  // nuko: regression: every message in the run was Alex's, so a run he only steered passed as his
  // turn though his message did not start it.
  it.effect("refuses a tools change in a run Alex only steered", () => {
    const { orchestration, update, provide, onlySteered } = chain();
    onlySteered.add(chiefId);
    return provide(
      Effect.gen(function* () {
        const refused = yield* Effect.flip(update(chiefId, reportId));
        assert.include(refused.message, "Only a turn Alex's own message started");
        assert.isUndefined(orchestration.threads.get(reportId)?.botConfig?.tools);
      }),
    );
  });

  // The report added sentry in its own turn, which ends as the chief's save is refused.
  it.effect(
    "keeps the report's own change and the chief's when its turn ends as its save is refused",
    () => {
      let active = false;
      let settling: Fiber.Fiber<void> | undefined;
      const world: ReturnType<typeof chain> = chain({
        onRefused: () =>
          !active || settling !== undefined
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
          active = true;
          const chiefs = yield* update(chiefId, reportId);
          assert.isTrue(chiefs.appliesAfterThisTurn);
          yield* Fiber.join(settling!);
          assert.deepStrictEqual(orchestration.threads.get(reportId)?.botConfig?.tools, {
            mcpServers: [sentry, behest],
          });
          assert.deepStrictEqual(deferred.queued(reportId), []);
          assert.deepStrictEqual(sentChanges(orchestration), [
            { toolsChange: { add: { mcpServers: [sentry, behest] }, requestedBy: [chiefId] } },
          ]);
        }),
      );
    },
  );

  const fromMachine = { name: "behest", from: { kind: "machine" } } as const;
  const sources = (servers: { machine?: true; nuko?: true }) =>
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
      projects: new Map(),
      secrets: new Map(),
      environment: () => undefined,
    }) as NukoToolInventory;

  it.effect(
    "decides a waiting add when it saves, and tells the chief when the source named has it again",
    () => {
      let inventory: NukoToolInventory = sources({ nuko: true });
      const { orchestration, update, provide, settle, sent } = chain({
        placed: (tools) => nukoPlaceBotTools(tools, inventory),
      });
      const report = orchestration.threads.get(reportId)!;
      report.botConfig = { ...report.botConfig!, tools: { mcpServers: [fromMachine] } };
      report.activeRunId = RunId.make("run-report");
      return provide(
        Effect.gen(function* () {
          const result = yield* update(chiefId, reportId, "add", "unused", {
            mcpServers: [{ name: "behest", from: "machine" }],
          });
          assert.isTrue(result.appliesAfterThisTurn);
          inventory = sources({ machine: true, nuko: true });
          report.activeRunId = null;
          yield* settle(reportId);
          assert.deepStrictEqual(report.botConfig?.tools?.mcpServers ?? [], [fromMachine]);
          assert.lengthOf(sent, 1);
          assert.strictEqual(sent[0]!.threadId, chiefId);
          assert.include(sent[0]!.text, "[Tool change saved differently]");
          assert.include(sent[0]!.text, "It saved: add MCP server behest from machine.");
        }),
      );
    },
  );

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
});
