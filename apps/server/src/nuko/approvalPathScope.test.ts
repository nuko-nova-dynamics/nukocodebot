import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { approvalPathIsUnaliased } from "./approvalPathScope.ts";

it.effect(
  "accepts a new file in a real folder and refuses symlink aliases beneath that folder",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const root = yield* fs.realPath(directory);
      const assigned = root + "/assigned";
      const outside = root + "/outside";
      yield* fs.makeDirectory(assigned);
      yield* fs.makeDirectory(outside);
      yield* fs.symlink(outside, assigned + "/alias");
      expect(yield* approvalPathIsUnaliased(fs, assigned + "/new")).toBe(true);
      expect(yield* approvalPathIsUnaliased(fs, assigned + "/alias")).toBe(false);
      expect(yield* approvalPathIsUnaliased(fs, assigned + "/alias/new")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
