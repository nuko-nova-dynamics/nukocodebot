/** Shared fixtures for maintenanceStatus.test.ts and its moved regression tests. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const chief = { id: ThreadId.make("chief"), projectId: ProjectId.make("project") };

export const night = "2026-11-28";

export const localTime = (hour: number) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day: 2, hour },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );

export const writeFailure = Effect.fn("test.writeMaintenanceFailure")(function* (
  queue: string,
  index: number,
  overrides: {
    readonly night?: string;
    readonly cycle?: string;
    readonly kind?: "update" | "catch-up" | "github-checks";
    readonly commit?: string;
    readonly status?: "ok";
    readonly reason?: string;
    readonly gaveUp?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = `67c019ba-59cb-4d62-9f61-d077cabcbac${index}`;
  const file = `${id}.json`;
  yield* fs.writeFileString(
    path.join(queue, file),
    encodeJson({
      id,
      night,
      at: `${overrides.night ?? night}T0${index}:00:00.000Z`,
      kind: "catch-up",
      status: "failed",
      step: "Run changed-file checks",
      reason: null,
      logPath: path.join(queue, "nightly.log"),
      commit: null,
      upstream: { main: "c".repeat(40) },
      ...overrides,
    }),
  );
  return file;
});

export const emptyProjection = ProjectionStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
);

export const instanceId = ProviderInstanceId.make("codex");

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Maintenance tests do not open a provider session."),
} satisfies ProviderAdapter.ProviderAdapter["Service"];

const database = SqlitePersistence.layerMemory;

const replay = ProviderReplayHarness.layerWithRegistry(
  { name: "nuko-maintenance-replay" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: database, runEffectWorker: false },
);

export const layerReplay = Layer.mergeAll(
  ThreadManagementService.layer.pipe(
    Layer.provide(replay),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provide(ServerSettings.layerTest()),
  ),
  replay,
  ProjectionStore.layer.pipe(Layer.provide(database), Layer.provide(NodeCrypto.layerDigest)),
  NodeServices.layer,
);
