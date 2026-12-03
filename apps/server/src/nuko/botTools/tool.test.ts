import { assert, it } from "@effect/vitest";
import {
  applyNukoBotChainUpdate,
  EnvironmentId,
  type NukoBotTools,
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
import { nukoHomeSessionsEnd } from "../botHome.ts";
import { makeNukoDeferredBotTools, NukoDeferredBotTools } from "./deferred.ts";
import { NukoBotToolsService } from "./tag.ts";
import { nukoBotToolsUpdateAction } from "./tool.ts";

const here = EnvironmentId.make("env:here");
const chiefId = ThreadId.make("bot-chief");
const reportId = ThreadId.make("bot-report");
const deepId = ThreadId.make("bot-deep");
const peerId = ThreadId.make("bot-peer");
const behest = { name: "behest", from: { kind: "nuko" } } as const;
const sentry = { name: "sentry", from: { kind: "nuko" } } as const;

const bot = (fields: Partial<ThreadBotConfig>) =>
  ({ enabled: true, muteChildren: false, ...fields }) as ThreadBotConfig;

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
  } = {},
) => {
  const orchestration = makeOrchestration();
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
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.suspend(() => {
        const thread = orchestration.threads.get(threadId);
        // A copy, as a read of the projection is: a later save does not change it.
        const copy = (thread === undefined ? null : { ...thread }) as never;
        return (threadId === reportId ? (hooks.onReportRead?.() ?? Effect.void) : Effect.void).pipe(
          Effect.as(copy),
        );
      }),
    getThreadRecords: () =>
      Effect.succeed({ messages: [{ createdBy: "user", creationSource: "web" }] } as never),
    dispatch,
  });
  const service = Layer.mock(NukoBotToolsService)({
    placeNames: (tools: NukoBotTools) => Effect.succeed({ tools, moved: [], ambiguous: null }),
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
  ) =>
    nukoBotToolsUpdateAction({
      action,
      ...(botThreadId === undefined ? {} : { botThreadId }),
      mcpServers: [{ name: server, from: "nuko" }],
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
      return deferred.save(threadId, dispatch);
    });
  return { orchestration, update, provide, deferred, settle };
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
        // Each change was saved once, as its names alone.
        assert.deepStrictEqual(
          orchestration.dispatched.map((command) =>
            command.type === "thread.metadata.update" ? command.nukoBotChain : undefined,
          ),
          [
            { toolsChange: { add: { mcpServers: [sentry] } } },
            { toolsChange: { add: { mcpServers: [behest] } } },
          ],
        );
      }),
    );
  });
});
