import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";

import { makeLinkedReplyOutbox } from "./linkedReplyOutbox.ts";
import { notTold, reply } from "./linkedReplyOutbox.testkit.ts";

describe("makeLinkedReplyOutbox", () => {
  it.effect("starts empty without a warning when the file is missing, and warns on a bad one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const warnings: Array<string> = [];
      const logger = Logger.make((options) => void warnings.push(String(options.message)));
      const open = makeLinkedReplyOutbox(dir, () => Effect.void, notTold).pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
      assert.deepStrictEqual((yield* open).pending(), []);
      assert.deepStrictEqual(warnings, []);
      yield* fs.writeFileString(`${dir}/linked-bot-replies.json`, "{not json");
      assert.deepStrictEqual((yield* open).pending(), []);
      assert.lengthOf(warnings, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drops a whole closing text an earlier version saved, and still sends the rest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const delivered: Array<string> = [];
      const open = makeLinkedReplyOutbox(
        dir,
        ({ requestId }) => Effect.sync(() => void delivered.push(requestId)),
        notTold,
      );
      const saved = { ...reply, firstAt: 0, attempts: 0, nextAt: 0 };
      const entries = {
        whole: { ...saved, requestId: "whole", whole: true },
        note: { ...saved, requestId: "note", firstAt: Number.MAX_SAFE_INTEGER },
      };
      yield* fs.writeFileString(`${dir}/linked-bot-replies.json`, JSON.stringify(entries));
      yield* (yield* open).retryDue();
      assert.deepStrictEqual(delivered, ["note"]);
      assert.deepStrictEqual((yield* open).pending(), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
