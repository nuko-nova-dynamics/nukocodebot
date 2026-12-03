import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";

/**
 * How Julio writes, for anything a Bot drafts that he sends as his own. One file every Bot on this
 * server reads, beside the Bots' own folders. It holds style and short examples he approved,
 * never mail contents.
 */
export const NUKO_DEFAULT_VOICE = `# Julio's voice

## English
- Short and plain: a few lines. No filler, no recap, no padding. A five-paragraph reply is too wordy.

## Spanish
- Corto y directo: pocas líneas, sin relleno ni resúmenes.
`;

export const nukoVoicePath = (path: Path.Path, baseDir: string) =>
  path.join(path.resolve(baseDir, "bots"), "_shared", "voice.md");

/** The profile as saved, or the starting one before anything is saved. */
export const nukoReadVoice = Effect.fn("Nuko.readVoice")(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(config) || Option.isNone(fileSystem) || Option.isNone(path)) {
    return NUKO_DEFAULT_VOICE;
  }
  return yield* fileSystem.value
    .readFileString(nukoVoicePath(path.value, config.value.baseDir))
    .pipe(Effect.orElseSucceed(() => NUKO_DEFAULT_VOICE));
});
