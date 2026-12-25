import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { RoutineToolkit } from "./mcp.ts";

const initializePayload = {
  capabilities: {},
  clientInfo: { name: "bot-tool-list-test", version: "1" },
  protocolVersion: "2025-06-18",
};

/** The tool names a thread is offered, as the MCP server filters its registrations. */
const listedTo = (thread: McpInvocationContext.McpThreadCaller) =>
  Effect.sync(() =>
    Object.values(RoutineToolkit.tools)
      .filter((tool) =>
        (Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen) ?? (() => true))(
          initializePayload,
        ),
      )
      .map((tool) => tool.name),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env:here"),
      requestNamespace: thread.threadId,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 1,
      client: undefined,
      thread,
    }),
  );

it.effect(
  "a Bot thread lists t3_bot_rsi, but not the intent, proposal, recipe or knowledge tools",
  () =>
    Effect.gen(function* () {
      const listed = yield* listedTo({
        threadId: ThreadId.make("thread:bot"),
        providerSessionId: "session:bot",
        providerInstanceId: ProviderInstanceId.make("codex"),
        bot: true,
      });

      assert.include(listed, "t3_bot_rsi");
      for (const hidden of [
        "t3_bot_intent",
        "t3_bot_propose",
        "t3_bot_recipe",
        "t3_bot_knowledge",
      ]) {
        assert.notInclude(listed, hidden);
      }
    }),
);

it.effect(
  "a routine that reads its Bot's memory lists t3_bot_knowledge; a plain routine does not",
  () =>
    Effect.gen(function* () {
      const routine = {
        threadId: ThreadId.make("thread:routine"),
        providerSessionId: "session:routine",
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const reader = yield* listedTo({ ...routine, routineMemoryOf: ThreadId.make("thread:bot") });
      const plain = yield* listedTo(routine);

      assert.include(reader, "t3_bot_knowledge");
      assert.notInclude(reader, "t3_bot_recipe");
      assert.notInclude(plain, "t3_bot_knowledge");
    }),
);
