import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { swapNukoOwner } from "../owner.ts";
import {
  NUKO_DEFAULT_VOICE,
  NUKO_LEGACY_VOICE,
  nukoLegacyVoice,
  nukoReadVoice,
  nukoVoicePath,
} from "./store.ts";

// A temp base dir and an in-memory database per test; never a live install's userdata.
const freshInstall = () =>
  Layer.mergeAll(
    Layer.fresh(SqlitePersistence.layerMemory),
    Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "nuko-voice-store-test-" })),
  );

const insertThread = (createdAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: "bot-1",
      project_id: "project-1",
      title: "bot-1",
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: createdAt,
      updated_at: createdAt,
      payload_json: JSON.stringify({ botConfig: { enabled: true } }),
    })}`;
  });

const savedVoice = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return yield* FileSystem.FileSystem.use((fs) =>
    fs.readFileString(nukoVoicePath(path, baseDir)).pipe(Effect.option),
  );
});

it.layer(NodeServices.layer)("Nuko voice profile", (it) => {
  it.effect("starts a new install with no style notes and saves nothing", () =>
    Effect.gen(function* () {
      yield* insertThread("2026-12-11T00:00:00.000Z");
      assert.strictEqual(yield* nukoReadVoice(), NUKO_DEFAULT_VOICE);
      assert.notInclude(NUKO_DEFAULT_VOICE, "Julio");
      assert.isTrue((yield* savedVoice)._tag === "None");
    }).pipe(Effect.provide(freshInstall())),
  );

  it.effect("keeps the old profile for an install from before the owner setting", () =>
    Effect.gen(function* () {
      const restore = swapNukoOwner({
        name: "Julio",
        pronouns: "he",
        timeZone: "America/New_York",
      });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* insertThread("2026-11-20T00:00:00.000Z");
          assert.strictEqual(yield* nukoReadVoice(), NUKO_LEGACY_VOICE);
          const saved = yield* savedVoice;
          assert.isTrue(saved._tag === "Some" && saved.value === NUKO_LEGACY_VOICE);
        }),
        Effect.sync(() => restore()),
      );
    }).pipe(Effect.provide(freshInstall())),
  );

  it.effect(
    "titles the starting profile for the configured owner, and loads a saved file as-is",
    () =>
      Effect.gen(function* () {
        const restore = swapNukoOwner({ name: "Alex", pronouns: "they" });
        yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* insertThread("2026-11-20T00:00:00.000Z");
            const titled = nukoLegacyVoice();
            assert.include(titled, "# Alex's voice");
            assert.notInclude(titled, "Julio");
            assert.strictEqual(yield* nukoReadVoice(), titled);
            // A file saved under the old title still loads exactly as stored.
            const { baseDir } = yield* ServerConfig.ServerConfig;
            const path = yield* Path.Path;
            const target = nukoVoicePath(path, baseDir);
            const fs = yield* FileSystem.FileSystem;
            yield* fs.writeFileString(target, NUKO_LEGACY_VOICE);
            assert.strictEqual(yield* nukoReadVoice(), NUKO_LEGACY_VOICE);
          }),
          Effect.sync(() => restore()),
        );
      }).pipe(Effect.provide(freshInstall())),
  );

  it.effect("publishes the old profile whole, owner-only, with no temp file left", () =>
    Effect.gen(function* () {
      const restore = swapNukoOwner({
        name: "Julio",
        pronouns: "he",
        timeZone: "America/New_York",
      });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* insertThread("2026-11-20T00:00:00.000Z");
          // Readers at the same moment each see the whole profile, never an empty file.
          const reads = yield* Effect.all(
            Array.from({ length: 20 }, () => nukoReadVoice()),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(new Set(reads), new Set([NUKO_LEGACY_VOICE]));
          const { baseDir } = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          const target = nukoVoicePath(path, baseDir);
          const fs = yield* FileSystem.FileSystem;
          assert.strictEqual(Number((yield* fs.stat(target)).mode) & 0o777, 0o600);
          assert.deepStrictEqual(yield* fs.readDirectory(path.dirname(target)), ["voice.md"]);
        }),
        Effect.sync(() => restore()),
      );
    }).pipe(Effect.provide(freshInstall())),
  );

  it.effect("never shows a reader an empty profile while it writes the old one", () =>
    Effect.gen(function* () {
      const restore = swapNukoOwner({
        name: "Julio",
        pronouns: "he",
        timeZone: "America/New_York",
      });
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* insertThread("2026-11-20T00:00:00.000Z");
          const { baseDir } = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          const target = nukoVoicePath(path, baseDir);
          const fs = yield* FileSystem.FileSystem;
          // Each write creates its file empty first, and another reader looks at the profile then.
          const seen: Array<string | null> = [];
          const slowWrites: FileSystem.FileSystem = {
            ...fs,
            writeFileString: (file, data, options) =>
              fs.writeFileString(file, "", options).pipe(
                Effect.andThen(fs.readFileString(target).pipe(Effect.option)),
                Effect.tap((read) => Effect.sync(() => seen.push(Option.getOrNull(read)))),
                Effect.andThen(fs.writeFileString(file, data)),
              ),
          };
          const read = yield* nukoReadVoice().pipe(
            Effect.provideService(FileSystem.FileSystem, slowWrites),
          );
          assert.strictEqual(read, NUKO_LEGACY_VOICE);
          assert.deepStrictEqual(seen, [null]);
        }),
        Effect.sync(() => restore()),
      );
    }).pipe(Effect.provide(freshInstall())),
  );

  it.effect("reads a saved profile as it is", () =>
    Effect.gen(function* () {
      yield* insertThread("2026-11-20T00:00:00.000Z");
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const target = nukoVoicePath(path, baseDir);
      yield* FileSystem.FileSystem.use((fs) =>
        fs
          .makeDirectory(path.dirname(target), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(target, "# Voice\n\n- Mine.\n"))),
      );
      assert.strictEqual(yield* nukoReadVoice(), "# Voice\n\n- Mine.\n");
    }).pipe(Effect.provide(freshInstall())),
  );
});
