import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { parseNote } from "../bots/botNotes.ts";
import { knownMachineNames, setSettingsMachineNames } from "./machineNames.ts";
import { withSettingsMachineNames } from "./machineNamesLayer.ts";
import { evaluateMemoryScope } from "./memory/scope.ts";
import {
  NUKO_LEGACY_KNOWN_MACHINES,
  NUKO_LEGACY_SERVICE_ACCOUNTS_BODY,
  nukoInstalledBeforeOwner,
  nukoWriteLegacyServiceAccountsNote,
} from "./ownerMigration.ts";
import {
  nukoReadServiceAccountsNote,
  nukoServiceAccountsPath,
  parseServiceAccountMappings,
  resetServiceAccountMappingsCacheForTest,
  SERVICE_ACCOUNTS_NOTE_SLUG,
} from "./serviceAccounts.ts";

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
      assert.deepEqual(loaded.nukoOwner, {
        name: "Julio",
        pronouns: "he",
        timeZone: "America/New_York",
      });
      const file = yield* readSettingsFile;
      assert.deepEqual(file.nukoOwner, {
        name: "Julio",
        pronouns: "he",
        timeZone: "America/New_York",
      });
      assert.isTrue(file.nukoOwnerMigrated);

      // Clearing the name drops the key from the sparse file; the flag keeps Julio from returning.
      yield* settings.updateSettings({ nukoOwner: { name: "", pronouns: "they", timeZone: "" } });
      assert.deepEqual((yield* restartAndLoad).nukoOwner, {
        name: "",
        pronouns: "they",
        timeZone: "",
      });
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
      assert.deepEqual((yield* restartAndLoad).nukoOwner, {
        name: "Julio",
        pronouns: "he",
        timeZone: "America/New_York",
      });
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

const serviceAccountsNotePath = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  return nukoServiceAccountsPath(yield* Path.Path, baseDir);
});

const readNoteFile = Effect.gen(function* () {
  const target = yield* serviceAccountsNotePath;
  return yield* FileSystem.FileSystem.use((fs) => fs.readFileString(target));
});

const writeNoteFile = (text: string) =>
  Effect.gen(function* () {
    const target = yield* serviceAccountsNotePath;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory((yield* Path.Path).dirname(target), { recursive: true });
    yield* fs.writeFileString(target, text);
  });

const writeSettingsFile = (settings: object) =>
  Effect.gen(function* () {
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    yield* FileSystem.FileSystem.use((fs) =>
      fs.writeFileString(settingsPath, JSON.stringify(settings)),
    );
  });

// The settings layer as server.ts builds it, with machine names following the settings.
const loadWithMachineNames = ServerSettingsModule.ServerSettingsService.pipe(
  Effect.flatMap((settings) => settings.getSettings),
  Effect.provide(Layer.fresh(withSettingsMachineNames(settingsOnly))),
);

