import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { ownerWords } from "../owner.ts";
import { nukoInstalledBeforeOwner, nukoWriteNewFile } from "../ownerMigration.ts";

/**
 * How the owner writes, for anything a Bot drafts that they send as their own. One file every Bot
 * on this server reads, beside the Bots' own folders. It holds style and short examples the owner
 * approved, never mail contents. A new install starts with no style notes.
 */
export const NUKO_DEFAULT_VOICE = `# Voice

No style notes yet.
`;

/**
 * The profile Nuko started every install with before the owner setting, titled for the configured
 * owner ("the user" while unset). An install from then that never saved one keeps its body: the
 * first read writes it to the file, so every reader sees it. A file already saved loads as it is.
 */
export const nukoLegacyVoice = (): string =>
  `# ${ownerWords().possessive} voice

## English
- Short and plain: a few lines. No filler, no recap, no padding. A five-paragraph reply is too wordy.

## Spanish
- Corto y directo: pocas líneas, sin relleno ni resúmenes.
`;

/** The legacy profile as written before the owner setting, for a legacy install's check. */
export const NUKO_LEGACY_VOICE = `# Julio's voice

## English
- Short and plain: a few lines. No filler, no recap, no padding. A five-paragraph reply is too wordy.

## Spanish
- Corto y directo: pocas líneas, sin relleno ni resúmenes.
`;

export const nukoVoicePath = (path: Path.Path, baseDir: string) =>
  path.join(path.resolve(baseDir, "bots"), "_shared", "voice.md");

/**
 * The profile this install starts with before one is saved: the legacy one for an install from
 * before the owner setting, the neutral one otherwise. Every reader of an unsaved profile uses it.
 */
export const nukoStartingVoice = Effect.fn("Nuko.startingVoice")(function* (
  sql: SqlClient.SqlClient | undefined,
) {
  return sql !== undefined && (yield* nukoInstalledBeforeOwner(sql)) === true
    ? nukoLegacyVoice()
    : NUKO_DEFAULT_VOICE;
});

/** The profile as saved, or the starting one before anything is saved. */
export const nukoReadVoice = Effect.fn("Nuko.readVoice")(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(config) || Option.isNone(fileSystem) || Option.isNone(path)) {
    return NUKO_DEFAULT_VOICE;
  }
  const target = nukoVoicePath(path.value, config.value.baseDir);
  const saved = yield* fileSystem.value.readFileString(target).pipe(Effect.option);
  if (Option.isSome(saved)) return saved.value;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const starting = yield* nukoStartingVoice(Option.getOrUndefined(sql));
  if (starting === NUKO_DEFAULT_VOICE) return starting;
  // Published whole, so a reader at the same moment never sees an empty or partial profile.
  yield* nukoWriteNewFile(target, starting, ".voice-").pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem.value),
    Effect.provideService(Path.Path, path.value),
    Effect.ignore,
  );
  return yield* fileSystem.value.readFileString(target).pipe(Effect.orElseSucceed(() => starting));
});
