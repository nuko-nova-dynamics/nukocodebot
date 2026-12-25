// oxlint-disable effecttsgo/node-builtin-import -- Real files in a temporary home folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { afterAll, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSettings from "../../serverSettings.ts";
import { nukoPeerTurnHeader } from "../botTurnNote.ts";
import { NukoBotFileWrite, nukoBotFileWriteHandler } from "./tool.ts";

const home = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-file-write-http-")),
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

const FileWriteToolkit = Toolkit.make(NukoBotFileWrite);

// The receiving server as a linked server's call meets it: authentication, the sender and
// Bot-turn headers, the mode limit, and the tool.
it.effect("a linked server's call writes at full access and is refused when narrowed to auto", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          FileWriteToolkit,
          McpToolAccess.toLayer(FileWriteToolkit, { t3_bot_file_write: nukoBotFileWriteHandler }),
        ),
      ).pipe(
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(false) })),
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
                params: {
                  name: "t3_bot_file_write",
                  arguments: {
                    action: "create",
                    overwrite: true,
                    path: "~/notes/report.md",
                    text: "Ready.",
                  },
                },
              }),
              "application/json",
            ),
          });
          return yield* response.text;
        });
      expect(yield* call(undefined)).toContain("bytesAfter");
      expect(NodeFS.readFileSync(NodePath.join(home, "notes/report.md"), "utf8")).toBe("Ready.");
      expect(yield* db`SELECT * FROM nuko_file_writes`).toMatchObject([
        {
          home_environment_id: "env-home",
          bot_thread_id: "bot-nico",
          action: "create",
          bytes_before: 0,
          bytes_after: 6,
          previous_sha256: null,
        },
      ]);
      const narrowed = yield* call("auto/default");
      expect(narrowed).toContain("write files on a linked machine at its current mode");
      expect(yield* db`SELECT id FROM nuko_file_writes`).toHaveLength(1);
    }),
  ).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provide(Layer.merge(NodeHttpServer.layerTest, Sqlite.layerMemory)),
  ),
);
