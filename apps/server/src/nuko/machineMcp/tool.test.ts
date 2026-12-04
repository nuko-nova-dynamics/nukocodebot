// @effect-diagnostics nodeBuiltinImport:off - A real stdio MCP server configured in a temporary home.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { nukoForwardBotTurn } from "../botTurnNote.ts";
import { nukoMachineMcpImages } from "./imageResult.ts";
import { NukoMachineMcpPool } from "./sessions.ts";
import { NukoMachineMcpPoolHolder, nukoBotMcpCall, nukoBotMcpList } from "./tool.ts";

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-mcp-tool-"));
const botId = ThreadId.make("thread-nico");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]).toString("base64");
const server = NodePath.join(home, "shot.mjs");
NodeFS.writeFileSync(
  server,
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
      send({ id: message.id, result: { tools: [{ name: "screenshot", description: "A picture.", inputSchema: { type: "object" } }] } });
    else send({ id: message.id, result: { content: [{ type: "text", text: "the screen" }, { type: "image", mimeType: "image/png", data: "${PNG}" }] } });
  }
});
`,
);
// An HTTP server that refuses Nuko, as an OAuth server does before its sign-in.
const locked = NodeHttp.createServer((_request, response) => response.writeHead(401).end());
await new Promise<void>((resolve) => locked.listen(0, "127.0.0.1", resolve));
const lockedPort = (locked.address() as { port: number }).port;
NodeFS.writeFileSync(
  NodePath.join(home, ".claude.json"),
  JSON.stringify({
    mcpServers: {
      shot: { command: process.execPath, args: [server] },
      locked: { type: "http", url: `http://127.0.0.1:${lockedPort}/mcp` },
    },
  }),
);

const pool = new NukoMachineMcpPool({
  environment: () => ({ PATH: process.env.PATH ?? "" }),
  home,
  scheduleIdle: () => () => undefined,
});
afterAll(async () => {
  locked.close();
  await pool.closeAll();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const bot = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-home"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
  requestNamespace: "machine-mcp-test",
  client: undefined,
  thread: {
    threadId: botId,
    providerSessionId: "provider-bot",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    bot: true,
  },
});

const peer = (
  access: "full-access" | "auto" = "full-access",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-mac"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
  requestNamespace: "machine-mcp-peer-test",
  thread: undefined,
  client: {
    sessionId: "linked-session",
    label: "hermes-home",
    access,
    linked: true,
    peerEnvironmentId: EnvironmentId.make("env-home"),
    senderThread: {
      threadId: botId,
      title: "Nico",
      environmentId: EnvironmentId.make("env-home"),
      nukoBotTurnNote: "Bot turn",
    },
  },
});

const here = <A, E, R>(
  scope: McpInvocationContext.McpInvocationScope,
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, { HOME: home }),
    Effect.provideService(NukoMachineMcpPoolHolder, { pool }),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(BotService.BotService)({
          isBot: (threadId) => Effect.succeed(threadId === botId),
        }),
        Layer.mock(Threads.ThreadManagementService)({}),
      ),
    ),
  );

/** A linked machine that answers the way the receiving server does. */
const linkedMac = {
  call: (
    _scope: unknown,
    tool: { name: string },
    _environmentId: unknown,
    params: { environmentId?: unknown },
  ) => {
    const { environmentId: _target, ...args } = params;
    if (tool.name === "t3_bot_mcp_list") return here(peer(), nukoBotMcpList(args as never));
    return here(peer(), nukoBotMcpCall(args as never));
  },
} as unknown as PeerForwarding["Service"];

it.live(
  "a Bot lists and calls a linked machine's MCP server, and sees its screenshot as an image",
  () =>
    Effect.gen(function* () {
      const mac = EnvironmentId.make("env-mac");
      const listed = yield* here(
        bot(),
        nukoBotMcpList({ environmentId: mac, server: "shot" }),
      ).pipe(Effect.provideService(PeerForwarding, linkedMac));
      expect(listed.servers).toEqual([
        { name: "shot", source: "Claude Code", transport: "stdio", state: "ready" },
      ]);
      expect(listed.tools?.map((tool) => tool.name)).toEqual(["screenshot"]);

      const called = yield* here(
        bot(),
        nukoBotMcpCall({ environmentId: mac, server: "shot", tool: "screenshot" }),
      ).pipe(Effect.provideService(PeerForwarding, linkedMac));
      expect(called.content[1]).toEqual({
        type: "image",
        mimeType: "image/png",
        size: 9,
        data: PNG,
      });

      const shown = (yield* here(
        bot(),
        nukoMachineMcpImages(
          new McpSchema.CallToolResult({ isError: false, structuredContent: called, content: [] }),
        ),
      )) as McpSchema.CallToolResult;
      expect(shown.content.map((block) => block.type)).toEqual(["text", "image"]);
      expect(JSON.stringify(shown.structuredContent)).not.toContain(PNG);
    }),
);

it.live(
  "refuses a linked caller without a full-access link, and marks a Bot's forwarded call",
  () =>
    Effect.gen(function* () {
      const refused = yield* here(peer("auto"), nukoBotMcpList({})).pipe(Effect.flip);
      expect(refused.message).toBe(
        "Reaching MCP servers on a linked machine requires a full-access link.",
      );
      const sent = yield* nukoForwardBotTurn(
        {} as never,
        {
          id: botId,
          title: "Nico",
          lineage: { parentThreadId: null },
          botConfig: { enabled: true },
        },
        "t3_bot_mcp_call",
      );
      expect("nukoBotTurnNote" in sent && sent.nukoBotTurnNote).toBeTruthy();
    }),
);

it.live("runs a worker thread's forwarded call too, and refuses a call no thread made", () =>
  Effect.gen(function* () {
    const fromWorker = peer();
    const worker = {
      ...fromWorker,
      client: {
        ...fromWorker.client!,
        senderThread: {
          threadId: ThreadId.make("thread-worker"),
          title: "Deploy check",
          environmentId: EnvironmentId.make("env-home"),
        },
      },
    };
    const called = yield* here(worker, nukoBotMcpCall({ server: "shot", tool: "screenshot" }));
    expect(called.content[0]).toEqual({ type: "text", text: "the screen" });
    const { senderThread: _sender, ...anonymous } = fromWorker.client!;
    const refused = yield* here(
      { ...fromWorker, client: anonymous },
      nukoBotMcpCall({ server: "shot", tool: "screenshot" }),
    ).pipe(Effect.flip);
    expect(refused.message).toBe(
      "Reaching MCP servers on a linked machine requires a forwarded thread call.",
    );
  }),
);

it.live("a listing checks each HTTP server, so it shows which need a sign-in on this machine", () =>
  Effect.gen(function* () {
    const listed = yield* here(peer(), nukoBotMcpList({}));
    expect(listed.servers.find((row) => row.name === "locked")).toMatchObject({
      transport: "http",
      state: "needs-sign-in",
    });
  }),
);
