import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { CoreProbe, coreMachine, coreMemoryBytes, probeCore } from "./core.ts";

const answersCorrectly = Effect.gen(function* () {
  assert.deepStrictEqual(yield* probeCore({ add: [1, 2, 3] }), { totals: [1, 3, 6] });
});

it.effect("answers", () =>
  Effect.gen(function* () {
    yield* answersCorrectly;
    assert.deepStrictEqual(yield* probeCore({ add: [] }), { totals: [] });
  }),
);

it.effect("refuses input the core cannot read, without repeating it", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(probeCore({ add: [-7_654_321] }));
    assert.strictEqual(error.code, "input");
    assert.strictEqual(error.exportName, "core_probe");
    assert.notInclude(`${error.message}${JSON.stringify(error)}`, "7654321");
    yield* answersCorrectly;
  }),
);

it.effect("refuses an answer that does not decode, and an export that is not there", () =>
  Effect.gen(function* () {
    const misread = coreMachine("core_probe", CoreProbe, Schema.Struct({ say: Schema.String }));
    assert.strictEqual((yield* Effect.flip(misread({ add: [1] }))).code, "answer");
    const missing = coreMachine("core_missing", CoreProbe, CoreProbe);
    assert.strictEqual((yield* Effect.flip(missing({ add: [1] }))).code, "load");
  }),
);

it.effect("answers again after a trap", () =>
  Effect.gen(function* () {
    yield* answersCorrectly;
    const error = yield* Effect.flip(probeCore({ add: [4_294_967_295, 1] }));
    assert.strictEqual(error.code, "trap");
    assert.isAbove(error.trapKind ?? 0, 0);
    assert.strictEqual(coreMemoryBytes(), 0);
    yield* answersCorrectly;
  }),
);

it.effect("keeps its memory steady over many calls and lets a very large one go", () =>
  Effect.gen(function* () {
    yield* answersCorrectly;
    const steady = coreMemoryBytes();
    yield* Effect.forEach(
      Array.from({ length: 20_000 }, (_, index) => index),
      (n) =>
        Effect.map(probeCore({ add: [n, 1] }), ({ totals }) =>
          assert.deepStrictEqual(totals, [n, n + 1]),
        ),
      { discard: true },
    );
    assert.strictEqual(coreMemoryBytes(), steady);

    const { totals } = yield* probeCore({ add: Array.from({ length: 1_000_000 }, () => 1_000) });
    assert.strictEqual(totals.length, 1_000_000);
    assert.isTrue(totals.every((total, index) => total === (index + 1) * 1_000));
    yield* answersCorrectly;
    assert.strictEqual(coreMemoryBytes(), steady);
  }),
);
