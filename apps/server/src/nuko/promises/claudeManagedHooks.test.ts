import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { nukoClaudeManagedHooksIn } from "./claudeManagedHooks.ts";

it.effect("sees hooks in Claude's managed settings, and counts an unreadable file as hooks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "nuko-managed-hooks-" });
      assert.isFalse(yield* nukoClaudeManagedHooksIn(dir), "no managed settings");

      const main = path.join(dir, "managed-settings.json");
      yield* fs.writeFileString(main, JSON.stringify({ permissions: {} }));
      assert.isFalse(yield* nukoClaudeManagedHooksIn(dir), "settings without hooks");

      const dropIns = path.join(dir, "managed-settings.d");
      yield* fs.makeDirectory(dropIns);
      yield* fs.writeFileString(
        path.join(dropIns, "audit.json"),
        JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "http" }] }] } }),
      );
      assert.isTrue(yield* nukoClaudeManagedHooksIn(dir), "a drop-in with a hook");

      // A managed disableAllHooks stops every hook, managed ones included.
      yield* fs.writeFileString(main, JSON.stringify({ disableAllHooks: true }));
      assert.isFalse(yield* nukoClaudeManagedHooksIn(dir));

      yield* fs.writeFileString(main, "{ not json");
      assert.isTrue(yield* nukoClaudeManagedHooksIn(dir), "unparseable: unknown, so hooks");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
