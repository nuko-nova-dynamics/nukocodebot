import { assert } from "@effect/vitest";
import { CommandId, EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { CODEX_MODEL_SELECTION } from "../../orchestration-v2/testkit/fixtures/shared.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ensureHandBackTables, importHandBack, readHandBackHistory } from "./handBack.ts";

export const exerciseHandBackDelivery = Effect.fn("StandbyTest.exerciseHandBackDelivery")(
  function* <Turn extends { readonly text: string }>(
    adapter: (captured: Ref.Ref<readonly Turn[]>) => ProviderAdapter.ProviderAdapterV2["Service"],
  ) {
    const threadId = ThreadId.make("home-bot");
    const projectId = ProjectId.make("home-project");
    const cwd = yield* checkpointWorkspace("standby-hand-back");
    const capturedTurns = yield* Ref.make<readonly Turn[]>([]);
    const registry = ProviderAdapterRegistry.layerFromAdapters([adapter(capturedTurns)]);
    const database = SqlitePersistence.layerMemory;
    const harness = ProviderReplayHarness.layerWithRegistry(
      {
        name: "standby-hand-back",
        runtimePolicyOverride: {
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
        },
      },
      registry,
      { databaseLayer: database },
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("standby-create"),
        threadId,
        projectId,
        createdBy: "user",
        creationSource: "web",
        title: "Home",
        modelSelection: CODEX_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        botConfig: { enabled: true, muteChildren: false },
      });
      const dispatch = Effect.fn("StandbyTest.dispatch")(function* (ordinal: number, text: string) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`standby-send-${ordinal}`),
          threadId,
          messageId: MessageId.make(`home-${ordinal}`),
          createdBy: "user",
          creationSource: "web",
          text,
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.ordinal === ordinal &&
              ["completed", "failed", "interrupted"].includes(event.payload.status),
          ),
          Stream.runHead,
        );
      });
      yield* dispatch(1, "Home still works");
      assert.include((yield* Ref.get(capturedTurns))[0]!.text, "Home still works");
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => [
          run.status,
          run.nukoStandbyThrough,
        ]),
        [["completed", undefined]],
      );
      yield* ensureHandBackTables(sql);
      const record = {
        handBackId: "handover-1",
        standbyEnvironmentId: EnvironmentId.make("standby"),
        homeRevision: 3,
        summary: "The harbor meeting moved.",
        exchanges: [
          {
            messageId: MessageId.make("outage-1"),
            text: "What is the harbor meeting date?",
            receivedAt: "2026-01-01T00:00:00Z",
            reply: "Tuesday",
            status: "answered" as const,
            memoryUnavailable: false,
          },
        ],
      };
      yield* importHandBack(sql, threadId, record);
      yield* importHandBack(sql, threadId, record);
      assert.deepEqual(yield* readHandBackHistory(sql, threadId), record.exchanges);
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
      yield* dispatch(2, "/compact");
      for (const ordinal of [3, 4, 5, 6, 7]) yield* dispatch(ordinal, `Home request ${ordinal}`);
      const turns = yield* Ref.get(capturedTurns);
      assert.deepEqual(
        turns.map((turn) => turn.text.includes("What is the harbor meeting date?")),
        [false, false, true, true, true, true, false],
      );
      assert.include(turns[5]!.text, "Tuesday");
      assert.include(turns[5]!.text, "Home request 6");
      const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.deepEqual(
        runs.map((run) => run.nukoStandbyThrough !== undefined),
        [false, false, false, false, false, true, false],
      );
    }).pipe(Effect.provide(Layer.merge(database, harness)));
  },
);
