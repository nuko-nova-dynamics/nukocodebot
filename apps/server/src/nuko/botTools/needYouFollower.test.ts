import { assert, it } from "@effect/vitest";
import {
  type NukoBotToolsNeedYou,
  type OrchestrationV2DomainEvent,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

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
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(yield* Queue.take(written), quick);
    assert.strictEqual(calls.get(quick), 2);
    yield* Deferred.succeed(release, undefined);
    assert.deepEqual([yield* Queue.take(written), yield* Queue.take(written)], [slow, slow]);
    assert.strictEqual(calls.get(slow), 2);
  }).pipe(Effect.scoped),
);

it.effect("recounts every Bot when it starts following, then only on new saved inputs", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent | "dropped">();
    const written = yield* Queue.unbounded<ThreadId>();
    const saved = (threadId: ThreadId, tools: unknown, toolsNeedYou?: unknown) =>
      ({
        type: "thread.metadata-updated",
        threadId,
        payload: {
          lineage: { parentThreadId: null },
          modelSelection: { instanceId: "claude" },
          botConfig: { tools, ...(toolsNeedYou === undefined ? {} : { toolsNeedYou }) },
        },
      }) as never as OrchestrationV2DomainEvent;
    yield* nukoFollowBotToolsNeedYou({
      service: {
        toolsNeedYouChanges: Stream.never,
        toolsNeedYouUpdate: () => Effect.succeedSome<NukoBotToolsNeedYou | null>(null),
      },
      events: Stream.fromQueue(events).pipe(
        Stream.mapEffect((event) =>
          event === "dropped" ? Effect.fail(event) : Effect.succeed(event),
        ),
      ),
      bots: Effect.succeed([slow, quick]),
      dispatch: (command) => Queue.offer(written, command.threadId),
    }).pipe(Effect.forkScoped);

    // Starting to follow counts every Bot, since the stream begins after the latest event.
    assert.sameMembers([yield* Queue.take(written), yield* Queue.take(written)], [slow, quick]);
    // A Bot created later counts at once, before any turn or edit.
    const fresh = ThreadId.make("bot:fresh");
    yield* Queue.offer(events, {
      ...(saved(fresh, { secrets: ["C"] }) as object),
      type: "thread.created",
    } as never as OrchestrationV2DomainEvent);
    assert.strictEqual(yield* Queue.take(written), fresh);
    yield* Queue.offer(events, saved(slow, { secrets: ["A"] }));
    assert.strictEqual(yield* Queue.take(written), slow);
    // Its own count write and a progress line change no input; the other Bot's save does.
    yield* Queue.offerAll(events, [
      saved(slow, { secrets: ["A"] }, { count: 1 }),
      saved(quick, { secrets: ["B"] }),
    ]);
    assert.strictEqual(yield* Queue.take(written), quick);
    yield* Queue.offer(events, "dropped");
    yield* TestClock.adjust("1 second");
    const reconciled = [yield* Queue.take(written), yield* Queue.take(written)];
    assert.sameMembers(reconciled, [slow, quick]);
  }).pipe(Effect.scoped),
);
