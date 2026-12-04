import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type BotWatch,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import { nukoOwnsLinkedWorker, type NukoLinkedBotReply } from "./linkedReply.ts";
import { LINKED_REPLY_GIVE_UP_MS, makeLinkedReplyOutbox } from "./linkedReplyOutbox.ts";

const mac = EnvironmentId.make("env-mac");
const film = ThreadId.make("thread-film");
const reply: NukoLinkedBotReply = {
  botThreadId: ThreadId.make("bot-nico"),
  providerInstanceId: ProviderInstanceId.make("claude"),
  environmentId: mac,
  threadId: film,
  text: "Nico's answer to your message:\n\nYes, after 6 pm.",
  requestId: "nuko-bot-reply:run-1:env-mac/thread-film",
};
const offline = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "Linked environment did not answer.",
});
const refused = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "The link is read-only.",
});

describe("makeLinkedReplyOutbox", () => {
  it.effect("keeps an answer through a restart while its machine is offline", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      let online = false;
      const delivered: Array<string> = [];
      const deliver = (sent: NukoLinkedBotReply) =>
        online ? Effect.sync(() => void delivered.push(sent.requestId)) : Effect.fail(offline);
      const before = yield* makeLinkedReplyOutbox(dir, deliver);
      const key = yield* before.send(reply);
      yield* before.attempt(key);
      assert.strictEqual(before.pending().length, 1);
      // A restart: a fresh outbox reads the same folder.
      const after = yield* makeLinkedReplyOutbox(dir, deliver);
      online = true;
      yield* TestClock.adjust("1 minute");
      yield* after.retryDue();
      assert.deepStrictEqual(delivered, [reply.requestId]);
      assert.deepStrictEqual(after.pending(), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps every answer when saves and failed tries overlap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const outbox = yield* makeLinkedReplyOutbox(dir, () => Effect.fail(offline));
      const replies = Array.from({ length: 20 }, (_, index) => ({
        ...reply,
        requestId: `${reply.requestId}:${index}`,
      }));
      yield* Effect.forEach(replies, (owed) => Effect.flatMap(outbox.send(owed), outbox.attempt), {
        concurrency: "unbounded",
        discard: true,
      });
      const reloaded = yield* makeLinkedReplyOutbox(dir, () => Effect.fail(offline));
      assert.strictEqual(reloaded.pending().length, replies.length);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drops an answer its machine refuses, and one that waited a day", () =>
    Effect.gen(function* () {
      const refusing = yield* makeLinkedReplyOutbox(undefined, () => Effect.fail(refused));
      yield* refusing.attempt(yield* refusing.send(reply));
      assert.deepStrictEqual(refusing.pending(), []);

      const unreachable = yield* makeLinkedReplyOutbox(undefined, () => Effect.fail(offline));
      yield* unreachable.attempt(yield* unreachable.send(reply));
      assert.strictEqual(unreachable.pending()[0]?.attempts, 1);
      yield* TestClock.adjust(LINKED_REPLY_GIVE_UP_MS);
      yield* unreachable.retryDue();
      assert.deepStrictEqual(unreachable.pending(), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("nukoOwnsLinkedWorker", () => {
  const watch = (reason: "launched" | "manual"): BotWatch => ({
    threadId: film,
    environmentId: mac,
    reason,
    addedAt: "2026-12-04T20:00:00.000Z",
  });
  it("counts a thread the Bot launched there, not one it only watches", () => {
    assert.isTrue(nukoOwnsLinkedWorker([watch("launched")], mac, film));
    assert.isFalse(nukoOwnsLinkedWorker([watch("manual")], mac, film));
  });
});
