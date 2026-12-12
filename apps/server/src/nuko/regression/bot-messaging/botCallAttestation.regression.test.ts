/**
 * Protected regression tests: a Bot's tool call counts for the owner's turn only when it belongs
 * to that turn, so a message it sends is attested correctly.
 */
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import {
  nukoBindProviderTurn,
  nukoCallRun,
  nukoDrainBotCalls,
  nukoProviderTurnSeen,
  nukoProviderTurnStampOf,
  nukoReleaseAfterStream,
  nukoTrackBotCall,
} from "../../botCallsInFlight.ts";
import { bot, previous, next } from "../../botCallsInFlight.testkit.ts";

// Regression for 81bfdfa439: https://github.com/nuko-nova-dynamics/nuko/commit/81bfdfa439
it.effect("81bfdfa439 a Bot's next run waits for the last run's call to finish", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const call = yield* nukoTrackBotCall(bot, previous, Deferred.await(release)).pipe(
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    const drain = yield* nukoDrainBotCalls(bot, next).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    expect(drain.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(call);
    yield* Fiber.join(drain);
  }),
);

// Regression for 81bfdfa439: https://github.com/nuko-nova-dynamics/nuko/commit/81bfdfa439
it.effect(
  "81bfdfa439 starts after the cap when a call is still in flight, leaving it unattested",
  () =>
    Effect.gen(function* () {
      const call = yield* nukoTrackBotCall(bot, previous, Effect.never).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const drain = yield* nukoDrainBotCalls(bot, next, 2_000).pipe(Effect.forkChild);
      yield* TestClock.adjust(1_999);
      expect(drain.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      yield* Fiber.join(drain);
      yield* Fiber.interrupt(call);
    }),
);

// Regression for 81bfdfa439: https://github.com/nuko-nova-dynamics/nuko/commit/81bfdfa439
it.effect("81bfdfa439 does not wait for the new run's own calls", () =>
  Effect.gen(function* () {
    const call = yield* nukoTrackBotCall(bot, next, Effect.never).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* nukoDrainBotCalls(bot, next);
    // The drain returned while the new run's own call is still in flight.
    expect(call.pollUnsafe()).toBeUndefined();
    yield* Fiber.interrupt(call);
  }),
);

// Regression for 3a7eb7faa9: https://github.com/nuko-nova-dynamics/nuko/commit/3a7eb7faa9
it.effect("3a7eb7faa9 stops the fallback timer once the answer has streamed back", () =>
  Effect.gen(function* () {
    let releases = 0;
    const release = Effect.sync(() => {
      releases += 1;
    });
    const answer = yield* nukoReleaseAfterStream(Stream.make("a", "b"), release, "2 minutes");
    yield* Stream.runDrain(answer);
    expect(releases).toBe(1);
    yield* TestClock.adjust("2 minutes");
    expect(releases).toBe(1);
  }),
);

// Regression for b1b8964629: https://github.com/nuko-nova-dynamics/nuko/commit/b1b8964629
it("b1b8964629 reads Codex's turn id from a tools/call body and from nothing else", () => {
  const body = (method: string, meta: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name: "probe", _meta: meta } });
  const stamped = { "x-codex-turn-metadata": { session_id: "s", turn_id: "turn-1" } };
  expect(nukoProviderTurnStampOf(body("tools/call", stamped))).toBe("turn-1");
  expect(nukoProviderTurnStampOf(body("tools/list", stamped))).toBeUndefined();
  const claude = body("tools/call", { "claudecode/toolUseId": "toolu_1" });
  expect(nukoProviderTurnStampOf(claude)).toBeUndefined();
  expect(nukoProviderTurnStampOf('{"x-codex-turn-metadata": ')).toBeUndefined();
});

// Regression for 196d081abd: https://github.com/nuko-nova-dynamics/nuko/commit/196d081abd
it.effect("196d081abd never binds a turn id an earlier run had to a later run", () =>
  Effect.gen(function* () {
    const thread = ThreadId.make("codex-bot-reused-turn");
    yield* nukoBindProviderTurn(thread, previous, "turn-1");
    // Codex answers the next run's turn/start with the turn it still runs.
    yield* nukoBindProviderTurn(thread, next, "turn-1");
    expect(nukoCallRun(thread, 0, next, "turn-1")).toBeNull();
    // The same holds for a turn the adapter only saw, such as one Codex started by itself.
    yield* nukoProviderTurnSeen(thread, previous, "goal-turn");
    yield* nukoBindProviderTurn(thread, next, "goal-turn");
    expect(nukoCallRun(thread, 0, next, "goal-turn")).toBeNull();
    yield* nukoBindProviderTurn(thread, next, "turn-2");
    expect(nukoCallRun(thread, 0, next, "turn-2")).toBe(next);
  }),
);
