import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import { nukoHandToolsAroundLaunch } from "./handTools.ts";
import { NukoBotToolsService } from "./tag.ts";

const bot = {
  id: ThreadId.make("thread:bot"),
  botConfig: { tools: {} },
  lineage: { parentThreadId: null },
};
const worker = ThreadId.make("thread:worker");

const harness = () => {
  const log: Array<string> = [];
  const layer = Layer.mock(NukoBotToolsService)({
    handToWorker: (input) => Effect.sync(() => void log.push(`hand ${input.names.join(",")}`)),
    forgetUnlaunchedWorker: () => Effect.sync(() => void log.push("forget")),
  });
  return { log, layer };
};

it.effect("an overlapping retry of the same launch waits and leaves the accepted grant alone", () =>
  Effect.gen(function* () {
    const { log, layer } = harness();
    let accepted = false;
    const firstHanded = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const first = yield* Effect.sync(() => log.push("launch first")).pipe(
      Effect.andThen(Deferred.succeed(firstHanded, undefined)),
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(
        Effect.sync(() => {
          accepted = true;
        }),
      ),
      nukoHandToolsAroundLaunch(
        bot,
        worker,
        ["linear"],
        false,
        Effect.sync(() => accepted),
      ),
      Effect.provide(layer),
      Effect.forkChild,
    );
    yield* Deferred.await(firstHanded);
    const second = yield* Effect.sync(() => void log.push("launch second")).pipe(
      nukoHandToolsAroundLaunch(
        bot,
        worker,
        [],
        false,
        Effect.sync(() => accepted),
      ),
      Effect.provide(layer),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    assert.deepStrictEqual(log, ["hand linear", "launch first"]);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    assert.deepStrictEqual(log, ["hand linear", "launch first", "launch second"]);
  }),
);

it.effect("an attempt whose launch fails drops its grant", () =>
  Effect.gen(function* () {
    const { log, layer } = harness();
    const exit = yield* Effect.fail("refused").pipe(
      nukoHandToolsAroundLaunch(bot, worker, ["linear"], false, Effect.succeed(false)),
      Effect.provide(layer),
      Effect.exit,
    );
    assert.isTrue(exit._tag === "Failure");
    assert.deepStrictEqual(log, ["hand linear", "forget"]);
  }),
);

it.effect(
  "a launch cancelled while it waits for the Bot's turn writes no grant and never starts",
  () =>
    Effect.gen(function* () {
      const { log, layer } = harness();
      const firstHanded = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const first = yield* Deferred.succeed(firstHanded, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.andThen(Effect.sync(() => void log.push("launch first"))),
        nukoHandToolsAroundLaunch(bot, worker, ["linear"], false, Effect.succeed(false)),
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* Deferred.await(firstHanded);
      // delegate_task runs its dispatch uninterruptibly; the wait must still give way.
      const second = yield* Effect.sync(() => void log.push("launch second")).pipe(
        nukoHandToolsAroundLaunch(
          bot,
          ThreadId.make("thread:other-worker"),
          ["github"],
          false,
          Effect.succeed(false),
        ),
        Effect.uninterruptible,
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      const cancelling = yield* Effect.forkChild(Fiber.interrupt(second));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(cancelling);
      assert.deepStrictEqual(log, ["hand linear", "launch first"]);
    }),
);
