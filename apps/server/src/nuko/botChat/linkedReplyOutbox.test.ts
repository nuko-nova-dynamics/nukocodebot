import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import type { NukoLinkedBotReply } from "./linkedReply.ts";
import { LINKED_REPLY_GIVE_UP_MS, makeLinkedReplyOutbox } from "./linkedReplyOutbox.ts";
import * as Logger from "effect/Logger";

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
