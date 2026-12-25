/** Shared fixtures for dream.test.ts and its moved regression tests. */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as RoutineService from "../routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "../routines/RoutineTestkit.ts";

export const claudeModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-sonnet-4-6",
};

const makeProvidersLayer = () =>
  ProviderRegistryMock.layer([
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: "codex",
      label: "Codex",
      provider: "codex",
      status: "ready",
      installed: true,
      enabled: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-04T00:00:00.000Z",
      models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: {} }],
    } as never,
    {
      instanceId: ProviderInstanceId.make("claude"),
      driver: "claudeAgent",
      label: "Claude",
      provider: "claudeAgent",
      status: "ready",
      installed: true,
      enabled: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-12-04T00:00:00.000Z",
      models: [{ slug: "claude-sonnet-4-6", name: "Sonnet", isCustom: false, capabilities: {} }],
    } as never,
  ]);

const makeInstancesLayer = (claudeManaged: boolean) =>
  Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        getInstance: () => Effect.succeed({ nukoManaged: Effect.succeed(claudeManaged) } as never),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

const noFiles = Layer.merge(
  FileSystem.layerNoop({
    readFileString: () =>
      Effect.fail({ _tag: "PlatformError", reason: { _tag: "NotFound" } } as never),
  }),
  Path.layer,
);

export const dreamTestLayer = (
  world: ReturnType<typeof makeRoutineWorld>,
  claudeManaged = false,
  activation: Effect.Effect<void> = Effect.never,
) =>
  world.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        makeProvidersLayer(),
        makeInstancesLayer(claudeManaged),
        noFiles,
        Layer.succeed(ServerActivation, activation),
        SqlitePersistence.layerMemory,
      ),
    ),
  );

export const insertProjectionMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdAt: string;
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "server";
    readonly runId?: string | null;
    readonly notification?: unknown;
    readonly context?: { readonly guest?: unknown };
  },
) =>
  sql`
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES
      (${input.id}, ${input.threadId}, ${input.runId ?? null}, 'node:root', ${input.role},
       0, ${input.createdAt}, ${input.createdAt}, ${JSON.stringify({
         id: input.id,
         threadId: input.threadId,
         runId: input.runId ?? null,
         nodeId: "node:root",
         role: input.role,
         text: input.text,
         attachments: [],
         streaming: false,
         createdBy: input.createdBy ?? (input.role === "user" ? "user" : "agent"),
         creationSource: input.creationSource ?? (input.role === "user" ? "web" : "server"),
         createdAt: input.createdAt,
         updatedAt: input.createdAt,
         ...(input.notification === undefined ? {} : { notification: input.notification }),
         ...(input.context === undefined ? {} : { context: input.context }),
       })})
  `.pipe(Effect.asVoid);

let projectionRunOrdinal = 0;

export const insertProjectionRun = (
  sql: SqlClient.SqlClient,
  run: {
    readonly id: string;
    readonly status: string;
    readonly completedAt: string | null;
    readonly restartContinuationOfRunId?: string;
  },
) => {
  projectionRunOrdinal += 1;
  return sql`
    INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES (${run.id}, ${botId}, ${projectionRunOrdinal}, 'fixture', ${run.status},
      '2026-12-03T00:00:00.000Z', ${run.completedAt}, ${JSON.stringify(
        run.restartContinuationOfRunId === undefined
          ? {}
          : { restartContinuationOfRunId: run.restartContinuationOfRunId },
      )})
  `.pipe(Effect.asVoid);
};

let projectionTurnItemOrdinal = 0;

export const insertProjectionTurnItem = (
  sql: SqlClient.SqlClient,
  item: {
    readonly id: string;
    readonly runId: string;
    readonly at: string;
    readonly message?: { readonly id: string; readonly text: string; readonly phase?: string };
  },
) => {
  projectionTurnItemOrdinal += 1;
  const type = item.message === undefined ? "command_execution" : "assistant_message";
  return sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${item.id}, ${botId}, ${item.runId}, ${projectionTurnItemOrdinal}, ${type},
      'completed', ${item.at}, ${JSON.stringify({
        id: item.id,
        threadId: botId,
        runId: item.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: projectionTurnItemOrdinal,
        status: "completed",
        title: null,
        startedAt: item.at,
        completedAt: item.at,
        updatedAt: item.at,
        type,
        ...(item.message === undefined
          ? { input: "ls" }
          : {
              messageId: item.message.id,
              text: item.message.text,
              streaming: false,
              ...(item.message.phase === undefined ? {} : { phase: item.message.phase }),
            }),
      })})
  `.pipe(Effect.asVoid);
};

export const insertOwnerRun = Effect.fn("DreamTest.insertOwnerRun")(function* (
  sql: SqlClient.SqlClient,
  run: {
    readonly id: string;
    readonly status: string;
    readonly at: string;
    readonly completedAt: string | null;
    readonly ask: string;
    readonly reply: string;
  },
) {
  yield* insertProjectionRun(sql, run);
  yield* insertProjectionMessage(sql, {
    id: `${run.id}:ask`,
    threadId: botId,
    role: "user",
    runId: run.id,
    text: run.ask,
    createdAt: run.at,
  });
  yield* insertProjectionMessage(sql, {
    id: `${run.id}:reply`,
    threadId: botId,
    role: "assistant",
    runId: run.id,
    text: run.reply,
    createdAt: run.completedAt ?? run.at,
  });
});

export const startDreamRoutine = Effect.gen(function* () {
  const routines = yield* RoutineService.RoutineService;
  const created = yield* routines.save(
    { botThreadId: botId, kind: "dream", modelSelection: claudeModel, enabled: true },
    { kind: "user" },
  );
  return created.task.id;
});

export const dreamPrompt = (world: ReturnType<typeof makeRoutineWorld>) =>
  world.launched.at(-1)?.initialMessage?.text ?? "";
