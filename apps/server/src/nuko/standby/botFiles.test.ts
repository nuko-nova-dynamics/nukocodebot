import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { memoryFolderName } from "../../bots/BotService.ts";
import { readBotCopyFiles } from "./botFiles.ts";

it.layer(NodeServices.layer)("standby bot files", (it) => {
  it.effect(
    "copies hand edits and deletions and refuses a note linked outside the bot folder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const base = yield* fs.makeTempDirectoryScoped();
        const bot = ThreadId.make("home/bot");
        const folder = path.join(base, "bots", memoryFolderName(bot));
        const notes = path.join(folder, "notes");
        yield* fs.makeDirectory(notes, { recursive: true });
        yield* fs.writeFileString(path.join(folder, "preferences.md"), "Use short replies.");
        yield* fs.writeFileString(path.join(notes, "plans.md"), "New plan");
        yield* fs.writeFileString(path.join(notes, "unrelated.json"), "Other data");
        const exported = yield* readBotCopyFiles(base, bot);
        assert.equal(exported.preferences, "Use short replies.");
        assert.deepEqual(
          exported.notes.map((note) => [note.slug, note.body]),
          [["plans", "New plan"]],
        );
        yield* fs.remove(path.join(notes, "plans.md"));
        assert.deepEqual((yield* readBotCopyFiles(base, bot)).notes, []);
        const outside = path.join(base, "outside.txt");
        yield* fs.writeFileString(outside, "Unrelated file");
        yield* fs.symlink(outside, path.join(notes, "plans.md"));
        assert.equal((yield* Effect.flip(readBotCopyFiles(base, bot))).reason, "io");
      }),
  );
});
