// oxlint-disable effecttsgo/node-builtin-import -- Real stdio MCP server configured in a temporary home.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as BotService from "../../bots/BotService.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { nukoPeerTurnHeader } from "../botTurnNote.ts";
import { NukoMachineMcpPool } from "./sessions.ts";
import {
  NukoBotMcpCall,
  NukoBotMcpList,
  NukoMachineMcpPoolHolder,
  nukoBotMcpCall,
  nukoBotMcpCallHandler,
  nukoBotMcpList,
  nukoBotMcpListHandler,
  nukoMachineMcpResult,
} from "./tool.ts";

const home = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-machine-mcp-http-")),
);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString(
  "base64",
);
const fixture = NodePath.join(home, "shot.mjs");
NodeFS.writeFileSync(
  fixture,
  `let buffer = "";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.id === undefined) continue;
    if (message.method === "initialize")
      send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "shot", version: "1" } } });
    else if (message.method === "tools/list")
      send({ id: message.id, result: { tools: [{ name: "screenshot", description: "Take a screenshot.", inputSchema: { type: "object" } }] } });
    else
      send({ id: message.id, result: { content: [{ type: "text", text: "captured" }, { type: "image", mimeType: "image/png", data: "${PNG}" }] } });
  }
});
`,
);
NodeFS.writeFileSync(
  NodePath.join(home, ".claude.json"),
  JSON.stringify({ mcpServers: { shot: { command: process.execPath, args: [fixture] } } }),
);

const pool = new NukoMachineMcpPool({
  environment: () => ({ PATH: process.env.PATH ?? "" }),
  home,
  scheduleIdle: () => () => undefined,
});
afterAll(async () => {
  await pool.closeAll();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const token = "link-payload.link-signature";
const botThreadId = ThreadId.make("bot-nico");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");

const linkScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-mac"),
  requestNamespace: "client:link",
  thread: undefined,
  client: {
    sessionId: "link",
    label: "laptop",
    access: "full-access",
    linked: true,
    peerEnvironmentId: EnvironmentId.make("env-home"),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const botScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-home"),
  requestNamespace: "thread:bot-nico",
  thread: {
    threadId: botThreadId,
    providerSessionId: "provider-bot",
    providerInstanceId,
    bot: true,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const MachineMcpToolkit = Toolkit.make(NukoBotMcpList, NukoBotMcpCall);
const decodeListAnswer = Schema.decodeEffect(Schema.fromJsonString(NukoBotMcpList.successSchema));
const decodeCallAnswer = Schema.decodeEffect(Schema.fromJsonString(NukoBotMcpCall.successSchema));

const serve = (
  scope: McpInvocationContext.McpInvocationScope,
  options: { readonly isBot?: boolean; readonly runtimeMode?: "full-access" | "auto" } = {},
) =>
  HttpRouter.serve(
    McpHttpServer.layerMcpTransport(
      McpHttpServer.toolkitRegistration(
        MachineMcpToolkit,
        McpToolAccess.toLayer(MachineMcpToolkit, {
          t3_bot_mcp_list: nukoBotMcpListHandler,
          t3_bot_mcp_call: nukoBotMcpCallHandler,
        }),
      ),
    ).pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mock(BotService.BotService)({
          isBot: () => Effect.succeed(options.isBot ?? false),
        }),
      ),
      Layer.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              id: botThreadId,
              deletedAt: null,
              archivedAt: null,
              activeRunId: RunId.make("run-1"),
              providerInstanceId,
              pendingBackgroundTasks: [],
              runtimeMode: options.runtimeMode ?? "full-access",
              interactionMode: "default",
            } as never),
        }),
      ),
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({ resolve: () => Effect.undefined }),
      ),
      Layer.provide(
        Layer.succeed(McpHttpServer.McpClientAuthenticator, {
          authenticate: (request) =>
            Effect.succeed(request.headers.authorization === `Bearer ${token}` ? scope : undefined),
        }),
      ),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);

