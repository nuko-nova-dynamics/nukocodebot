import { Client, InMemoryTransport, specTypeSchemas } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpServer, type McpSchema, type Tool } from "effect/ai";
import { describe, expect, it } from "vite-plus/test";

import { BotService } from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import { advertisedJsonSchema } from "../../mcp/advertisedJsonSchema.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { OrchestratorMcpService } from "../../mcp/OrchestratorMcpService.ts";
import { BotToolkit } from "../../mcp/toolkits/bot/tools.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import { CheckBackService } from "../checkBacks/CheckBackService.ts";
import { IntentService } from "../intents/IntentService.ts";
import { NukoMaintenanceToolkit, nukoMaintenanceHandlers } from "../maintenanceStatus.ts";
import { BotHistorySearchService } from "../memory/HistorySearchService.ts";
import { registerBotMemoryTools } from "../memory/register.ts";
import { BotMemoryToolkit } from "../memory/tools.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { renderOwnerJson, setNukoOwner } from "../owner.ts";
import { ProposalService } from "../proposals/ProposalService.ts";
import * as NukoRoutineTools from "../routines/mcp.ts";
import { RoutineService } from "../routines/RoutineService.ts";
import * as NukoThreadMove from "../threadProjectMove/mcp.ts";
import { WaitService } from "../waits/WaitService.ts";
import { WatcherService } from "../watchers/WatcherService.ts";
import { nukoCompactOutputSchema, nukoCompactOutputSchemaField } from "./compactSchema.ts";
import { NUKO_CORE_EAGER_BOT_TOOLS } from "./eagerTools.ts";

const mockServices = Layer.mergeAll(
  Layer.mock(BotHistorySearchService)({}),
  Layer.mock(BotService)({}),
  Layer.mock(CheckBackService)({}),
  Layer.mock(IntentService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(OpenWork)({}),
  Layer.mock(OrchestratorMcpService)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerMcpClient)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectionStoreV2)({}),
  Layer.mock(ProposalService)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(RoutineService)({}),
  Layer.mock(ScheduledTaskService)({}),
  ServerConfig.layerTest(process.cwd(), { prefix: "nuko-compact-schema-test-" }),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(WaitService)({}),
  Layer.mock(WatcherService)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const memoryConfig = {
  hindsight: {
    url: new URL("https://compact-schema-test.invalid/"),
    bots: new Map(),
    reservedBanks: new Set<string>(),
    validBanks: true,
  },
};

const registerWithMcpHttpServer = () =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    return mcp.tools.map(({ tool }) => tool);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpHttpServer.layerBotTools,
        McpHttpServer.toolkitRegistration(
          NukoRoutineTools.RoutineToolkit,
          NukoRoutineTools.routineToolHandlers,
        ),
        McpHttpServer.toolkitRegistration(NukoMaintenanceToolkit, nukoMaintenanceHandlers),
        registerBotMemoryTools(McpHttpServer.toolkitRegistration, memoryConfig),
        McpHttpServer.toolkitRegistration(
          NukoThreadMove.ThreadMoveToolkit,
          NukoThreadMove.threadMoveToolHandlers,
        ),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(mockServices),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
    Effect.runPromise,
  );

const rawNukoToolsByName = (): ReadonlyMap<string, Tool.Any> => {
  const all: ReadonlyArray<Tool.Any> = [
    ...Object.values(BotToolkit.tools),
    ...Object.values(NukoRoutineTools.RoutineToolkit.tools),
    ...Object.values(NukoMaintenanceToolkit.tools),
    ...Object.values(BotMemoryToolkit.tools),
    ...Object.values(NukoThreadMove.ThreadMoveToolkit.tools),
  ];
  return new Map(all.map((tool) => [tool.name, tool]));
};

const rawOutputJsonSchema = (tool: Tool.Any): McpSchema.ToolOutputJson | undefined => {
  const doc = Schema.toJsonSchemaDocument(tool.successSchema, { onExcessProperty: "ignore" });
  const schema =
    Object.keys(doc.definitions).length === 0
      ? doc.schema
      : { ...doc.schema, $defs: doc.definitions };
  if (schema.type === "string") return undefined;
  return schema as McpSchema.ToolOutputJson;
};

