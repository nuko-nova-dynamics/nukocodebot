import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import type { ThreadManagementSendInput } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { deliverMaintenanceFailures, registerNukoMaintenance } from "./maintenanceStatus.ts";

it.live("returns both maintenance results only to a bot caller", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-maintenance-" });
    const report = {
      id: "67c019ba-59cb-4d62-9f61-d077cabcbac5",
      night: "2026-11-28",
      at: "2026-11-28T09:00:00.000Z",
      status: "failed",
      step: "Run changed-file checks",
      reason: "A check failed.",
      logPath: path.join(home, "catch-up", "nightly.log"),
      commit: "a".repeat(40),
      upstream: { bots: "b".repeat(40), main: "c".repeat(40) },
    };
    for (const kind of ["catch-up", "update"]) {
      yield* fs.makeDirectory(path.join(home, kind));
      yield* fs.writeFileString(
        path.join(home, kind, "last.json"),
        JSON.stringify(kind === "catch-up" ? report : { ...report, status: "skipped", step: null }),
      );
    }

    const layer = registerNukoMaintenance(McpHttpServer.toolkitRegistration).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provide(Layer.mock(BotService.BotService)({ isBot: () => Effect.succeed(true) })),
      Layer.provide(Layer.mock(ProjectionStore.ProjectionStoreV2)({})),
      Layer.provide(ServerConfig.layerTest(home, home)),
    );
    const clientInfo = { name: "nuko-maintenance-test", version: "1" };
    const protocolVersion = "2025-06-18";
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      clientCapabilities: {},
      clientInfo,
      protocolVersion,
      initializePayload: { capabilities: {}, clientInfo, protocolVersion },
      getClient: Effect.die("In-process status needs no client connection."),
    });
    const scope: McpInvocationContext.McpThreadInvocationScope = {
      environmentId: EnvironmentId.make("maintenance-test"),
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
      requestNamespace: "maintenance-test",
      client: undefined,
      thread: {
        threadId: ThreadId.make("maintenance-bot"),
        providerSessionId: "maintenance-provider-session",
        providerInstanceId: ProviderInstanceId.make("test-provider"),
        bot: true,
      },
    };
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = server
        .callTool({ name: "t3_bot_nuko_status", arguments: {} })
        .pipe(Effect.provideService(McpSchema.McpServerClient, client));
      const as = (bot: boolean, subagent = false) =>
        call.pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread, bot, subagent },
          }),
        );
      expect((yield* as(true)).structuredContent).toMatchObject({
        catchUp: { ...report, upstream: { main: report.upstream.main } },
        update: { status: "skipped" },
      });
      for (const attempt of [as(false), as(true, true)]) {
        const denied = yield* Effect.result(attempt);
        expect(denied._tag === "Failure" || denied.success.isError).toBe(true);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("delivers one chief wake when both jobs fail on the same night", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const queue = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-wakes-" });
    const firstId = "67c019ba-59cb-4d62-9f61-d077cabcbac5";
    const secondId = "67c019ba-59cb-4d62-9f61-d077cabcbac6";
    const report = {
      night: "2026-11-28",
      status: "failed",
      step: "Run changed-file checks",
      reason: null,
      logPath: path.join(queue, "nightly.log"),
      commit: null,
      upstream: { bots: "b".repeat(40), main: "c".repeat(40) },
    };
    const chief = { id: ThreadId.make("chief"), projectId: ProjectId.make("project") };
    const sent: string[] = [];
    const send = (input: ThreadManagementSendInput) =>
      Effect.sync(() => {
        sent.push(input.text);
      });
    yield* fs.writeFileString(
      path.join(queue, firstId + ".json"),
      JSON.stringify({
        ...report,
        id: firstId,
        at: "2026-11-28T09:00:00.000Z",
        kind: "catch-up",
      }),
    );
    yield* deliverMaintenanceFailures(queue, [firstId + ".json"], chief, send);

    yield* fs.writeFileString(
      path.join(queue, secondId + ".json"),
      JSON.stringify({
        ...report,
        id: secondId,
        at: "2026-11-28T10:15:00.000Z",
        kind: "update",
        step: "Build server and web app",
      }),
    );
    yield* deliverMaintenanceFailures(queue, [secondId + ".json"], chief, send);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Nuko catch-up failed at Run changed-file checks.");
    expect(sent[0]).toContain("Upstream main " + "c".repeat(40));
    expect(yield* fs.readDirectory(queue)).toEqual(["sent-2026-11-28"]);

    yield* fs.writeFileString(
      path.join(queue, secondId + ".json"),
      JSON.stringify({
        ...report,
        id: secondId,
        at: "2026-11-28T10:30:00.000Z",
        kind: "catch-up",
        status: "ok",
        step: null,
        reason: null,
        botPaths: ["apps/server/src/bots/Upstream.ts"],
      }),
    );
    yield* deliverMaintenanceFailures(queue, [secondId + ".json"], chief, send);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("Nuko catch-up kept ownership of Bot paths changed by upstream.");
  }).pipe(Effect.provide(NodeServices.layer)),
);
