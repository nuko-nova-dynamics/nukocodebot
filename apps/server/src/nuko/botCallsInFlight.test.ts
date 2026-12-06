import { it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import {
  nukoBindProviderTurn,
  nukoCallRun,
  nukoDrainBotCalls,
  nukoProviderTurnSeen,
  nukoTrackBotCall,
} from "./botCallsInFlight.ts";

const bot = ThreadId.make("nico");
const previous = RunId.make("previous");
const next = RunId.make("next");

it.effect("a Bot's next run waits for the last run's call to finish", () =>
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

it.effect("starts after the cap when a call is still in flight, leaving it unattested", () =>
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

it.effect("never binds a turn id an earlier run had to a later run", () =>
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
