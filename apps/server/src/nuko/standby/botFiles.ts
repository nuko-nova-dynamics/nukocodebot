import {
  BOT_FILE_MAX_CHARS,
  BOT_NOTE_MAX_COUNT,
  BotError,
  BotNoteSlug,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect open flags cannot refuse symlinks or open a FIFO without blocking.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - fstat verifies the opened descriptor before its contents leave this machine.
import * as NodeFSP from "node:fs/promises";

import { memoryFolderName } from "../../bots/BotService.ts";
import { isNoteExpired, parseNote } from "../../bots/botNotes.ts";

const isSlug = Schema.is(BotNoteSlug);
const missing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";
const maxFileBytes = 4 * BOT_FILE_MAX_CHARS + 2048;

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
      const read = async (target: string) => {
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
      const preferences = (await read(path.join(directory, "preferences.md")))?.text ?? "";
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
        const file = await read(path.join(notesDirectory, slug + ".md"));
        if (!file) continue;
        const parsed = parseNote(slug, file.text);
        if (isNoteExpired(parsed, nowMs)) continue;
        notes.push({ slug, ...parsed, updatedAt: file.updatedAt });
        if (notes.length > BOT_NOTE_MAX_COUNT) throw new Error("Too many notes");
      }
      const legacy = await read(path.join(directory, "notes.md"));
      if (legacy && legacy.text.trim() && !slugs.includes("notes")) {
        notes.push({
          slug: "notes",
          title: "Notes",
          summary: "Notes from before notes were split up.",
          body: legacy.text,
          updatedAt: legacy.updatedAt,
        });
      }
      return { preferences, notes };
    },
    catch: (cause) => new BotError({ threadId, reason: "io", cause }),
  });
});
