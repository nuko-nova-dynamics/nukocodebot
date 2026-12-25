import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import { EventId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Toolkit from "effect/ai/Toolkit";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, vi } from "vite-plus/test";

import { BotService } from "../bots/BotService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as Mcp from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { layer as layerForwarding } from "../peer/PeerForwarding.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import {
  NukoBotRun,
  NukoPeerRun,
  NukoPeerSecretRun,
  nukoBotRunHandler,
  nukoPeerRunHandler,
  nukoPeerSecretRunHandler,
} from "./linkedCommandTool.ts";

const fixture = vi.hoisted(() => ({ value: "only +/the fixture field", runs: [] as unknown[] }));

vi.mock(import("./linkedCommandSecrets.ts"), async (original) => ({
  ...(await original()),
  resolveLinkedCommandSecrets: () => Effect.succeed(Redacted.make({ DEMO_LOGIN: fixture.value })),
}));

vi.mock(import("./linkedCommandProcess.ts"), async (original) => {
  const { makeCommandSecretMask, ...rest } = await original();
  return {
    ...rest,
    makeCommandSecretMask,
    runLinkedCommand: (
      command: string,
      _cwd: string,
      _timeout: number,
      _environment: NodeJS.ProcessEnv,
      _signal: AbortSignal,
      given?: Readonly<Record<string, string>>,
    ) => {
      const secrets = given ?? {};
      fixture.runs.push({ command, secrets });
      const stdout = makeCommandSecretMask(secrets)(secrets.DEMO_LOGIN ?? "").text;
      return Promise.resolve({
        exitCode: 0,
        timedOut: false,
        stdout,
        stderr: "",
        outputCharacters: 23,
      });
    },
  };
});

const peerRun = McpToolAccess.writes(nukoPeerRunHandler, { linkedCallers: "allowed" });
const oldToolkit = Toolkit.make(NukoPeerRun);
const newToolkit = Toolkit.make(NukoPeerRun, NukoPeerSecretRun);
const homeToolkit = Toolkit.make(NukoBotRun);
const home = descriptorOf("home", "Home");
const destination = descriptorOf("destination", "Destination");
const threadId = ThreadId.make("bot-1");
const providerInstanceId = ProviderInstanceId.make("codex");
const input = {
  environmentId: destination.environmentId,
  command: "./check-login",
  cwd: "/work",
  secrets: { DEMO_LOGIN: "op://Test Vault/Workspace/password" },
};

const layerThreads = Layer.mock(ThreadManagementService)({
  getThreadShell: () =>
    Effect.succeed({
      id: threadId,
      title: "Bot",
      botConfig: {},
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      deletedAt: null,
      archivedAt: null,
      activeRunId: RunId.make("bot-run"),
      providerInstanceId,
      runtimeMode: "full-access",
      interactionMode: "default",
    } as OrchestrationV2ThreadShell),
});

it.effect.each([false, true])("keeps values out of records and traces (older peer: %s)", (older) =>
  Effect.gen(function* () {
    const logs: unknown[] = [];
    yield* prove(older, logs).pipe(
      Effect.provide(
        Logger.layer([
          Logger.map(Logger.formatJson, (entry) => {
            logs.push(entry);
          }),
        ]),
      ),
    );
  }),
);

