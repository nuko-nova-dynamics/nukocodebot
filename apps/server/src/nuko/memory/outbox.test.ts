import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { makeOutboxes } from "./outbox.ts";

it.effect("keeps an item being sent in pending after a full outbox drops it", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const send = makeOutboxes({
      engine: "Test",
      limit: 2,
      batchSize: 1,
      send: (_key: string, _batch: ReadonlyArray<{ readonly id: string }>) =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });

    yield* Effect.forkChild(send("group", [{ id: "first" }]));
    yield* Deferred.await(started);
    yield* send("group", [{ id: "second" }, { id: "third" }]);

    expect(send.pending("group").map(({ id }) => id)).toEqual(["second", "third", "first"]);
    yield* Deferred.succeed(release, undefined);
  }),
);
