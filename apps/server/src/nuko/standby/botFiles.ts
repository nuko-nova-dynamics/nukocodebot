import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_FILE_MAX_CHARS,
  BOT_NOTE_MAX_COUNT,
  BotError,
  BotNoteSlug,
} from "@t3tools/contracts/bots";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect open flags cannot refuse symlinks or open a FIFO without blocking.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fstat verifies the opened descriptor before its contents leave this machine.
import * as NodeFSP from "node:fs/promises";

import { memoryFolderName } from "../../bots/BotService.ts";
import { isNoteExpired, parseNote } from "../../bots/botNotes.ts";

const isSlug = Schema.is(BotNoteSlug);
const missing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";
const maxFileBytes = 4 * BOT_FILE_MAX_CHARS + 2048;

const readBotFile = async (target: string) => {
  try {
    // A hand-edited note can be a symlink, including one of its parent directories.
    if ((await NodeFSP.realpath(target)) !== target) throw new Error("Linked bot file");
    const file = await NodeFSP.open(
      target,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFileBytes)
        throw new Error("Invalid bot file");
      // Verify that the descriptor still names the allowed file before reading it.
      const confirmed = await NodeFSP.stat(target);
      if (
        (await NodeFSP.realpath(target)) !== target ||
        confirmed.dev !== stat.dev ||
        confirmed.ino !== stat.ino
      )
        throw new Error("Bot file moved");
      const buffer = Buffer.alloc(stat.size + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const { bytesRead } = await file.read(buffer, bytes, buffer.length - bytes, null);
        if (bytesRead === 0) break;
        bytes += bytesRead;
      }
      if (bytes !== stat.size) throw new Error("Bot file changed");
      return {
        text: buffer.toString("utf8", 0, bytes),
        updatedAt: stat.mtime.toISOString(),
      };
    } finally {
      await file.close();
    }
  } catch (cause) {
    if (missing(cause)) return null;
    throw cause;
  }
};

const lstatOrMissing = async (target: string) => {
  try {
    return await NodeFSP.lstat(target);
  } catch (cause) {
    if (missing(cause)) return null;
    throw cause;
  }
};

const hasCanonicalDirectory = async (target: string) => {
  const entry = await lstatOrMissing(target);
  if (entry === null) return false;
  if (!entry.isDirectory() || (await NodeFSP.realpath(target)) !== target)
    throw new Error("Invalid bot notes directory");
  return true;
};

/** Read only the named targets and return confirmed absent or expired slugs, not unreadable ones. */
export const readRetiredBotNoteSlugs = Effect.fn("Standby.readRetiredBotNoteSlugs")(function* (
  baseDir: string,
  threadId: ThreadId,
  slugs: ReadonlySet<string>,
) {
  const path = yield* Path.Path;
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* Effect.tryPromise({
    try: async () => {
      const base = await NodeFSP.realpath(baseDir);
      const root = path.join(base, "bots");
      const directory = path.join(root, memoryFolderName(threadId));
      const notesDirectory = path.join(directory, "notes");
      const hasBotDirectory =
        (await hasCanonicalDirectory(root)) && (await hasCanonicalDirectory(directory));
      const retired = new Set<string>();
      for (const slug of slugs) {
        if (!isSlug(slug)) continue;
        try {
          let target = path.join(notesDirectory, `${slug}.md`);
          let entry =
            hasBotDirectory && (await hasCanonicalDirectory(notesDirectory))
              ? await lstatOrMissing(target)
              : null;
          // Any canonical entry shadows the legacy file, including one that's expired or unreadable.
          const legacy = slug === "notes" && entry === null;
          if (legacy) {
            target = path.join(directory, "notes.md");
            entry =
              hasBotDirectory && (await hasCanonicalDirectory(directory))
                ? await lstatOrMissing(target)
                : null;
          }
          if (entry === null) {
            retired.add(slug);
            continue;
          }
          if (!entry.isFile()) continue;
          const file = await readBotFile(target);
          if (file === null) continue; // A file seen above disappeared during the read.
          if (legacy ? file.text.trim() === "" : isNoteExpired(parseNote(slug, file.text), nowMs))
            retired.add(slug);
        } catch {
          // An individual unreadable target doesn't invalidate the other checks.
        }
      }
      return retired;
    },
    catch: (cause) => new BotError({ threadId, reason: "io", cause }),
  });
});

export const readBotCopyFiles = Effect.fn("Standby.readBotFiles")(function* (
  baseDir: string,
  threadId: ThreadId,
) {
  const path = yield* Path.Path;
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* Effect.tryPromise({
    try: async () => {
      const base = await NodeFSP.realpath(baseDir);
      const directory = path.join(base, "bots", memoryFolderName(threadId));
      const notesDirectory = path.join(directory, "notes");
      const instructions = await readBotFile(path.join(directory, "preferences.md"));
      let names: string[] = [];
      try {
        if ((await NodeFSP.realpath(notesDirectory)) !== notesDirectory)
          throw new Error("Linked notes directory");
        names = await NodeFSP.readdir(notesDirectory);
      } catch (cause) {
        if (!missing(cause)) throw cause;
      }
      const slugs = names
        .filter((name) => name.endsWith(".md"))
        .map((name) => name.slice(0, -3))
        .filter(isSlug)
        .sort();
      const notes = [];
      for (const slug of slugs) {
        const file = await readBotFile(path.join(notesDirectory, slug + ".md"));
        if (!file) continue;
        const parsed = parseNote(slug, file.text);
        if (isNoteExpired(parsed, nowMs)) continue;
        notes.push({ slug, ...parsed, updatedAt: file.updatedAt });
        if (notes.length > BOT_NOTE_MAX_COUNT) throw new Error("Too many notes");
      }
      const legacy = await readBotFile(path.join(directory, "notes.md"));
      if (legacy && legacy.text.trim() && !slugs.includes("notes")) {
        notes.push({
          slug: "notes",
          title: "Notes",
          summary: "Notes from before notes were split up.",
          body: legacy.text,
          updatedAt: legacy.updatedAt,
        });
      }
      return {
        preferences: instructions?.text ?? "",
        hasPreferences: Boolean(instructions),
        notes,
      };
    },
    catch: (cause) => new BotError({ threadId, reason: "io", cause }),
  });
});
