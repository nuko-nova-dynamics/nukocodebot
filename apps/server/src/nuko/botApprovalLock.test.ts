import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type MilestoneEvent,
  MilestoneId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { nukoWakesOnAnswer } from "./approvalWake.ts";
import { NUKO_ORGANIZE_ONLY_KEYS, nukoBotApprovalCommandId } from "./botChain.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for these checks"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "nuko-bot-approval-lock" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const [ada, bea, worker] = ["ada", "bea", "worker"].map((name) =>
  ThreadId.make(`thread:approval-${name}`),
) as [ThreadId, ThreadId, ThreadId];
const requestA = RuntimeRequestId.make("request-a");
const requestB = RuntimeRequestId.make("request-b");

const setUp = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  let commands = 0;
  const next = (tag: string) => CommandId.make(`${tag}:${(commands += 1)}`);
  for (const [threadId, bot] of [
    [ada, true],
    [bea, true],
    [worker, false],
  ] as const) {
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:scratch"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "server",
      ...(bot ? { botConfig: { enabled: true, muteChildren: false } } : {}),
    });
  }
  const group = (leader: ThreadId) =>
    orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: next("group"),
      threadId: worker,
      groupedUnderThreadId: leader,
    });
  const ask = (requestId: RuntimeRequestId) =>
    orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: next("ask"),
      threadId: ada,
      nukoApprovalQuestions: [
        {
          threadId: worker,
          requestId,
          question: "Allow it? Yes / No",
          askedAt: "2026-11-28T10:00:00Z",
        },
      ],
    });
  /** The reason a Bot's answer fails: Nuko's refusal, or the orchestrator's own check after it. */
  const answer = (bot: ThreadId, requestId: RuntimeRequestId, decision: "accept" | "decline") =>
    Effect.exit(
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: nukoBotApprovalCommandId(bot, `${(commands += 1)}`),
        threadId: worker,
        requestId,
        decision,
      }),
    ).pipe(Effect.map((exit) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "dispatched")));
  return { orchestrator, projections, group, ask, answer };
});

it.effect("7. checks a Bot's answer under the grouping lock, against the worker's Bot now", () =>
  Effect.gen(function* () {
    const { group, answer } = yield* setUp;
    yield* group(ada);
    // Past Nuko's check, the orchestrator finds no such request: the answer was let through.
    assert.include(yield* answer(ada, requestA, "accept"), "was not found");
    yield* group(bea);
    assert.include(yield* answer(ada, requestA, "accept"), "is not this Bot's worker");
    assert.include(yield* answer(ada, requestA, "decline"), "is not this Bot's worker");
    assert.include(yield* answer(bea, requestA, "accept"), "was not found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "4. once a Bot asked Julio, the server refuses its accept and lets a decline through",
  () =>
    Effect.gen(function* () {
      const { group, ask, answer } = yield* setUp;
      yield* group(ada);
      yield* ask(requestA);
      assert.include(yield* answer(ada, requestA, "accept"), "only he can accept it");
      assert.include(yield* answer(ada, requestA, "decline"), "was not found");
      // A question about request A says nothing about request B on the same worker.
      assert.include(yield* answer(ada, requestB, "accept"), "was not found");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("5. closes the question of the request that resolved, and only that one", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, group, ask } = yield* setUp;
    yield* group(ada);
    yield* ask(requestA);
    const resolved = (requestId: RuntimeRequestId): MilestoneEvent =>
      ({
        id: MilestoneId.make(`milestone:${requestId}`),
        type: "thread.input_resolved",
        threadId: worker,
        workflowRunId: null,
        occurredAt: "2026-11-28T10:01:00Z",
        requestId,
        kind: "approval",
        resolution: "resolved",
      }) as unknown as MilestoneEvent;
    const questions = () =>
      projections
        .getThread(ada)
        .pipe(Effect.map((thread) => thread.botConfig?.approvalQuestions ?? []));
    assert.isFalse(yield* nukoWakesOnAnswer(resolved(requestB), projections, orchestrator));
    assert.lengthOf(yield* questions(), 1);
    assert.isTrue(yield* nukoWakesOnAnswer(resolved(requestA), projections, orchestrator));
    assert.deepEqual(yield* questions(), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "8. asking leaves the Bot's activity time alone, and an empty list removes the field",
  () =>
    Effect.gen(function* () {
      const { projections, group, ask, orchestrator } = yield* setUp;
      assert.deepEqual([...NUKO_ORGANIZE_ONLY_KEYS], ["nukoBotChain", "nukoApprovalQuestions"]);
      yield* group(ada);
      const before = (yield* projections.getThread(ada)).updatedAt;
      yield* ask(requestA);
      assert.deepEqual((yield* projections.getThread(ada)).updatedAt, before);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("clear"),
        threadId: ada,
        nukoApprovalQuestions: [],
      });
      assert.deepEqual((yield* projections.getThread(ada)).botConfig, {
        enabled: true,
        muteChildren: false,
      });
    }).pipe(Effect.provide(layerTest)),
);
