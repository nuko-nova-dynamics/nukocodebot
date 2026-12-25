import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotToolsNeedYou } from "@t3tools/contracts/nuko/botTools";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { nukoFollowBotToolsNeedYou } from "./needYouFollower.ts";

const slow = ThreadId.make("bot:slow");
const quick = ThreadId.make("bot:quick");

it.effect("writes each Bot apart, once more after a change mid-write, and retries a failure", () =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<ThreadId>();
    const release = yield* Deferred.make<void>();
    const failed = yield* Deferred.make<void>();
    const written = yield* Queue.unbounded<ThreadId>();
    const calls = new Map<ThreadId, number>();
    let failNext = true;
    yield* nukoFollowBotToolsNeedYou({
      service: {
        toolsNeedYouChanges: Stream.fromQueue(changes),
        toolsNeedYouUpdate: (threadId) =>
          Effect.gen(function* () {
            calls.set(threadId, (calls.get(threadId) ?? 0) + 1);
            if (threadId === slow) yield* Deferred.await(release);
            if (threadId === quick && failNext) {
              failNext = false;
              yield* Deferred.succeed(failed, undefined);
              return yield* Effect.die("vault lookup failed");
            }
            return Option.some<NukoBotToolsNeedYou | null>(null);
          }),
      },
      events: Stream.never,
      bots: Effect.succeed([]),
      dispatch: (command) => Queue.offer(written, command.threadId),
    }).pipe(Effect.forkScoped);

    yield* Queue.offerAll(changes, [slow, slow, slow, quick]);
    // The quick Bot's lookup fails and is read again after a pause, while the slow one waits.
    yield* Deferred.await(failed);
    yield* SlowClock.adjust("2 seconds");
    assert.strictEqual(yield* Queue.take(written), quick);
    assert.strictEqual(calls.get(quick), 2);
    yield* Deferred.succeed(release, undefined);
    assert.deepEqual([yield* Queue.take(written), yield* Queue.take(written)], [slow, slow]);
    assert.strictEqual(calls.get(slow), 2);
  }).pipe(Effect.scoped),
);
