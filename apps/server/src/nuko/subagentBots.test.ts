import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  NodeId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { archivedStandbyBots } from "./standby/snapshot.ts";

const botId = ThreadId.make("thread:bot");
const providerInstanceId = ProviderInstanceId.make("claude");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };
const createdAt = DateTime.makeUnsafe("2026-11-30T05:00:00.000Z");
const childAt = DateTime.makeUnsafe("2026-11-30T05:07:00.000Z");

const botThread: OrchestrationV2AppThread = {
  createdBy: "user",
  creationSource: "web",
  id: botId,
  projectId: ProjectId.make("project:bots"),
  title: "Nico",
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: botId },
  forkedFrom: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  botConfig: { enabled: true, muteChildren: false, chief: true },
};

const childOf = (parentThread: OrchestrationV2AppThread) =>
  makeSubagentChildThread({
    parentThread,
    childThreadId: ThreadId.make("thread:subagent:tool-task"),
    parentNodeId: NodeId.make("node:tool-task"),
    activeProviderThreadId: null,
    providerInstanceId,
    modelSelection,
    title: "t3-code/request_secret",
    now: childAt,
    createdBy: "agent",
    creationSource: "provider",
  });

it("gives a Bot's subagent child no Bot config", () => {
  assert.notProperty(childOf(botThread), "botConfig");
});

const projectionLayer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const seedThreads = Effect.fn("test.seedThreads")(function* (
  threads: ReadonlyArray<OrchestrationV2AppThread>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  for (const thread of threads) {
    yield* store.apply({
      id: EventId.make(`event:${thread.id}`),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: thread.createdAt,
      payload: thread,
    });
  }
  return store;
});

it.effect("keeps only the real archived Bot when preparing the standby recall roster", () =>
  Effect.gen(function* () {
    const archivedAt = DateTime.makeUnsafe("2026-11-30T05:10:00.000Z");
    const archivedBot = { ...botThread, archivedAt };
    const archivedChild = { ...childOf(archivedBot), botConfig: botThread.botConfig, archivedAt };
    const standbyId = ThreadId.make("thread:standby");
    const archivedStandIn = {
      ...archivedBot,
      id: standbyId,
      lineage: { ...archivedBot.lineage, rootThreadId: standbyId },
      botConfig: {
        enabled: true,
        muteChildren: false,
        standbyOf: { homeEnvironmentId: EnvironmentId.make("home"), botThreadId: botId },
      } as const,
    };
    yield* seedThreads([archivedBot, archivedChild, archivedStandIn]);
    assert.deepEqual(
      (yield* archivedStandbyBots()).map(({ id }) => id),
      [botId],
    );
  }).pipe(Effect.provide(projectionLayer)),
);
