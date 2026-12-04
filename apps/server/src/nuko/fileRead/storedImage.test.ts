import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { nukoWithoutBotImageBytes } from "./storedImage.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const database = SqlitePersistence.layerMemory;
const stores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provide(database));
const sink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
const git = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-stored-image-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
  getInstance: () => Effect.undefined,
});
const services = Layer.mergeAll(
  instances,
  stores,
  sink,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
  git,
);
const layer = Layer.mergeAll(services, ProviderEventIngestor.layer.pipe(Layer.provide(services)));

const instanceId = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");

const threadCreated = (now: DateTime.Utc) =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* ids.allocate.project({ fixtureName: "nuko-stored-image" });
    const threadId = yield* ids.allocate.thread({ fixtureName: "nuko-stored-image", projectId });
    const event: OrchestrationV2DomainEvent = {
      id: yield* ids.allocate.event({ threadId }),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: "Nico",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "claude-opus-5-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        branchPullRequest: null,
        activeOrderKey: null,
        activeProviderThreadId: ids.derive.providerThread({ driver, nativeThreadId: "native" }),
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    };
    return event;
  });

it.layer(layer)("a Bot's screenshot in its thread", (it) => {
  it.effect("stores what the image was and none of its bytes, as each provider reports it", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const created = yield* threadCreated(now);
      yield* (yield* EventSink.EventSinkV2).write({ events: [created] });
      const providerSessionId = yield* ids.allocate.providerSession({
        providerInstanceId: instanceId,
        threadId: created.threadId,
      });
      // Small enough that upstream's image serving would keep it.
      const base64 = Buffer.alloc(20_000, 9).toString("base64");
      const metadata = JSON.stringify({
        kind: "image",
        path: "/Users/julio/shot.png",
        size: 20_000,
        mimeType: "image/png",
      });
      const outputs = {
        mcp__nuko__t3_bot_file_read: {
          content: [
            { type: "text", text: metadata },
            { type: "image", source: { type: "base64", media_type: "image/png", data: base64 } },
          ],
        },
        "nuko.t3_bot_file_read": {
          content: [
            { type: "text", text: metadata },
            { type: "image", data: base64, mimeType: "image/png" },
          ],
        },
        mcp__nuko__t3_bot_mcp_call: {
          content: [
            { type: "text", text: metadata },
            { type: "image", data: base64, mimeType: "image/png" },
          ],
        },
      };
      const items = Object.entries(outputs).map(
        ([toolName, output], index): OrchestrationV2TurnItem => ({
          id: TurnItemId.make(`turn-item:bot-shot-${index}`),
          threadId: created.threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index + 1,
          status: "completed",
          title: toolName,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "dynamic_tool",
          toolName,
          input: { path: "~/shot.png" },
          output,
        }),
      );
      for (const turnItem of items) {
        yield* ingestor.ingestNormalized({
          providerSessionId,
          providerInstanceId: instanceId,
          threadId: created.threadId,
          event: { type: "turn_item.updated", driver, turnItem },
        });
      }

      const stored = yield* events
        .read({ threadId: created.threadId, eventType: "turn-item.updated" })
        .pipe(Stream.runCollect);
      assert.equal(stored.length, 3);
      assert.equal(JSON.stringify(Array.from(stored, (row) => row.event)).includes(base64), false);
      for (const item of items) {
        const projected = yield* projections.getTurnItem({
          threadId: created.threadId,
          itemId: item.id,
        });
        const text = JSON.stringify(projected);
        assert.equal(text.includes(base64), false);
        assert.equal(text.includes('\\"path\\":\\"/Users/julio/shot.png\\"'), true);
        assert.equal(text.includes('"sizeBytes":20000'), true);
        assert.equal(text.includes("image/png"), true);
      }
    }),
  );
});

it("keeps an MCP tool's non-image data in the thread and strips only its image blocks", () => {
  const bytes = "A".repeat(200);
  const item = {
    type: "dynamic_tool",
    toolName: "mcp__t3-code__t3_bot_mcp_call",
    output: {
      structuredContent: { content: [{ type: "text", text: "ok" }], data: bytes },
      content: [
        { type: "image", data: bytes, mimeType: "image/png" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: bytes } },
      ],
    },
  } as unknown as OrchestrationV2TurnItem;
  const stored = nukoWithoutBotImageBytes(item) as unknown as {
    output: {
      structuredContent: { data: string };
      content: ReadonlyArray<Record<string, unknown>>;
    };
  };
  assert.strictEqual(stored.output.structuredContent.data, bytes);
  assert.deepStrictEqual(stored.output.content[0], {
    type: "image",
    mimeType: "image/png",
    sizeBytes: 150,
  });
  assert.deepStrictEqual(stored.output.content[1], {
    type: "image",
    source: { type: "base64", media_type: "image/png", sizeBytes: 150 },
  });
});
