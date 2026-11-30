import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadInput,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { NUKO_BOT_READ_MAX_CHARS } from "./botThreadRead.ts";

const botThreadId = ThreadId.make("thread:bot");
const workerThreadId = ThreadId.make("thread:worker");
const box = EnvironmentId.make("environment-box");

const caller = (bot: boolean): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${botThreadId}`,
  thread: {
    threadId: botThreadId,
    providerSessionId: `provider:${botThreadId}`,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    ...(bot ? { bot: true } : {}),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

// Stands in for t3_thread_read: answers with the paging params it was handed.
const ReadToolkit = Toolkit.make(
  Tool.make("t3_thread_read", {
    parameters: OrchestratorMcpThreadReadInput,
    success: Schema.Struct({ ran: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
);
const paging = (where: string, params: object) => {
  const { limit, maxCharsPerItem } = params as { limit?: number; maxCharsPerItem?: number };
  return { ran: `${where} limit=${limit ?? "-"} max=${maxCharsPerItem ?? "-"}` };
};

const server = McpHttpServer.toolkitRegistration(
  ReadToolkit,
  McpToolAccess.toLayer(ReadToolkit, {
    t3_thread_read: McpToolAccess.reads((params) => Effect.succeed(paging("here", params))),
  }),
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
    }),
  ),
  Layer.provide(
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: (_scope, _tool, _environmentId, params) =>
        Effect.succeed(paging("linked", params as object) as never),
    }),
  ),
);

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ ran: Schema.String })),
);

const read = (bot: boolean, args: Record<string, unknown>) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((mcp) =>
      mcp.callTool({ name: "t3_thread_read", arguments: { threadId: workerThreadId, ...args } }),
    ),
    Effect.flatMap(({ content }) =>
      decode(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    ),
    Effect.map(({ ran }) => ran),
    Effect.provideService(McpInvocationContext.McpInvocationContext, caller(bot)),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const lastMessage = `limit=1 max=${NUKO_BOT_READ_MAX_CHARS}`;

it.effect.each([
  ["a Bot's default read is its last message, cut at 6,000", true, {}, `here ${lastMessage}`],
  [
    "a Bot reads a linked worker the same way",
    true,
    { environmentId: box },
    `linked ${lastMessage}`,
  ],
  ["a Bot's explicit limit is honored", true, { limit: 5 }, "here limit=5 max=-"],
  [
    "a Bot's explicit size is honored up to the maximum",
    true,
    { maxCharsPerItem: 50_000 },
    "here limit=- max=20000",
  ],
  ["a Bot's activity read is unchanged", true, { view: "activity" }, "here limit=- max=-"],
  [
    "a Bot's read of earlier messages pages normally",
    true,
    { beforePosition: 4 },
    "here limit=- max=-",
  ],
  ["a Bot's read from the start pages normally", true, { afterPosition: -1 }, "here limit=- max=-"],
  [
    "a Bot's read on from a cut-off message pages normally",
    true,
    { itemId: "item-1", textOffset: 6_000 },
    "here limit=- max=-",
  ],
  [
    "a Bot's linked read of earlier messages pages normally",
    true,
    { environmentId: box, beforePosition: 4 },
    "linked limit=- max=-",
  ],
  ["another caller's read is unchanged", false, {}, "here limit=- max=-"],
  [
    "another caller's linked read is unchanged",
    false,
    { environmentId: box },
    "linked limit=- max=-",
  ],
] as const)("%s", ([_name, bot, args, expected]) =>
  read(bot, args).pipe(
    Effect.tap((ran) => Effect.sync(() => expect(ran).toBe(expected))),
    Effect.provide(server),
  ),
);
