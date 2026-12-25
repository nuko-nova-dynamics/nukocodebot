import * as SlowClock from "../../../testkit/slowClock.ts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeOutboxes, makeOutboxStore, type OutboxStore } from "./outbox.ts";

interface Item {
  readonly id: string;
}
const isItem = (value: unknown): value is Item =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "id") === "string";

const down = (_key: string, _batch: ReadonlyArray<Item>) => Effect.fail("down");
const downOptions = { engine: "Test", destination: "here", batchSize: 1, isItem, send: down };

const stubStore = (overrides: Partial<OutboxStore> = {}): OutboxStore => ({
  load: () => Effect.succeed([]),
  add: () => Effect.succeed(true),
  markAttempted: () => Effect.void,
  remove: () => Effect.succeed(true),
  ...overrides,
});

const recording = (totalLimit?: number) => {
  const sent: string[] = [];
  const send = makeOutboxes({
    engine: "Test",
    destination: "here",
    limit: 10,
    ...(totalLimit === undefined ? {} : { totalLimit }),
    batchSize: 1,
    isItem,
    send: (_key: string, batch: ReadonlyArray<Item>) =>
      Effect.sync(() => sent.push(...batch.map(({ id }) => id))),
  });
  return { send, sent };
};

const stored = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ key: string; id: string }>`
    SELECT key, id FROM nuko_memory_outbox ORDER BY seq
  `;
  return rows.map(({ key, id }) => `${key}/${id}`);
});

it.effect("keeps an item being sent in pending after a full outbox drops it", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const send = makeOutboxes({
      engine: "Test",
      destination: "here",
      limit: 2,
      batchSize: 1,
      isItem,
      send: () =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });

    yield* Effect.forkChild(send("group", [{ id: "first" }]));
    yield* Deferred.await(started);
    yield* send("group", [{ id: "second" }, { id: "third" }]);

    expect(send.pending("group").map(({ id }) => id)).toEqual(["second", "third", "first"]);
    yield* Deferred.succeed(release, undefined);
  }),
);

