// @effect-diagnostics nodeBuiltinImport:off - Real files in a temporary home folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NodeHttpServer } from "@effect/platform-node";
import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { nukoPeerTurnHeader } from "../botTurnNote.ts";
import { NukoBotFileRead, nukoBotFileReadHandler } from "./tool.ts";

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
    label: "hermes-home",
    access: "full-access",
    linked: true,
    peerEnvironmentId: EnvironmentId.make("env-home"),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const FileReadToolkit = Toolkit.make(NukoBotFileRead);

// The receiving server as a linked server's call meets it: authentication, the sender and
// Bot-turn headers, the mode limit, and the tool.
it.effect("a linked server's call reads at full access and is refused when narrowed to auto", () =>
  Effect.scoped(
    Effect.gen(function* () {
      NodeFS.writeFileSync(NodePath.join(home, "report.md"), "Summary: all good.");
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          FileReadToolkit,
          McpToolAccess.toLayer(FileReadToolkit, { t3_bot_file_read: nukoBotFileReadHandler }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
        Layer.provide(Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(false) })),
        Layer.provide(
          Layer.mock(ServerConfig.ServerConfig)({ secretsDir: "/nonexistent" } as never),
        ),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({ resolve: () => Effect.undefined }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${token}` ? linkScope : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const http = yield* HttpClient.HttpClient;
      const call = (limit: string | undefined) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "t3-sender-thread": `env-home/${ThreadId.make("bot-nico")}/Nico`,
            ...nukoPeerTurnHeader({
              nukoBotTurnNote: "This Bot's turn was not started by a message from the person.",
            }),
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
                params: { name: "t3_bot_file_read", arguments: { path: "~/report.md" } },
              }),
              "application/json",
            ),
          });
          return yield* response.text;
        });
      expect(yield* call(undefined)).toContain("Summary: all good.");
      const narrowed = yield* call("auto/default");
      expect(narrowed).toContain("read files on a linked machine at its current mode");
      expect(narrowed).not.toContain("Summary");
    }),
  ).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provide(NodeHttpServer.layerTest),
  ),
);
