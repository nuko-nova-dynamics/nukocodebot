import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  makeNukoPushOutboxDeliverer,
  makeNukoUserDeliveryProcessor,
} from "../notifications/userDeliveryOutbox.ts";
import { buildNukoPushDelivery } from "../push/events.ts";
import { makePostToOwner } from "./postToOwner.ts";

const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
const layerServer = ProviderReplayHarness.layerWithRegistry(
  { name: "post-to-owner" },
  ProviderAdapterRegistry.layerFromAdapters([]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
).pipe(
  Layer.provideMerge(Layer.mergeAll(ProjectionStore.layer, IdAllocator.layer)),
  Layer.provideMerge(layerDatabase),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const bot = ThreadId.make("thread:chief");
const shown = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.flatMap((item) => (item.type === "dynamic_tool" ? [sentMessageFromToolItem(item)] : []));

it.effect("shows, marks unread, lists and pushes one message to Alex, without a turn", () =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-chief"),
      threadId: bot,
      projectId: ProjectId.make("project:chief"),
      title: "Scout",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      botConfig: { enabled: true, muteChildren: false, chief: true },
      createdBy: "user",
      creationSource: "web",
    });

    const visitedAt = "2026-12-04T12:00:00.000Z";
    const postedAt = "2026-12-04T13:00:00.000Z";
    yield* TestClock.setTime(Date.parse(visitedAt));
    yield* engine.dispatch({
      type: "thread.visit",
      commandId: CommandId.make("visit-chief"),
      threadId: bot,
      visitedAt,
    });
    yield* TestClock.setTime(Date.parse(postedAt));
    const processor = makeNukoUserDeliveryProcessor({ sql, engine, projections });
    const seen = yield* Deferred.make<void>();
    yield* engine.streamDomainEvents.pipe(
      Stream.runForEach((event) =>
        processor
          .onDomainEvent(event)
          .pipe(
            Effect.andThen(
              event.type === "turn-item.updated" ? Deferred.succeed(seen, undefined) : Effect.void,
            ),
          ),
      ),
      Effect.forkChild({ startImmediately: true }),
    );

    const post = yield* makePostToOwner;
    yield* post(bot, "brief-1", "Needs you: pick a domain.");
    yield* post(bot, "brief-1", "Needs you: pick a domain.");

    const chat = yield* projections.getThreadSnapshotWindow(bot, {
      rowLimit: 50,
      userTurnLimit: 5,
    });
    assert.deepStrictEqual(shown(chat.projection.turnItems), ["Needs you: pick a domain."]);
    assert.lengthOf(chat.projection.runs, 0);

    yield* Deferred.await(seen);
    const shell = (yield* projections.getThreadShell(bot))!;
    assert.strictEqual(shell.botConfig?.messagedAt, postedAt);
    assert.strictEqual(DateTime.formatIso(shell.lastVisitedAt!), visitedAt);
    assert.deepStrictEqual(shell.botConfig?.chatLine, {
      at: postedAt,
      text: "Needs you: pick a domain.",
    });

    const pushed: Array<unknown> = [];
    const deliverer = makeNukoPushOutboxDeliverer({
      sql,
      environmentId: EnvironmentId.make("env:here"),
      projections,
      buildDelivery: buildNukoPushDelivery,
      listTargets: () => Effect.succeed([{ token: "alex-phone", registeredAt: 0 }]),
      sendToTarget: (_target, delivery) =>
        Effect.sync(() => {
          pushed.push(delivery.kind === "alert" ? delivery.payload.aps.alert.body : delivery.kind);
          return { status: "sent" as const };
        }),
    });
    yield* deliverer.flush();
    yield* deliverer.flush();
    assert.deepStrictEqual(pushed, ["Needs you: pick a domain."]);
  }).pipe(Effect.provide(layerServer)),
);
