import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";

import { nukoRefusedAnswerNotice } from "./autoReplyGuard.ts";
import { makeLinkedReplyOutbox } from "./linkedReplyOutbox.ts";
import { mac, reply } from "./linkedReplyOutbox.testkit.ts";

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

  const refusal = "Skipped automatic Bot reply: thread thread-film is settled.";
  const refuses = () =>
    Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_sendable", message: refusal }));

  it.effect("tells the Bot once when a linked thread it did not close refused a whole answer", () =>
    Effect.gen(function* () {
      const told: Array<string> = [];
      const outbox = yield* makeLinkedReplyOutbox(undefined, refuses, ({ requestId }, why) =>
        Effect.sync(() => told.push(`${requestId} ${why}`) > 0),
      );
      for (const fields of [{ whole: true }, {}, { whole: true, closedByBot: true }]) {
        const requestId = `request-${JSON.stringify(fields)}`;
        yield* outbox.send({ ...reply, ...fields, requestId });
        yield* outbox.attempt(requestId);
        yield* outbox.attempt(requestId);
      }
      assert.deepStrictEqual(told, [`request-{"whole":true} ${refusal}`]);
      assert.deepStrictEqual(outbox.pending(), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps a note that could not be written, also over a restart, and asks nobody again",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        let asked = 0;
        const deliver = () =>
          Effect.andThen(
            Effect.sync(() => void (asked += 1)),
            refuses(),
          );
        const before = yield* makeLinkedReplyOutbox(dir, deliver, () => Effect.succeed(false));
        yield* before.send({ ...reply, whole: true });
        yield* before.attempt(reply.requestId);
        const local = { ...reply, requestId: "local", text: "", refusal };
        yield* before.send(local);
        yield* before.attempt(local.requestId);
        assert.lengthOf(before.pending(), 2);

        const told: Array<string> = [];
        const after = yield* makeLinkedReplyOutbox(dir, deliver, ({ requestId }) =>
          Effect.sync(() => told.push(requestId) > 0),
        );
        for (const { requestId } of after.pending()) yield* after.attempt(requestId);
        assert.deepStrictEqual(told, [reply.requestId, local.requestId]);
        assert.deepStrictEqual(after.pending(), []);
        assert.strictEqual(asked, 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets no second attempt in until the refusal is saved and its note sent", () =>
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      let asked = 0;
      let told = 0;
      const outbox = yield* makeLinkedReplyOutbox(
        undefined,
        () =>
          Effect.suspend(() => {
            asked += 1;
            return refuses();
          }),
        () =>
          Effect.gen(function* () {
            told += 1;
            yield* Deferred.succeed(writing, undefined);
            yield* Deferred.await(written);
            return true;
          }),
      );
      yield* outbox.send({ ...reply, whole: true });
      const first = yield* Effect.forkChild(outbox.attempt(reply.requestId));
      yield* Deferred.await(writing);
      const second = yield* Effect.forkChild(outbox.attempt(reply.requestId));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(written, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual([asked, told], [1, 1]);
      assert.deepStrictEqual(outbox.pending(), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("names the thread, the reason and how to send the answer anyway", () => {
    const notice = (here: typeof mac | undefined, why: string) =>
      nukoRefusedAnswerNotice({ ...reply, here, refusal: why }).text;
    const linked = notice(undefined, refusal);
    assert.include(linked, "Your answer was not delivered: the thread is settled.");
    assert.include(linked, "(threadId thread-film, environmentId env-mac)");
    assert.notInclude(linked, "after 6 pm");
    assert.include(notice(mac, refusal), "(threadId thread-film)");
    assert.include(notice(mac, "thread thread-film is archived."), "after you unarchive it");
  });
});