it.effect("persists queued writes across restart, drops oldest at cap, and respects cancel", () =>
  Effect.gen(function* () {
    const store = yield* makeOutboxStore();
    const before = makeOutboxes({ ...downOptions, limit: 2, totalLimit: 3 });
    yield* before.attach(store);
    yield* before("one", [{ id: "a" }, { id: "b" }, { id: "c" }]);
    yield* before("two", [{ id: "d" }, { id: "e" }]);
    expect(yield* stored).toEqual(["one/c", "two/d", "two/e"]);

    expect(yield* before.cancel("two", "e")).toBe("queued");
    expect(yield* before.cancel("two", "d")).toBe("attempted");
    yield* before("three", [{ id: "g" }]);

    const after = recording();
    expect(yield* after.send.cancel("one", "c")).toBe("absent");
    const sends = yield* after.send.attach(store);
    yield* after.send("three", [{ id: "h" }]);
    expect(after.sent).toEqual([]);
    yield* SlowClock.adjust("30 seconds");
    yield* Fiber.joinAll(sends);
    expect(after.sent).toEqual(["g", "h"]);
    expect(yield* stored).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("handles cancel races when remove fails or save is still in flight", () =>
  Effect.gen(function* () {
    const kept = makeOutboxes({ ...downOptions, limit: 10 });
    yield* kept.attach(stubStore({ remove: () => Effect.succeed(false) }));
    yield* kept("group", [{ id: "a" }, { id: "b" }]);
    expect(yield* kept.cancel("group", "b")).toBe("kept");
    expect(kept.pending("group").map(({ id }) => id)).toEqual(["a", "b"]);

    const saving = yield* Deferred.make<void>();
    const saved = yield* Deferred.make<void>();
    const rows = new Set<string>();
    const slow = makeOutboxes({ ...downOptions, limit: 10 });
    yield* slow.attach(
      stubStore({
        add: (_engine, _destination, items) =>
          Deferred.succeed(saving, undefined).pipe(
            Effect.andThen(Deferred.await(saved)),
            Effect.andThen(Effect.sync(() => items.forEach(({ id }) => rows.add(id)))),
            Effect.as(true),
          ),
        remove: (_engine, _destination, _key, ids) =>
          Effect.sync(() => ids.forEach((id) => rows.delete(id))).pipe(Effect.as(true)),
      }),
    );
    const queueing = yield* Effect.forkChild(slow("group", [{ id: "a" }]));
    yield* Deferred.await(saving);
    expect(yield* slow.cancel("group", "a")).toBe("queued");
    yield* Deferred.succeed(saved, undefined);
    yield* Fiber.join(queueing);
    expect([...rows]).toEqual([]);
  }),
);

it.effect("holds writes during restart attach and lifts the hold when recovered writes drop", () =>
  Effect.gen(function* () {
    const removing = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const after = recording();
    const attaching = yield* Effect.forkChild(
      after.send.attach(
        stubStore({
          load: () =>
            Effect.succeed([
              { key: "group", id: "a", seq: 0, item: { id: "a" }, attempted: true },
              { key: "group", id: "bad", seq: 1, item: 42, attempted: false },
            ]),
          remove: (_engine, _destination, _key, ids) =>
            ids.includes("bad")
              ? Deferred.succeed(removing, undefined).pipe(
                  Effect.andThen(Deferred.await(removed)),
                  Effect.as(true),
                )
              : Effect.succeed(true),
        }),
      ),
    );
    yield* Deferred.await(removing);
    yield* after.send("group", [{ id: "c" }]);
    expect(after.sent).toEqual([]);
    yield* Deferred.succeed(removed, undefined);
    const sends = yield* Fiber.join(attaching);
    yield* SlowClock.adjust("30 seconds");
    yield* Fiber.joinAll(sends);
    expect(after.sent).toEqual(["a", "c"]);

    const dropped = recording(1);
    yield* Fiber.joinAll(
      yield* dropped.send
        .attach(
          stubStore({
            load: () =>
              Effect.succeed([
                { key: "group", id: "a", seq: 0, item: { id: "a" }, attempted: true },
                { key: "other", id: "b", seq: 1, item: { id: "b" }, attempted: false },
              ]),
          }),
        )
        .pipe(Effect.tap(() => SlowClock.adjust("30 seconds"))),
    );
    yield* dropped.send("group", [{ id: "c" }]);
    expect(dropped.sent).toEqual(["b", "c"]);
  }),
);

it.effect(
  "stage protects acknowledged durable entries from eviction and applies backpressure when full",
  () =>
    Effect.gen(function* () {
      const store = yield* makeOutboxStore();
      const send = makeOutboxes({ ...downOptions, limit: 2, totalLimit: 3 });
      yield* send.attach(store);

      expect(yield* send.stage("g1", [{ id: "d1" }])).toBe(true);
      expect(yield* send.stage("g1", [{ id: "d2" }])).toBe(true);
      // Queue for g1 is full of acknowledged durable entries: 3rd stage applies backpressure and keeps d1.
      expect(yield* send.stage("g1", [{ id: "d3" }])).toBe(false);
      expect(yield* stored).toEqual(["g1/d1", "g1/d2"]);

      // Non-durable enqueue past the cap must NOT evict acknowledged durable entries either.
      yield* send("g1", [{ id: "ephemeral" }]);
      expect(yield* stored).toEqual(["g1/d1", "g1/d2"]);

      // After a restart, restored durable entries remain protected from eviction under queue pressure.
      const restarted = makeOutboxes({ ...downOptions, limit: 2, totalLimit: 3 });
      yield* restarted.attach(store);
      expect(yield* restarted.stage("g1", [{ id: "d4" }])).toBe(false);
      yield* restarted("g1", [{ id: "ephemeral-after-restart" }]);
      expect(yield* stored).toEqual(["g1/d1", "g1/d2"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
