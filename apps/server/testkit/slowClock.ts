import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

const settle = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 20)));

/** Local experiment: the clock moves in steps and waits for real reads between them. */
export const adjust = (duration: Duration.Input) =>
  Effect.gen(function* () {
    yield* settle;
    const total = Duration.toMillis(duration as never);
    const part = Math.max(60_000, Math.ceil(total / 40));
    for (let left = total; left > 0; left -= part) {
      yield* TestClock.adjust(Math.min(left, part));
      yield* settle;
    }
  });
