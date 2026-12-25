// oxlint-disable effecttsgo/node-builtin-import -- Real files in a temporary home folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { nukoPeerTurnHeader } from "../botTurnNote.ts";
import { IMAGE_READ_MAX_BYTES, NukoBotFileRead, nukoBotFileReadHandler } from "./tool.ts";

const home = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-file-read-http-")),
);
afterAll(() => NodeFS.rmSync(home, { recursive: true, force: true }));

const token = "link-payload.link-signature";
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

const FileReadToolkit = Toolkit.make(NukoBotFileRead);

const botScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-home"),
  requestNamespace: "thread:bot-nico",
  thread: {
    threadId: ThreadId.make("bot-nico"),
    providerSessionId: "provider-bot",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    bot: true,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

// What PeerMcpClient does with the joined text of a forwarded call's answer.
const decodeAnswer = Schema.decodeEffect(Schema.fromJsonString(NukoBotFileRead.successSchema));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** The server as a caller meets it: authentication, the sender and Bot-turn headers, the tool. */
const serve = (scope: McpInvocationContext.McpInvocationScope, isBot: boolean) =>
  HttpRouter.serve(
    McpHttpServer.layerMcpTransport(
      McpHttpServer.toolkitRegistration(
        FileReadToolkit,
        McpToolAccess.toLayer(FileReadToolkit, { t3_bot_file_read: nukoBotFileReadHandler }),
      ),
    ).pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(isBot) })),
      Layer.provide(
        Layer.mock(ServerConfig.ServerConfig)({
          secretsDir: "/nonexistent/secrets",
          stateDir: "/nonexistent",
        } as never),
      ),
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

const callFileRead = (path: string, limit?: string) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "t3-sender-thread": `env-home/${ThreadId.make("bot-nico")}/Nico`,
      ...nukoPeerTurnHeader(
        {
          nukoBotTurn: { bot: "Bot" },
        },
        "full-access",
      ),
      ...(limit === undefined ? {} : { "t3-mode-limit": limit }),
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
          params: { name: "t3_bot_file_read", arguments: { path } },
        }),
        "application/json",
      ),
    });
    return yield* response.text;
  });

/** The JSON-RPC result inside a plain or server-sent-event answer. */
const resultOf = (text: string) => {
  const json = text.includes("data:")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("")
    : text;
  return JSON.parse(json).result as {
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    structuredContent?: Record<string, unknown>;
  };
};

const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(effect).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provide(NodeHttpServer.layerTest),
  );

it.effect("a linked server's call reads at full access and is refused when narrowed to auto", () =>
  provided(
    Effect.gen(function* () {
      NodeFS.writeFileSync(NodePath.join(home, "report.md"), "Summary: all good.");
      yield* serve(linkScope, false);
      expect(yield* callFileRead("~/report.md")).toContain("Summary: all good.");
      const narrowed = yield* callFileRead("~/report.md", "auto/default");
      expect(narrowed).toContain("read files on a linked machine at its current mode");
      expect(narrowed).not.toContain("Summary");
    }),
  ),
);

// A forwarded call reads only the joined text content and decodes it with the tool's schema.
it.effect(
  "a linked server sends an image at the size limit once, and the Bot server decodes it",
  () =>
    provided(
      Effect.gen(function* () {
        const big = new Uint8Array(IMAGE_READ_MAX_BYTES);
        big.set(PNG);
        big.fill(7, PNG.length);
        NodeFS.writeFileSync(NodePath.join(home, "full.png"), big);
        yield* serve(linkScope, false);
        const answer = yield* callFileRead("~/full.png");
        const base64 = Buffer.from(big).toString("base64");
        expect(answer.split(base64).length - 1).toBe(1);
        expect(answer.length).toBeLessThan(base64.length + 10_000);
        const result = resultOf(answer);
        expect(result.structuredContent).not.toHaveProperty("data");
        const text = result.content.map((part) => part.text ?? "").join("");
        expect(yield* decodeAnswer(text)).toMatchObject({
          kind: "image",
          mimeType: "image/png",
          size: IMAGE_READ_MAX_BYTES,
          data: base64,
        });
      }),
    ),
);

it.effect("a Bot's own read hands the model an image, with no bytes in the structured result", () =>
  provided(
    Effect.gen(function* () {
      NodeFS.writeFileSync(NodePath.join(home, "local.png"), PNG);
      yield* serve(botScope, true);
      const result = resultOf(yield* callFileRead("~/local.png"));
      expect(result.content).toContainEqual({
        type: "image",
        mimeType: "image/png",
        data: Buffer.from(PNG).toString("base64"),
      });
      expect(result.structuredContent).toMatchObject({ kind: "image", size: PNG.length });
      expect(result.structuredContent).not.toHaveProperty("data");
    }),
  ),
);
