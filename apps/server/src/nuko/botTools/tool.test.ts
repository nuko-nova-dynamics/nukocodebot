import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type NukoBotTools,
  ProviderInstanceId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe } from "vite-plus/test";

import { makeOrchestration, provideBots } from "../../bots/BotTestkit.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoSameTools } from "../botHome.ts";
import { NukoDeferredBotTools } from "./deferred.ts";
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

/**
 * A chief in Julio's turn and Bots under it. Dispatch saves tools as the orchestrator does: it
 * ignores a repeated command id and refuses a change made on tools saved since.
 */
const chain = (onReportRead: () => void = () => {}) => {
  const orchestration = makeOrchestration();
  orchestration.addThread(chiefId, {
    botConfig: bot({ chief: true }),
    activeRunId: RunId.make("run-julio"),
  });
  orchestration.addThread(reportId, { botConfig: bot({ reportsTo: chiefId }) });
  orchestration.addThread(deepId, { botConfig: bot({ reportsTo: reportId }) });
  orchestration.addThread(peerId, { botConfig: bot({ reportsTo: reportId }) });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.sync(() => {
        if (threadId === reportId) onReportRead();
        return (orchestration.threads.get(threadId) ?? null) as never;
      }),
    getThreadRecords: () =>
      Effect.succeed({ messages: [{ createdBy: "user", creationSource: "web" }] } as never),
    dispatch: (command) =>
      Effect.suspend(() => {
        if (orchestration.dispatched.some((earlier) => earlier.commandId === command.commandId))
          return Effect.succeed({ sequence: 0, storedEvents: [] });
        orchestration.dispatched.push(command as never);
        if (
          command.type === "thread.metadata.update" &&
          command.nukoBotChain?.tools !== undefined
        ) {
          const thread = orchestration.threads.get(command.threadId)!;
          const { tools: saved, ...rest } = thread.botConfig!;
          if (
            command.nukoBotChain.toolsBase !== undefined &&
            !nukoSameTools(saved, command.nukoBotChain.toolsBase)
          )
            return Effect.die("A newer edit saved this Bot's tools.");
          thread.botConfig = (
            command.nukoBotChain.tools === null
              ? rest
              : { ...rest, tools: command.nukoBotChain.tools }
          ) as ThreadBotConfig;
        }
        return Effect.succeed({ sequence: orchestration.dispatched.length, storedEvents: [] });
      }),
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
  const update = (callerId: ThreadId, botThreadId: ThreadId, action: "add" | "remove" = "add") =>
    nukoBotToolsUpdateAction({
      action,
      botThreadId,
      mcpServers: [{ name: "behest", from: "nuko" }],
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
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(service),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  return { orchestration, update, provide };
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

  it.effect("keeps both changes when a busy report saves its own while the chief adds one", () => {
    const deferred = new Map<string, { base: NukoBotTools | null; next: NukoBotTools | null }>();
    const own = { base: null, next: { mcpServers: [sentry] } };
    let reads = 0;
    // The report's turn settles after the chief's change was queued: its own queued change saves.
    const { orchestration, update, provide } = chain(() => {
      reads += 1;
      const report = orchestration.threads.get(reportId)!;
      if (report.activeRunId !== null && deferred.get(reportId) !== own) {
        report.activeRunId = null;
        report.botConfig = { ...report.botConfig!, tools: own.next };
      }
    });
    orchestration.threads.get(reportId)!.activeRunId = RunId.make("run-report");
    deferred.set(reportId, own);
    return provide(
      Effect.gen(function* () {
        const result = yield* update(chiefId, reportId);
        assert.isAbove(reads, 1);
        assert.isUndefined(result.appliesAfterThisTurn);
        assert.deepStrictEqual(orchestration.threads.get(reportId)?.botConfig?.tools, {
          mcpServers: [sentry, behest],
        });
        assert.isFalse(deferred.has(reportId));
      }).pipe(Effect.provideService(NukoDeferredBotTools, deferred)),
    );
  });
});
