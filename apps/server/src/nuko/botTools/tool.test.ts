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
import { NukoBotToolsService } from "./tag.ts";
import { nukoBotToolsUpdateAction } from "./tool.ts";

const here = EnvironmentId.make("env:here");
const chiefId = ThreadId.make("bot-chief");
const reportId = ThreadId.make("bot-report");
const deepId = ThreadId.make("bot-deep");
const peerId = ThreadId.make("bot-peer");

describe("t3_bot_tools_update with botThreadId", () => {
  it.effect("changes a report's tools in Julio's turn and refuses a Bot that is not one", () => {
    const orchestration = makeOrchestration();
    const bot = (fields: Partial<ThreadBotConfig>) =>
      ({ enabled: true, muteChildren: false, ...fields }) as ThreadBotConfig;
    orchestration.addThread(chiefId, {
      botConfig: bot({ chief: true }),
      activeRunId: RunId.make("run-julio"),
    });
    orchestration.addThread(reportId, { botConfig: bot({ reportsTo: chiefId }) });
    orchestration.addThread(deepId, { botConfig: bot({ reportsTo: reportId }) });
    orchestration.addThread(peerId, { botConfig: bot({ reportsTo: reportId }) });
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed((orchestration.threads.get(threadId) ?? null) as never),
      getThreadRecords: () =>
        Effect.succeed({ messages: [{ createdBy: "user", creationSource: "web" }] } as never),
      // Applies the tools as the orchestrator would, so the result reads the saved set.
      // Applies the tools as the orchestrator would, and like it, ignores a repeated command id.
      dispatch: (command) =>
        Effect.sync(() => {
          const repeated = orchestration.dispatched.some(
            (earlier) => earlier.commandId === command.commandId,
          );
          if (!repeated) orchestration.dispatched.push(command as never);
          if (
            !repeated &&
            command.type === "thread.metadata.update" &&
            command.nukoBotChain?.tools !== undefined
          ) {
            const thread = orchestration.threads.get(command.threadId)!;
            const { tools: _tools, ...rest } = thread.botConfig!;
            thread.botConfig = (
              command.nukoBotChain.tools === null
                ? rest
                : { ...rest, tools: command.nukoBotChain.tools }
            ) as ThreadBotConfig;
          }
          return { sequence: orchestration.dispatched.length, storedEvents: [] };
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
    const behest = [{ name: "behest", from: { kind: "nuko" } }] as const;
    return Effect.gen(function* () {
      // A direct report with no turn running takes the change at once.
      const direct = yield* update(chiefId, reportId);
      assert.isUndefined(direct.appliesAfterThisTurn);
      assert.deepStrictEqual(
        orchestration.threads.get(reportId)?.botConfig?.tools?.mcpServers,
        behest,
      );
      // Removing it and adding it again in the same turn leaves it added.
      yield* update(chiefId, reportId, "remove");
      assert.isUndefined(orchestration.threads.get(reportId)?.botConfig?.tools);
      yield* update(chiefId, reportId);
      assert.deepStrictEqual(
        orchestration.threads.get(reportId)?.botConfig?.tools?.mcpServers,
        behest,
      );
      // So does a Bot reporting through another.
      yield* update(chiefId, deepId);
      assert.deepStrictEqual(
        orchestration.threads.get(deepId)?.botConfig?.tools?.mcpServers,
        behest,
      );
      // A Bot that reports elsewhere is refused, and keeps its tools.
      orchestration.threads.get(deepId)!.activeRunId = RunId.make("run-deep");
      const refused = yield* Effect.flip(update(deepId, peerId));
      assert.strictEqual(refused.code, "capability_denied");
      assert.isUndefined(orchestration.threads.get(peerId)?.botConfig?.tools);
    }).pipe(
      Effect.provide(service),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
  });
});