const containsKey = (value: unknown, targetKey: string): boolean => {
  if (Array.isArray(value)) return value.some((item) => containsKey(item, targetKey));
  if (value === null || typeof value !== "object") return false;
  if (targetKey in value) return true;
  return Object.values(value).some((child) => containsKey(child, targetKey));
};

describe("nukoCompactOutputSchema", () => {
  it("omits outputSchema when undefined and compacts schemas without mutating inputs", () => {
    expect(nukoCompactOutputSchemaField(undefined)).toEqual({});

    const raw: McpSchema.ToolOutputJson = {
      type: "object",
      title: "Response",
      description: "Full response object",
      additionalProperties: true,
      properties: {
        status: {
          type: "string",
          enum: ["ok", "failed"],
          description: "Status enum",
          minLength: 2,
          maxLength: 10,
        },
        flag: {
          anyOf: [{ type: "boolean", enum: [true] }, { type: "null" }],
        },
        items: {
          type: "array",
          minItems: 0,
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              id: { type: "string", pattern: "^[a-z]+$" },
              nested: { type: "object", properties: { deep: { type: "number" } } },
            },
            required: ["id"],
            additionalProperties: true,
          },
        },
        detail: {
          anyOf: [
            {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
              additionalProperties: true,
            },
            { type: "null" },
          ],
        },
      },
      required: ["status", "items"],
    };
    const snapshot = JSON.stringify(raw);
    const compacted = nukoCompactOutputSchema(raw);

    // Original schema object must not be mutated.
    expect(JSON.stringify(raw)).toBe(snapshot);

    expect(compacted).toEqual({
      type: "object",
      properties: {
        status: { type: "string", enum: ["ok", "failed"] },
        flag: { anyOf: [{ type: "boolean" }, { type: "null" }] },
        items: { type: "array" },
        detail: { anyOf: [{ type: "object" }, { type: "null" }] },
      },
      required: ["status", "items"],
    });
  });

  it("merges closed tagged unions, preserves open/optional-tag unions with root type object, preserves oneOf, and never prunes surviving $ref targets", () => {
    const validator = new AjvJsonSchemaValidator();

    // 1. Closed tagged union (`additionalProperties: false` + required `tag` on every branch) merges safely.
    const closedTaggedUnion: McpSchema.ToolOutputJson = {
      anyOf: [
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["created"] },
            id: { type: "string", minLength: 1 },
          },
          required: ["kind", "id"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["skipped"] },
            reason: { type: "string", description: "Why skipped" },
          },
          required: ["kind", "reason"],
          additionalProperties: false,
        },
      ],
    };
    const mergedClosed = nukoCompactOutputSchema(closedTaggedUnion);
    expect(mergedClosed).toEqual({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["created", "skipped"] },
        id: { type: "string" },
        reason: { type: "string" },
      },
      required: ["kind"],
    });
    const checkClosed = validator.getValidator(mergedClosed);
    expect(checkClosed({ kind: "created", id: "1" }).valid).toBe(true);
    expect(checkClosed({ kind: "skipped", reason: "dup" }).valid).toBe(true);

    // 2. Open tagged union with disjoint properties must NOT merge (would reject valid extra properties on the open branch).
    const openTaggedUnion: McpSchema.ToolOutputJson = {
      anyOf: [
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["created"] },
            id: { type: "string", minLength: 1 },
          },
          required: ["kind", "id"],
          additionalProperties: true,
        },
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["skipped"] },
            reason: { type: "string", description: "Why skipped" },
          },
          required: ["kind", "reason"],
          additionalProperties: true,
        },
      ],
    };
    const compactedOpen = nukoCompactOutputSchema(openTaggedUnion);
    expect(compactedOpen).toEqual({
      type: "object",
      anyOf: [
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["created"] },
            id: { type: "string" },
          },
          required: ["kind", "id"],
        },
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["skipped"] },
            reason: { type: "string" },
          },
          required: ["kind", "reason"],
        },
      ],
    });
    // Valid against branch 2 (`additionalProperties: true`) even with non-string `id`.
    expect(
      validator.getValidator(compactedOpen)({ kind: "skipped", reason: "ok", id: 123 }).valid,
    ).toBe(true);

    // 3. Optional tag (not in `required` of every branch) must NOT be treated as a discriminant.
    const optionalTagUnion: McpSchema.ToolOutputJson = {
      anyOf: [
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["a"] },
            value: { type: "string" },
          },
          required: ["value"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["b"] },
            value: { type: "number" },
          },
          required: ["kind", "value"],
          additionalProperties: false,
        },
      ],
    };
    const compactedOptionalTag = nukoCompactOutputSchema(optionalTagUnion);
    expect(compactedOptionalTag.type).toBe("object");
    expect(Array.isArray(compactedOptionalTag.anyOf)).toBe(true);
    expect(validator.getValidator(compactedOptionalTag)({ value: "hello" }).valid).toBe(true);

    // 4. Unused $defs are dropped, while live $defs (including transitive refs) and sibling $ref targets stay intact.
    const withUnusedDefs: McpSchema.ToolOutputJson = {
      type: "object",
      properties: {
        node: {
          type: "object",
          properties: { child: { $ref: "#/$defs/Node" } },
        },
      },
      $defs: { Node: { type: "object", properties: { label: { type: "string" } } } },
    };
    expect(nukoCompactOutputSchema(withUnusedDefs)).toEqual({
      type: "object",
      properties: { node: { type: "object" } },
    });

    const withLiveAndTransitiveRefs: McpSchema.ToolOutputJson = {
      type: "object",
      properties: {
        root: { $ref: "#/$defs/Node" },
        container: {
          type: "object",
          properties: {
            nested: { type: "string", pattern: "^[a-z]+$" },
            unrelated: { type: "object", properties: { deep: { type: "number" } } },
          },
        },
        alias: { $ref: "#/properties/container/properties/nested" },
      },
      $defs: {
        Node: {
          type: "object",
          description: "Recursive node",
          properties: { leaf: { $ref: "#/$defs/Leaf" } },
          required: ["leaf"],
        },
        Leaf: {
          type: "string",
          minLength: 1,
        },
        Unused: {
          type: "number",
        },
      },
    };
    const compactedRefs = nukoCompactOutputSchema(withLiveAndTransitiveRefs);
    expect(compactedRefs).toEqual({
      type: "object",
      properties: {
        root: { $ref: "#/$defs/Node" },
        container: {
          type: "object",
          properties: {
            nested: { type: "string", pattern: "^[a-z]+$" },
            unrelated: { type: "object" },
          },
        },
        alias: { $ref: "#/properties/container/properties/nested" },
      },
      $defs: {
        Node: {
          type: "object",
          description: "Recursive node",
          properties: { leaf: { $ref: "#/$defs/Leaf" } },
          required: ["leaf"],
        },
        Leaf: {
          type: "string",
          minLength: 1,
        },
      },
    });
    const checkRefs = validator.getValidator(compactedRefs);
    expect(checkRefs({ root: { leaf: "ok" }, alias: "abc" }).valid).toBe(true);

    // 5. `oneOf` preserves discriminating constraints and distinct object branches intact.
    const withOneOf: McpSchema.ToolOutputJson = {
      type: "object",
      properties: {
        token: {
          oneOf: [
            { type: "string", pattern: "^[a-z]+$" },
            { type: "string", pattern: "^[0-9]+$" },
          ],
        },
        payload: {
          oneOf: [
            {
              type: "object",
              properties: { mode: { const: "a" }, a: { type: "string" } },
              required: ["mode", "a"],
            },
            {
              type: "object",
              properties: { mode: { const: "b" }, b: { type: "number" } },
              required: ["mode", "b"],
            },
          ],
        },
      },
      required: ["token", "payload"],
    };
    const compactedOneOf = nukoCompactOutputSchema(withOneOf);
    expect(compactedOneOf).toEqual(withOneOf);
    const checkOneOf = validator.getValidator(compactedOneOf);
    expect(checkOneOf({ token: "abc", payload: { mode: "a", a: "hi" } }).valid).toBe(true);
    expect(checkOneOf({ token: "123", payload: { mode: "b", b: 42 } }).valid).toBe(true);
  });

  it("compacts advertised outputSchema across all registered Nuko tools and eager Bot tools while preserving inputSchema byte-for-byte", async () => {
    const owner = { name: "Julio", pronouns: "he" } as const;
    setNukoOwner(owner);
    const advertisedTools = await registerWithMcpHttpServer();
    const rawByName = rawNukoToolsByName();

    expect(advertisedTools.length).toBe(rawByName.size);
    expect(advertisedTools.length).toBeGreaterThanOrEqual(72);

    let allBeforeChars = 0;
    let allAfterChars = 0;
    let allBeforeBytes = 0;
    let allAfterBytes = 0;
    let eagerBeforeChars = 0;
    let eagerAfterChars = 0;
    let eagerBeforeBytes = 0;
    let eagerAfterBytes = 0;
    let eagerCount = 0;

    for (const advertisedTool of advertisedTools) {
      const rawTool = rawByName.get(advertisedTool.name);
      expect(rawTool, `missing source tool ${advertisedTool.name}`).toBeDefined();
      if (rawTool === undefined) continue;

      // inputSchema stays byte-identical to owner-rendered advertisedJsonSchema.
      expect(JSON.stringify(advertisedTool.inputSchema)).toBe(
        JSON.stringify(renderOwnerJson(advertisedJsonSchema(rawTool), owner)),
      );

      const rawOutput = rawOutputJsonSchema(rawTool);
      if (rawOutput === undefined) {
        expect(advertisedTool.outputSchema).toBeUndefined();
        continue;
      }

      expect(
        advertisedTool.outputSchema,
        `missing compacted outputSchema on ${advertisedTool.name}`,
      ).toBeDefined();
      const compacted = advertisedTool.outputSchema!;

      // Structural JSON Schema validity: object root or valid union, top-level keys preserved.
      expect(typeof compacted).toBe("object");
      expect(compacted !== null && !Array.isArray(compacted)).toBe(true);
      expect(compacted.type === "object" || Array.isArray(compacted.anyOf)).toBe(true);
      if (
        rawOutput.type === "object" &&
        typeof rawOutput.properties === "object" &&
        rawOutput.properties !== null
      ) {
        expect(compacted.type).toBe("object");
        expect(Object.keys((compacted.properties ?? {}) as Record<string, unknown>)).toEqual(
          Object.keys(rawOutput.properties as Record<string, unknown>),
        );
      }
      if (Array.isArray(rawOutput.required)) {
        expect(compacted.required).toEqual(rawOutput.required);
      }
      expect(containsKey(compacted, "description")).toBe(false);
      expect(containsKey(compacted, "pattern")).toBe(false);
      expect(containsKey(compacted, "minLength")).toBe(false);
      expect(containsKey(compacted, "maxLength")).toBe(false);

      const beforeJson = JSON.stringify(renderOwnerJson(rawOutput, owner));
      const afterJson = JSON.stringify(compacted);
      expect(afterJson.length).toBeLessThanOrEqual(beforeJson.length);

      allBeforeChars += beforeJson.length;
      allAfterChars += afterJson.length;
      allBeforeBytes += Buffer.byteLength(beforeJson, "utf8");
      allAfterBytes += Buffer.byteLength(afterJson, "utf8");

      if (NUKO_CORE_EAGER_BOT_TOOLS.has(advertisedTool.name)) {
        eagerCount += 1;
        eagerBeforeChars += beforeJson.length;
        eagerAfterChars += afterJson.length;
        eagerBeforeBytes += Buffer.byteLength(beforeJson, "utf8");
        eagerAfterBytes += Buffer.byteLength(afterJson, "utf8");
      }
    }

    // Structural JSON Schema validity: every advertised outputSchema has root `type: "object"`
    // and validates with both AJV and MCP SDK v1 (2025-11-25) `tools/list` wire parsing.
    const ajvValidator = new AjvJsonSchemaValidator();
    for (const advertisedTool of advertisedTools) {
      if (advertisedTool.outputSchema !== undefined) {
        expect(
          advertisedTool.outputSchema.type,
          `root outputSchema.type must be "object" on ${advertisedTool.name}`,
        ).toBe("object");
        expect(() => ajvValidator.getValidator(advertisedTool.outputSchema!)).not.toThrow();
      }
    }

    // Validate 100% of advertised tools against MCP 2025-11-25 (v1 wire schema requiring root `type: "object"`)
    // via a live Client.listTools() handshake, AND against MCP 2026 neutral specTypeSchemas.
    const neutralValidation = specTypeSchemas.ListToolsResult["~standard"].validate({
      tools: advertisedTools,
    });
    expect("issues" in neutralValidation ? neutralValidation.issues : undefined).toBeUndefined();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "compact-schema-test", version: "1.0.0" },
      { jsonSchemaValidator: ajvValidator },
    );
    serverTransport.onmessage = (message) => {
      if (!("method" in message) || !("id" in message)) return;
      if (message.method === "initialize") {
        void serverTransport.send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "Nuko", version: "1.0.0" },
          },
        });
      } else if (message.method === "tools/list") {
        void serverTransport.send({
          jsonrpc: "2.0",
          id: message.id,
          result: { tools: advertisedTools },
        });
      }
    };
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.length).toBe(advertisedTools.length);
    } finally {
      await client.close();
    }

    expect(eagerCount).toBe(NUKO_CORE_EAGER_BOT_TOOLS.size);

    // Non-brittle reduction floor across all registered Nuko tools and eager Bot tools
    // so adding new Nuko tools does not break CI while still enforcing >=80% outputSchema compaction.
    expect(allBeforeChars).toBeGreaterThan(140_000);
    expect(allBeforeBytes).toBe(allBeforeChars);
    expect(allAfterBytes).toBe(allAfterChars);
    expect(allAfterBytes / allBeforeBytes).toBeLessThan(0.2);

    expect(eagerBeforeChars).toBeGreaterThan(35_000);
    expect(eagerBeforeBytes).toBe(eagerBeforeChars);
    expect(eagerAfterBytes).toBe(eagerAfterChars);
    expect(eagerAfterBytes / eagerBeforeBytes).toBeLessThan(0.2);
  });

  it("preserves URI-escaped $ref targets, literal object const values, and branch-level not/oneOf constraints under AJV", () => {
    const ajvValidator = new AjvJsonSchemaValidator();

    // 1. URI-escaped $ref (`#/$defs/status%20detail`) must not prune `$defs["status detail"]`.
    const uriRefSchema = {
      type: "object",
      properties: {
        detail: { $ref: "#/$defs/status%20detail" },
      },
      required: ["detail"],
      $defs: {
        "status detail": {
          type: "object",
          properties: {
            code: { type: "string" },
          },
          required: ["code"],
        },
      },
    };
    const compactedUriRef = nukoCompactOutputSchema(uriRefSchema);
    const validateUriRef = ajvValidator.getValidator(
      compactedUriRef as Parameters<typeof ajvValidator.getValidator>[0],
    );
    expect(validateUriRef({ detail: { code: "ok" } }).valid).toBe(true);

    // 2. Object-valued `const` containing `type: "object"` / `properties` must remain literal.
    const constSchema = {
      type: "object",
      properties: {
        template: {
          const: {
            type: "object",
            properties: {
              a: { type: "string", description: "literal description" },
            },
          },
        },
      },
      required: ["template"],
    };
    const compactedConst = nukoCompactOutputSchema(constSchema);
    const validateConst = ajvValidator.getValidator(
      compactedConst as Parameters<typeof ajvValidator.getValidator>[0],
    );
    expect(
      validateConst({
        template: {
          type: "object",
          properties: {
            a: { type: "string", description: "literal description" },
          },
        },
      }).valid,
    ).toBe(true);

    // 3. Tagged union branch with `not` must not be merged into a flat schema that drops `not`.
    const notBranchSchema = {
      anyOf: [
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["a"] },
            value: { type: "string" },
          },
          required: ["kind", "value"],
          additionalProperties: false,
          not: { properties: { value: { const: "forbidden" } } },
        },
        {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["b"] },
            count: { type: "number" },
          },
          required: ["kind", "count"],
          additionalProperties: false,
        },
      ],
    };
    const compactedNot = nukoCompactOutputSchema(notBranchSchema);
    const validateNot = ajvValidator.getValidator(
      compactedNot as Parameters<typeof ajvValidator.getValidator>[0],
    );
    expect(validateNot({ kind: "a", value: "ok" }).valid).toBe(true);
    expect(validateNot({ kind: "a", value: "forbidden" }).valid).toBe(false);
  });
});
