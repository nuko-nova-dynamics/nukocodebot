import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, beforeEach, it } from "@effect/vitest";
import { CommandId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type MilestoneEvent, MilestoneId } from "@t3tools/contracts/milestones";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  NUKO_WAKE_MILESTONES,
  nukoBackfillApprovalLapses,
  nukoWakesOnAnswer,
} from "./approvalWake.ts";
import { nukoClientAuthorityEditor } from "./actsForMe.ts";
import { nukoBotApprovalCommandId } from "./botChain.ts";
import { swapNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";

// These cases pin Alex's wording; the refusals name whoever owns the install.
beforeEach(() => swapNukoOwner(TEST_OWNER));

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for these checks"),
} as ProviderAdapter.ProviderAdapter["Service"];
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
  "4. once a Bot asked Alex, the server refuses its accept and lets a decline through",
  () =>
    Effect.gen(function* () {
      const { group, ask, answer } = yield* setUp;
      yield* group(ada);
      yield* ask(requestA);
      assert.include(yield* answer(ada, requestA, "accept"), "only he can accept it");
      swapNukoOwner({ name: "Sam", pronouns: "they" });
      assert.include(
        yield* answer(ada, requestA, "accept"),
        "The Bot asked Sam about this approval, so only they can accept it.",
      );
      assert.include(yield* answer(ada, requestA, "decline"), "was not found");
      // A question about request A says nothing about request B on the same worker.
      assert.include(yield* answer(ada, requestB, "accept"), "was not found");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("5. closes the question of the request that resolved, and only that one", () =>
  Effect.gen(function* () {
    assert.include([...NUKO_WAKE_MILESTONES], "thread.input_resolved");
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
    assert.deepEqual(yield* nukoWakesOnAnswer(resolved(requestB), projections, orchestrator), []);
    assert.lengthOf(yield* questions(), 1);
    assert.deepEqual(yield* nukoWakesOnAnswer(resolved(requestA), projections, orchestrator), [
      ada,
    ]);
    assert.deepEqual(yield* questions(), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("8. a Bot's accept is refused once Alex changed his rules after it was decided", () =>
  Effect.gen(function* () {
    const { orchestrator, group } = yield* setUp;
    yield* group(ada);
    const rule = {
      id: "tests",
      kind: "allow" as const,
      text: "Running the test suite",
      createdAt: "2026-12-01T10:00:00.000Z",
    };
    const askRule = {
      id: "push",
      kind: "ask" as const,
      text: "Anything that pushes",
      createdAt: "2026-12-01T10:00:00.000Z",
    };
    const chain = (nukoBotChain: Record<string, unknown>, tag: string) =>
      orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`rules:${tag}`),
          threadId: ada,
          nukoBotChain,
        })
        .pipe(nukoClientAuthorityEditor(["settings:write"]));
    yield* chain({ addApprovalRule: rule }, "add");
    const answerUnder = (
      unique: string,
      decidedUnder: ReadonlyArray<{ id: string; kind: "allow" | "ask"; text: string }> | undefined,
    ) =>
      Effect.exit(
        orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: nukoBotApprovalCommandId(ada, unique, false, decidedUnder, "tests"),
          threadId: worker,
          requestId: requestA,
          decision: "accept",
        }),
      ).pipe(Effect.map((exit) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "ok")));
    // Past Nuko's check, the orchestrator finds no such request: the rule set still held.
    assert.include(yield* answerUnder("1", [rule]), "was not found");
    // An Ask-first rule added while the check ran stops the Allow it decided.
    yield* chain({ addApprovalRule: askRule }, "add-ask");
    assert.include(yield* answerUnder("2", [rule]), "changed his approval rules");
    assert.include(yield* answerUnder("3", [rule, askRule]), "was not found");
    yield* chain({ changeApprovalRule: { id: "tests", text: "Running one test file" } }, "edit");
    assert.include(yield* answerUnder("4", [rule, askRule]), "changed his approval rules");
    // An accept decided with no rule set at all is refused while rules exist.
    assert.include(yield* answerUnder("5", undefined), "changed his approval rules");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("10. approvals startup recovery expired leave lapse notices once", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, group, ask } = yield* setUp;
    yield* group(ada);
    const askedSecrets = RuntimeRequestId.make("request-asked-secrets");
    yield* ask(askedSecrets);
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json)
      VALUES
        (${requestA}, ${worker}, 'node-1', 'command', 'expired', ${now}, ${now}, '{}'),
        (${requestB}, ${worker}, 'node-1', 'user_input', 'expired', ${now}, ${now}, '{}'),
        (${askedSecrets}, ${worker}, 'node-1', 'user_input', 'expired', ${now}, ${now}, '{}'),
        ('request-mcp-form', ${worker}, 'node-1', 'mcp-elicitation', 'expired', ${now}, ${now}, '{}')
    `;
    for (const writesBeforeTheStop of [1, 2]) {
      let writes = 0;
      yield* nukoBackfillApprovalLapses(sql, projections, {
        dispatch: (command) =>
          (writes += 1) > writesBeforeTheStop
            ? Effect.die("the server stopped")
            : orchestrator.dispatch(command),
      });
    }
    yield* nukoBackfillApprovalLapses(sql, projections, orchestrator);
    yield* nukoBackfillApprovalLapses(sql, projections, orchestrator);
    const config = (yield* projections.getThread(ada)).botConfig;
    assert.deepEqual(
      (config?.approvalLapses ?? []).map(({ requestId }) => requestId).toSorted(),
      [requestA, askedSecrets].toSorted(),
    );
    assert.deepEqual(config?.approvalQuestions ?? [], []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("9. an approval nobody answered before it lapsed leaves a plain notice on its Bot", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, group } = yield* setUp;
    yield* group(ada);
    const expired = {
      id: MilestoneId.make("milestone:expired"),
      type: "thread.input_resolved",
      threadId: worker,
      workflowRunId: null,
      occurredAt: "2026-11-28T10:05:00Z",
      requestId: requestA,
      kind: "approval",
      resolution: "expired",
    } as unknown as MilestoneEvent;
    yield* nukoWakesOnAnswer(expired, projections, orchestrator);
    const lapses = (yield* projections.getThread(ada)).botConfig?.approvalLapses ?? [];
    assert.deepEqual(
      lapses.map(({ threadId, requestId, at }) => ({ threadId, requestId, at })),
      [{ threadId: worker, requestId: requestA, at: "2026-11-28T10:05:00Z" }],
    );
    // Only the server records one; a client may clear it.
    const fromClient = yield* Effect.exit(
      orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("lapse:client"),
          threadId: ada,
          nukoBotChain: {
            addApprovalLapse: {
              threadId: worker,
              requestId: requestB,
              title: "x",
              at: "2026-11-28T10:06:00Z",
            },
          },
        })
        .pipe(nukoClientAuthorityEditor(["settings:write"])),
    );
    assert.isTrue(Exit.isFailure(fromClient));
    yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("lapse:clear"),
        threadId: ada,
        nukoBotChain: { removeApprovalLapse: requestA },
      })
      .pipe(nukoClientAuthorityEditor([]));
    assert.isUndefined((yield* projections.getThread(ada)).botConfig?.approvalLapses);
  }).pipe(Effect.provide(layerTest)),
);
