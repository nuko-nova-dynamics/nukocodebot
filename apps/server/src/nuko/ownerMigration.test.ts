import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { nukoInstalledBeforeOwner } from "./ownerMigration.ts";

const settingsOnly = ServerSettingsModule.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
);

// A temp base dir and an in-memory database per test; never a live install's userdata.
const layerServerSettings = () =>
  settingsOnly.pipe(
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-owner-migration-test-" })),
    ),
  );

const insertThread = (threadId: string, timestamp: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "project-1",
      title: threadId,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
      payload_json: JSON.stringify({ botConfig: { enabled: true } }),
    })}`;
  });

// A V1 thread the legacy shell import has not copied into orchestration_v2 yet.
const insertLegacyThread = (threadId: string, timestamp: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "project-1",
      title: threadId,
      model_selection_json: JSON.stringify({ instanceId: "codex", model: "gpt-5.4" }),
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
    })}`;
  });

/** Settings as the next server start loads them from the same file and database. */
const restartAndLoad = ServerSettingsModule.ServerSettingsService.pipe(
  Effect.flatMap((settings) => settings.getSettings),
  Effect.provide(Layer.fresh(settingsOnly)),
);

const readSettingsFile = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  return JSON.parse(yield* FileSystem.FileSystem.use((fs) => fs.readFileString(settingsPath)));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Nuko owner migration", (it) => {
  it.effect("gives an install from before the setting Julio once, and keeps a later reset", () =>
    Effect.gen(function* () {
      yield* insertThread("bot-1", "2026-11-20T00:00:00.000Z");
      const settings = yield* ServerSettingsModule.ServerSettingsService;

      const loaded = yield* settings.getSettings;
      assert.deepEqual(loaded.nukoOwner, { name: "Julio", pronouns: "he" });
      const file = yield* readSettingsFile;
      assert.deepEqual(file.nukoOwner, { name: "Julio", pronouns: "he" });
      assert.isTrue(file.nukoOwnerMigrated);

      // Clearing the name drops the key from the sparse file; the flag keeps Julio from returning.
      yield* settings.updateSettings({ nukoOwner: { name: "", pronouns: "they" } });
      assert.deepEqual((yield* restartAndLoad).nukoOwner, { name: "", pronouns: "they" });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("leaves a fresh install unset without a settings write, even after its first Bot", () =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const settings = yield* ServerSettingsModule.ServerSettingsService;

      assert.deepEqual((yield* settings.getSettings).nukoOwner, { name: "", pronouns: "they" });
      assert.isFalse(yield* FileSystem.FileSystem.use((fs) => fs.exists(settingsPath)));

      yield* insertThread("bot-1", "2026-12-11T00:00:00.000Z");
      assert.deepEqual((yield* restartAndLoad).nukoOwner, { name: "", pronouns: "they" });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("gives Julio to a V1 install whose threads are not imported yet", () =>
    Effect.gen(function* () {
      yield* insertLegacyThread("v1-thread", "2026-06-01T00:00:00.000Z");
      assert.deepEqual((yield* restartAndLoad).nukoOwner, { name: "Julio", pronouns: "he" });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads no threads, not an unknown answer, when the V1 table is gone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE projection_threads`;
      assert.isFalse(yield* nukoInstalledBeforeOwner(sql));
    }).pipe(Effect.provide(layerServerSettings())),
  );
});
