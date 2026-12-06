import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ReadOutcome from "./readOutcome.ts";

it.effect(
  "distinguishes present, absent, and unreadable across nullable, option, and fs reads",
  () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* ReadOutcome.fromNullable(Effect.succeed("ok")),
        ReadOutcome.present("ok"),
      );
      assert.deepStrictEqual(
        yield* ReadOutcome.fromNullable(Effect.succeed(null)),
        ReadOutcome.absent,
      );
      assert.deepStrictEqual(yield* ReadOutcome.fromNullable(Effect.undefined), ReadOutcome.absent);
      assert.deepStrictEqual(
        yield* ReadOutcome.fromNullable(Effect.fail("boom")),
        ReadOutcome.unreadable("boom"),
      );

      assert.deepStrictEqual(
        yield* ReadOutcome.fromOption(Effect.succeedSome(42)),
        ReadOutcome.present(42),
      );
      assert.deepStrictEqual(yield* ReadOutcome.fromOption(Effect.succeedNone), ReadOutcome.absent);
      assert.deepStrictEqual(
        yield* ReadOutcome.fromOption(Effect.fail("db_down")),
        ReadOutcome.unreadable("db_down"),
      );

      assert.deepStrictEqual(
        yield* ReadOutcome.fromNotFound(Effect.fail({ code: "ENOENT" }), ReadOutcome.isFsAbsent),
        ReadOutcome.absent,
      );
      assert.deepStrictEqual(
        yield* ReadOutcome.fromNotFound(
          Effect.fail({ reason: { _tag: "NotFound" } }),
          ReadOutcome.isFsAbsent,
        ),
        ReadOutcome.absent,
      );
      assert.deepStrictEqual(
        yield* ReadOutcome.fromNotFound(
          Effect.fail({ reason: { _tag: "SystemError", cause: { code: "ENOTDIR" } } }),
          ReadOutcome.isFsAbsent,
        ),
        ReadOutcome.absent,
      );
      const eacces = { code: "EACCES" };
      assert.deepStrictEqual(
        yield* ReadOutcome.fromNotFound(Effect.fail(eacces), ReadOutcome.isFsAbsent),
        ReadOutcome.unreadable(eacces),
      );
    }),
);

it.effect("retries transient failures before marking unreadable and invokes onUnreadable", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const recovered = yield* ReadOutcome.fromNullable(
      Effect.suspend(() => {
        attempts += 1;
        return attempts === 1 ? Effect.fail("flaky") : Effect.succeed("found");
      }),
      { retries: 1 },
    );
    assert.deepStrictEqual(recovered, ReadOutcome.present("found"));
    assert.strictEqual(attempts, 2);

    const seen: Array<string> = [];
    let failedAttempts = 0;
    const failed = yield* ReadOutcome.fromNullable(
      Effect.suspend(() => {
        failedAttempts += 1;
        return Effect.fail("still_down");
      }),
      {
        retries: 1,
        onUnreadable: (error) => Effect.sync(() => void seen.push(error)),
      },
    );
    assert.deepStrictEqual(failed, ReadOutcome.unreadable("still_down"));
    assert.strictEqual(failedAttempts, 2);
    assert.deepStrictEqual(seen, ["still_down"]);
  }),
);