const prove = (older: boolean, logs: unknown[]) =>
  Effect.gen(function* () {
    fixture.runs.length = 0;
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const database = yield* Layer.build(Sqlite.layer({ filename: ":memory:" }));
    const registrations = older
      ? McpHttpServer.toolkitRegistration(
          oldToolkit,
          McpToolAccess.toLayer(oldToolkit, { t3_bot_linked_run: peerRun }),
        )
      : McpHttpServer.toolkitRegistration(
          newToolkit,
          McpToolAccess.toLayer(newToolkit, {
            t3_bot_linked_run: peerRun,
            t3_bot_linked_secret_run: McpToolAccess.writes(nukoPeerSecretRunHandler, {
              linkedCallers: "allowed",
            }),
          }),
        );
    const peer = yield* servePeer(
      destination,
      registrations.pipe(
        Layer.provide(Layer.succeedContext(database)),
        Layer.provide(Layer.merge(layerThreads, Path.layer)),
      ),
    ).pipe(Effect.withTracer(tracer));
    const local = yield* Layer.build(
      layerForwarding.pipe(
        Layer.provideMerge(layerLinkingEnvironment(home)),
        Layer.provideMerge(layerThreads),
      ),
    );
    yield* linkTo(Context.get(local, PeerLinks), peer, "full-access");
    let homeArgs: unknown;
    const homeContext = yield* Layer.build(
      McpHttpServer.toolkitRegistration(
        homeToolkit,
        McpToolAccess.toLayer(homeToolkit, {
          t3_bot_run: McpToolAccess.actsAsCaller((args) => {
            homeArgs = args;
            return nukoBotRunHandler(args);
          }),
        }),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeedContext(local)),
        Layer.provide(Layer.mock(BotService)({ isBot: () => Effect.succeed(true) })),
      ),
    );
    const result = yield* Context.get(homeContext, McpServer.McpServer)
      .callTool({ name: NukoBotRun.name, arguments: input })
      .pipe(
        Effect.provideService(Mcp.McpInvocationContext, {
          client: undefined,
          thread: {
            threadId,
            providerSessionId: "bot-session",
            providerInstanceId,
            bot: true,
          },
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          requestNamespace: "bot",
          environmentId: home.environmentId,
          linkedEnvironments: true,
        }),
        Effect.provideService(McpSchema.McpServerClient, {
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: {},
          clientInfo: { name: "fixture", version: "1" },
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "fixture", version: "1" },
          },
          getClient: Effect.die("the Bot does not need a reverse client"),
        }),
        Effect.provideService(Toolkit.RecordToolArguments, true),
        Effect.withTracer(tracer),
      );
    const db = Context.get(database, SqlClient.SqlClient);
    if (older) {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Update it before trying again");
      expect(fixture.runs).toEqual([]);
    } else {
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({ stdout: "[OP DEMO_LOGIN]" });
      expect(fixture.runs).toEqual([
        { command: input.command, secrets: { DEMO_LOGIN: fixture.value } },
      ]);
      const rows = yield* db`SELECT command, secret_names FROM nuko_linked_command_runs`;
      expect(rows).toEqual([{ command: input.command, secret_names: '["DEMO_LOGIN"]' }]);
    }
    expect(spans.some((span) => span.name === "PeerMcpClient.call")).toBe(true);
    const attributes = spans.map((span) => Object.fromEntries(span.attributes));
    // Effect records a call's arguments only for a tool the server registers; an older peer has none.
    expect(
      attributes.some(
        (span) =>
          span["gen_ai.tool.name"] === NukoPeerSecretRun.name &&
          typeof span["gen_ai.tool.call.arguments"] === "string",
      ),
    ).toBe(!older);
    expect(homeArgs).toEqual(input);
    const stored = older ? undefined : yield* storeProviderCall(homeArgs, result);
    const captured = JSON.stringify({ attributes, logs, result, stored });
    for (const form of [
      fixture.value,
      encodeURIComponent(fixture.value),
      Buffer.from(fixture.value).toString("base64"),
    ]) {
      expect(captured.includes(form)).toBe(false);
    }
  }).pipe(
    Effect.scoped,
    Effect.provideService(Toolkit.RecordToolArguments, true),
    Effect.provide(NodeHttpServer.layerTest),
  );

const storeProviderCall = (args: unknown, result: McpSchema.CallToolResult) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = DateTime.makeUnsafe(0);
    const itemId = TurnItemId.make("mcp-call");
    // Replay the provider's MCP call input and result into the durable thread projection.
    yield* store.apply({
      id: EventId.make("completed-mcp-call"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: itemId,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "t3-code.t3_bot_run",
        input: args,
        output: result.structuredContent,
      },
    });
    const stored = yield* store.getTurnItem({ threadId, itemId });
    expect(stored).toMatchObject({ input });
    return stored;
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(Layer.provide(Layer.merge(layerMemory, NodeCrypto.layerDigest))),
    ),
  );

it("validates reference syntax, variable names and the entry limit", () => {
  const accepts = Schema.is(NukoBotRun.parametersSchema);
  expect(accepts(input)).toBe(true);
  expect(accepts({ ...input, secrets: { bad: input.secrets.DEMO_LOGIN } })).toBe(false);
  expect(accepts({ ...input, secrets: { DEMO_LOGIN: "arbitrary value" } })).toBe(false);
  expect(accepts({ ...input, secrets: { DEMO_LOGIN: "op://Vault/Item/Section/field" } })).toBe(
    true,
  );
  expect(accepts({ ...input, secrets: { DEMO_LOGIN: "op://Vault/Item" } })).toBe(false);
  expect(accepts({ ...input, secrets: { DEMO_LOGIN: "op://Vault/Item/a/b/c" } })).toBe(false);
  expect(
    accepts({
      ...input,
      secrets: Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [`VALUE_${i}`, input.secrets.DEMO_LOGIN]),
      ),
    }),
  ).toBe(false);
});