const callTool = (
  name: string,
  args: Record<string, unknown>,
  options: { readonly limit?: string; readonly sender?: string | null } = {},
) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...(options.sender === null
        ? {}
        : {
            "t3-sender-thread": options.sender ?? `env-home/${botThreadId}/Nico`,
            ...(options.sender === undefined
              ? nukoPeerTurnHeader({ nukoBotTurn: { bot: "Bot" } }, "full-access")
              : {}),
          }),
      ...(options.limit === undefined ? {} : { "t3-mode-limit": options.limit }),
    };
    const initialize = yield* http.post("/mcp", {
      headers,
      body: HttpBody.text(
        `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
        "application/json",
      ),
    });
    expect(initialize.status).toBe(200);
    const response = yield* http.post("/mcp", {
      headers: {
        ...headers,
        "mcp-session-id": initialize.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      },
      body: HttpBody.text(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: args },
        }),
        "application/json",
      ),
    });
    return yield* response.text;
  });

const resultOf = (text: string) => {
  const json = text.includes("data:")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("")
    : text;
  return JSON.parse(json).result as {
    isError?: boolean;
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    structuredContent?: Record<string, unknown>;
  };
};

const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(effect).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, { HOME: home }),
    Effect.provideService(NukoMachineMcpPoolHolder, { pool }),
    Effect.provide(NodeHttpServer.layerTest),
  );

it.live(
  "a linked server sends image bytes once in text, decodes with PeerMcpClient's schema, and refuses narrowed modes",
  () =>
    provided(
      Effect.gen(function* () {
        yield* serve(linkScope);
        const listedRaw = yield* callTool("t3_bot_mcp_list", { server: "shot" });
        const listed = yield* decodeListAnswer(
          resultOf(listedRaw)
            .content.map((part) => part.text ?? "")
            .join(""),
        );
        expect(listed.servers).toEqual([
          { name: "shot", source: "Claude Code", transport: "stdio", state: "ready" },
        ]);
        expect(listed.tools?.map((tool) => tool.name)).toEqual(["screenshot"]);

        const answer = yield* callTool("t3_bot_mcp_call", { server: "shot", tool: "screenshot" });
        expect(answer.split(PNG).length - 1).toBe(1);
        const result = resultOf(answer);
        expect(JSON.stringify(result.structuredContent)).not.toContain(PNG);
        const decoded = yield* decodeCallAnswer(
          result.content.map((part) => part.text ?? "").join(""),
        );
        expect(decoded.content[1]).toEqual({
          type: "image",
          mimeType: "image/png",
          size: 12,
          data: PNG,
        });

        const narrowed = yield* callTool("t3_bot_mcp_list", {}, { limit: "auto/default" });
        expect(narrowed).toContain("reach MCP servers on a linked machine at its current mode");

        // A worker thread's forwarded call runs; an anonymous linked call is refused.
        const workerCall = yield* callTool(
          "t3_bot_mcp_call",
          { server: "shot", tool: "screenshot" },
          { sender: "env-home/thread-worker/Deploy check" },
        );
        expect(resultOf(workerCall).isError).not.toBe(true);
        const anonymous = yield* callTool(
          "t3_bot_mcp_call",
          { server: "shot", tool: "screenshot" },
          { sender: null },
        );
        expect(resultOf(anonymous).isError).toBe(true);
        expect(anonymous).toContain(
          "Reaching MCP servers on a linked machine requires a forwarded thread call.",
        );
      }),
    ),
);

it.live(
  "a Bot's own HTTP call hands the model an image without bytes in text or structuredContent, and refuses auto mode",
  () =>
    provided(
      Effect.gen(function* () {
        yield* serve(botScope, { isBot: true, runtimeMode: "full-access" });
        const answer = yield* callTool("t3_bot_mcp_call", { server: "shot", tool: "screenshot" });
        const result = resultOf(answer);
        expect(result.content).toContainEqual({
          type: "image",
          mimeType: "image/png",
          data: PNG,
        });
        expect(result.content[0]?.text).not.toContain(PNG);
        expect(JSON.stringify(result.structuredContent)).not.toContain(PNG);
      }),
    ),
);

it.live("refuses a local Bot whose mode is below full-access", () =>
  provided(
    Effect.gen(function* () {
      yield* serve(botScope, { isBot: true, runtimeMode: "auto" });
      const refused = yield* callTool("t3_bot_mcp_list", {});
      expect(resultOf(refused).isError).toBe(true);
      expect(refused).toContain("cannot reach MCP servers on this machine at its current mode");
      expect(
        nukoMachineMcpResult("srv", "tool", { content: [{ type: "text", text: "ok" }] }).content,
      ).toEqual([{ type: "text", text: "ok" }]);
      expect(typeof nukoBotMcpList).toBe("function");
      expect(typeof nukoBotMcpCall).toBe("function");
    }),
  ),
);