const oledOnlyRule = "[Scope: service=Clerk; machine=OLED] Use Ardia for Clerk.";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "Nuko legacy machine names and service accounts",
  (it) => {
    afterEach(() => {
      setSettingsMachineNames([]);
      resetServiceAccountMappingsCacheForTest();
    });

    it.effect("gives a fresh install an empty service-accounts table and no machine names", () =>
      Effect.gen(function* () {
        const loaded = yield* loadWithMachineNames;
        assert.deepEqual(loaded.nukoKnownMachines, []);
        assert.isFalse(loaded.nukoLegacyInfraMigrated);
        const target = yield* serviceAccountsNotePath;
        assert.isFalse(yield* FileSystem.FileSystem.use((fs) => fs.exists(target)));
        const note = yield* nukoReadServiceAccountsNote();
        assert.deepEqual(parseServiceAccountMappings(note.body), []);
        assert.notInclude(note.body, "Julio");
        for (const name of NUKO_LEGACY_KNOWN_MACHINES.filter((n) => n.includes(" ")))
          assert.isFalse(knownMachineNames().has(name));
        assert.notStrictEqual(
          evaluateMemoryScope(oledOnlyRule, "Check Clerk on the old Mac").status,
          "out_of_scope",
        );
      }).pipe(Effect.provide(layerServerSettings())),
    );

    it.effect("writes the legacy note once to an existing install that has none", () =>
      Effect.gen(function* () {
        yield* insertThread("bot-1", "2026-11-20T00:00:00.000Z");
        const loaded = yield* loadWithMachineNames;
        assert.deepEqual(loaded.nukoKnownMachines, NUKO_LEGACY_KNOWN_MACHINES);
        assert.isTrue(loaded.nukoLegacyInfraMigrated);
        const written = parseNote(SERVICE_ACCOUNTS_NOTE_SLUG, yield* readNoteFile);
        assert.strictEqual(written.body, NUKO_LEGACY_SERVICE_ACCOUNTS_BODY);
        // Memory scope tells the old Mac from the OLED, as with the built-in list.
        assert.strictEqual(
          evaluateMemoryScope(oledOnlyRule, "Check Clerk on the old Mac").status,
          "out_of_scope",
        );

        // A later start leaves the note alone, even after the owner removed it.
        const target = yield* serviceAccountsNotePath;
        yield* FileSystem.FileSystem.use((fs) => fs.remove(target));
        assert.isTrue((yield* restartAndLoad).nukoLegacyInfraMigrated);
        assert.isFalse(yield* FileSystem.FileSystem.use((fs) => fs.exists(target)));
      }).pipe(Effect.provide(layerServerSettings())),
    );

    it.effect("publishes the whole note owner-only and leaves no temp file", () =>
      Effect.gen(function* () {
        const { baseDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const target = yield* serviceAccountsNotePath;
        yield* nukoWriteLegacyServiceAccountsNote(baseDir);
        assert.strictEqual((yield* fs.stat(target)).mode & 0o777, 0o600);
        assert.deepEqual(yield* fs.readDirectory((yield* Path.Path).dirname(target)), [
          `${SERVICE_ACCOUNTS_NOTE_SLUG}.md`,
        ]);
        assert.strictEqual(
          parseNote(SERVICE_ACCOUNTS_NOTE_SLUG, yield* readNoteFile).body,
          NUKO_LEGACY_SERVICE_ACCOUNTS_BODY,
        );
      }).pipe(Effect.provide(layerServerSettings())),
    );

    it.effect("saves the machine names when the note fails, and retries the note next start", () =>
      Effect.gen(function* () {
        yield* insertThread("bot-1", "2026-11-20T00:00:00.000Z");
        const fs = yield* FileSystem.FileSystem;
        const target = yield* serviceAccountsNotePath;
        const notesDir = (yield* Path.Path).dirname(target);
        yield* fs.makeDirectory(notesDir, { recursive: true });
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const first = yield* fs
          .chmod(notesDir, 0o500)
          .pipe(
            Effect.andThen(settings.getSettings),
            Effect.ensuring(fs.chmod(notesDir, 0o700).pipe(Effect.orDie)),
          );
        assert.deepEqual(first.nukoKnownMachines, NUKO_LEGACY_KNOWN_MACHINES);
        assert.isFalse(first.nukoLegacyInfraMigrated);
        assert.isTrue((yield* readSettingsFile).nukoLegacyMachinesMigrated);

        // A settings reload while this server runs leaves the note for the next start.
        yield* settings.updateSettings({ enableProviderUpdateChecks: false });
        assert.isFalse(yield* fs.exists(target));

        assert.isTrue((yield* restartAndLoad).nukoLegacyInfraMigrated);
        assert.strictEqual(
          parseNote(SERVICE_ACCOUNTS_NOTE_SLUG, yield* readNoteFile).body,
          NUKO_LEGACY_SERVICE_ACCOUNTS_BODY,
        );
      }).pipe(Effect.provide(layerServerSettings())),
    );

    it.effect("keeps an existing install's own note, after an earlier owner migration", () =>
      Effect.gen(function* () {
        yield* insertThread("bot-1", "2026-11-20T00:00:00.000Z");
        yield* writeSettingsFile({
          nukoOwner: { name: "Julio", pronouns: "he" },
          nukoOwnerMigrated: true,
        });
        const own =
          "---\ntitle: Mine\nsummary: Mine\n---\n| Service | Account | Machine | Browser / Profile |\n";
        yield* writeNoteFile(own);
        const loaded = yield* restartAndLoad;
        assert.deepEqual(loaded.nukoKnownMachines, NUKO_LEGACY_KNOWN_MACHINES);
        assert.isTrue(loaded.nukoLegacyInfraMigrated);
        assert.strictEqual(yield* readNoteFile, own);
      }).pipe(Effect.provide(layerServerSettings())),
    );
  },
);
