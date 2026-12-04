import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ContextHandoffId,
  EventId,
  type ModelSelection,
  type OrchestrationV2ContextHandoff,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const providerThreadId = ProviderThreadId.make("provider-thread:card-handoff");
const answerItem = TurnItemId.make("item:card-handoff:answer");
const otherItem = TurnItemId.make("item:card-handoff:other");

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make(`event:${threadId}:thread`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:card-handoff"),
        title: "Card handoff",
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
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
    });
  });

/** A handoff to `target` whose history holds the answer, delivered as `delivery` says. */
const handoff = (
  threadId: ThreadId,
  target: string,
  delivery: OrchestrationV2ContextHandoff["delivery"],
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make(`event:${threadId}:${target}`),
      type: "context-handoff.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ContextHandoffId.make(`handoff:${threadId}:${target}`),
        transferId: null,
        threadId,
        targetRunId: RunId.make(target),
        fromProviderThreadIds: [providerThreadId],
        toProviderThreadId: providerThreadId,
        coveredRunOrdinals: { from: 2, to: 2 },
        strategy: "delta_since_target_last_seen",
        status: "ready",
        summaryMessageId: null,
        summaryText: "",
        history: {
          messages: [
            {
              role: "user",
              text: "> Ship it?\n\nA",
              threadId,
              runId: RunId.make("run:answer"),
              itemId: answerItem,
              providerThreadId,
              status: "completed",
              kind: "user_message",
            },
          ],
          coverage: "delta",
          omittedItems: 0,
        },
        ...(delivery === undefined ? {} : { delivery }),
        createdByProviderInstanceId: modelSelection.instanceId,
        createdAt: now,
        updatedAt: now,
      },
    });
  });

it.effect("lists only the turns whose start handed the answer to the provider", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:card-handoff");
    const elsewhere = ThreadId.make("thread:card-handoff-elsewhere");
    yield* createThread(threadId);
    yield* createThread(elsewhere);
    const delivered = (status: "pending" | "injected" | "inline", itemIds = [answerItem]) => ({
      nativeThreadId: "native",
      status,
      itemIds,
    });
    // Held back, as /compact does: no delivery written.
    yield* handoff(threadId, "run:compact", undefined);
    // Written before injection and not confirmed.
    yield* handoff(threadId, "run:pending", delivered("pending"));
    // Delivered, but without the answer (left out for the token budget).
    yield* handoff(threadId, "run:other", delivered("inline", [otherItem]));
    yield* handoff(threadId, "run:inline", delivered("inline"));
    yield* handoff(threadId, "run:injected", delivered("injected"));
    yield* handoff(elsewhere, "run:elsewhere", delivered("inline"));

    const targets = yield* store.nukoHandoffTargetRunIds(threadId, [answerItem]);
    assert.deepStrictEqual(targets.toSorted(), [
      RunId.make("run:injected"),
      RunId.make("run:inline"),
    ]);
    assert.deepStrictEqual(yield* store.nukoHandoffTargetRunIds(threadId, []), []);
  }).pipe(Effect.provide(layerTest)),
);
