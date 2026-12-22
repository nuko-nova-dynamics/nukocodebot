import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";

import { makeLinkedReplyOutbox } from "./linkedReplyOutbox.ts";
import { reply } from "./linkedReplyOutbox.testkit.ts";

describe("makeLinkedReplyOutbox", () => {
  it.effect("starts empty without a warning when the file is missing, and warns on a bad one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const warnings: Array<string> = [];
      const logger = Logger.make((options) => void warnings.push(String(options.message)));
      const open = makeLinkedReplyOutbox(dir, () => Effect.void).pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
      assert.deepStrictEqual((yield* open).pending(), []);
      assert.deepStrictEqual(warnings, []);
      yield* fs.writeFileString(`${dir}/linked-bot-replies.json`, "{not json");
      assert.deepStrictEqual((yield* open).pending(), []);
      assert.lengthOf(warnings, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tells the Bot once when a linked thread it did not close refused a whole answer", () =>
    Effect.gen(function* () {
      const refusals: Array<string> = [];
      const outbox = yield* makeLinkedReplyOutbox(
        undefined,
        () =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "thread_not_sendable",
              message: "Skipped automatic Bot reply: thread thread-film is settled.",
            }),
          ),
        ({ requestId }, refusal) =>
          Effect.sync(() => void refusals.push(`${requestId} ${refusal}`)),
      );
      for (const fields of [{ whole: true }, {}, { whole: true, closedByBot: true }]) {
        const requestId = `request-${JSON.stringify(fields)}`;
        yield* outbox.send({ ...reply, ...fields, requestId });
        yield* outbox.attempt(requestId);
        yield* outbox.attempt(requestId);
      }
      assert.deepStrictEqual(refusals, [
        'request-{"whole":true} Skipped automatic Bot reply: thread thread-film is settled.',
      ]);
      assert.deepStrictEqual(outbox.pending(), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
