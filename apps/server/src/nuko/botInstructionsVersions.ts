import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

/**
 * Earlier texts of a Bot's preferences.md, one file each in `preferences-versions/` beside it,
 * named by the time it was replaced. Versions are never pruned: they are small and the owner's.
 */
export interface NukoInstructionsVersion {
  /** The file name without `.md`; pass it back to restore. */
  readonly version: string;
  readonly savedAt: string;
  readonly chars: number;
  readonly firstLine: string;
}

interface Files {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

/** How many versions `versions` lists; older ones stay on disk and are never opened. */
const LISTED_VERSIONS = 20;

const VERSION = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z(?:-\d{1,4})?$/u;

const isVersion = (version: string) => VERSION.test(version);

const versionsDirectory = ({ path }: Files, preferencesPath: string) =>
  path.join(path.dirname(preferencesPath), "preferences-versions");

const readOrNull = ({ fileSystem }: Files, target: string) =>
  fileSystem.readFileString(target).pipe(
    Effect.map((text): string | null => text),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
    }),
  );

// BotService and t3_bot_instructions write the same file from separate code; one lock per file
// makes each write keep exactly the text it replaces.
const locks = new Map<string, Semaphore.Semaphore>();
const lockFor = (target: string) => {
  let lock = locks.get(target);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(target, lock);
  }
  return lock;
};

const keepVersion = Effect.fn("Nuko.keepInstructionsVersion")(function* (
  files: Files,
  preferencesPath: string,
  text: string,
) {
  const directory = versionsDirectory(files, preferencesPath);
  yield* files.fileSystem.makeDirectory(directory, { recursive: true });
  const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
  for (let attempt = 0; ; attempt += 1) {
    const version = attempt === 0 ? stamp : `${stamp}-${attempt}`;
    const target = files.path.join(directory, `${version}.md`);
    if (yield* files.fileSystem.exists(target)) continue;
    yield* files.fileSystem.writeFileString(target, text);
    return;
  }
});

/**
 * Replaces preferences.md with `next`: keeps the text it replaces as a dated version, then writes
 * a temporary file and renames it over the old one, so a crash never leaves it half written.
 * Returns the text that was there before (null when there was no file).
 */
export const nukoStorePreferences = (files: Files, preferencesPath: string, next: string) =>
  lockFor(preferencesPath).withPermits(1)(
    Effect.gen(function* () {
      const before = yield* readOrNull(files, preferencesPath);
      if (before === next) return before;
      yield* replaceHoldingLock(files, preferencesPath, before, next);
      return before;
    }),
  );

const replaceHoldingLock = Effect.fn("Nuko.replacePreferences")(function* (
  files: Files,
  preferencesPath: string,
  before: string | null,
  next: string,
) {
  if (before !== null) yield* keepVersion(files, preferencesPath, before);
  const directory = files.path.dirname(preferencesPath);
  yield* files.fileSystem.makeDirectory(directory, { recursive: true });
  // One name is enough: the lock admits one writer, and a crash's leftover is overwritten.
  const temporary = files.path.join(directory, ".preferences.md.tmp");
  yield* files.fileSystem.writeFileString(temporary, next).pipe(
    Effect.andThen(files.fileSystem.rename(temporary, preferencesPath)),
    Effect.tapError(() => files.fileSystem.remove(temporary).pipe(Effect.ignore)),
  );
});

/**
 * Writes `next` only when preferences.md still holds `expected`, under the same lock, so a change
 * The owner approves cannot overwrite one made after it was proposed. False when it held other text.
 */
export const nukoStorePreferencesIf = (
  files: Files,
  preferencesPath: string,
  expected: string,
  next: string,
) =>
  lockFor(preferencesPath).withPermits(1)(
    Effect.gen(function* () {
      const before = yield* readOrNull(files, preferencesPath);
      if ((before ?? "") !== expected) return false;
      if (before !== next) yield* replaceHoldingLock(files, preferencesPath, before, next);
      return true;
    }),
  );

const savedAtOf = (version: string) =>
  version.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2}\.\d{3}Z).*$/u, "$1:$2:$3");

// Same-millisecond saves get `-1`, `-2`: compare the stamp first, then that counter.
const newestFirst = (left: string, right: string) => {
  const [leftStamp = "", leftCount = "0"] = left.split(/(?<=Z)-/u);
  const [rightStamp = "", rightCount = "0"] = right.split(/(?<=Z)-/u);
  return rightStamp.localeCompare(leftStamp) || Number(rightCount) - Number(leftCount);
};

/** The newest saved versions, newest first. */
export const nukoListInstructionsVersions = Effect.fn("Nuko.listInstructionsVersions")(function* (
  files: Files,
  preferencesPath: string,
) {
  const directory = versionsDirectory(files, preferencesPath);
  const names = yield* files.fileSystem.readDirectory(directory).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed([] as Array<string>) : Effect.fail(error),
    }),
  );
  const versions = names
    .filter((name) => name.endsWith(".md"))
    .map((name) => name.slice(0, -3))
    .filter(isVersion)
    .sort(newestFirst)
    .slice(0, LISTED_VERSIONS);
  return yield* Effect.forEach(
    versions,
    (version) =>
      files.fileSystem.readFileString(files.path.join(directory, `${version}.md`)).pipe(
        Effect.map((text): NukoInstructionsVersion => ({
          version,
          savedAt: savedAtOf(version),
          chars: text.length,
          firstLine: (text.split("\n").find((line) => line.trim() !== "") ?? "").slice(0, 200),
        })),
      ),
    { concurrency: 8 },
  );
});

/** One saved version's text, or null when there is no such version. */
export const nukoReadInstructionsVersion = (
  files: Files,
  preferencesPath: string,
  version: string,
) =>
  isVersion(version)
    ? readOrNull(files, files.path.join(versionsDirectory(files, preferencesPath), `${version}.md`))
    : Effect.succeed(null);
