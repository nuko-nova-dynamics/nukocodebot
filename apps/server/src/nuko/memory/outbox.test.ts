import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeOutboxes, makeOutboxStore } from "./outbox.ts";

interface Item {
  readonly id: string;
}
const isItem = (value: unknown): value is Item =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "id") === "string";

const down = (_key: string, _batch: ReadonlyArray<Item>) => Effect.fail("down");

/** An outbox whose engine takes every write, recording each one. */
const recording = () => {
  const sent: string[] = [];
  const send = makeOutboxes({
    engine: "Test",
    limit: 10,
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
      limit: 2,
      batchSize: 1,
      isItem,
      send: (_key: string, _batch: ReadonlyArray<Item>) =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
    });

    yield* Effect.forkChild(send("group", [{ id: "first" }]));
    yield* Deferred.await(started);
    yield* send("group", [{ id: "second" }, { id: "third" }]);

    expect(send.pending("group").map(({ id }) => id)).toEqual(["second", "third", "first"]);
    yield* Deferred.succeed(release, undefined);
  }),
);

it.effect("sends a write queued before a restart once, after it", () =>
  Effect.gen(function* () {
    const store = yield* makeOutboxStore();
    const before = makeOutboxes({ engine: "Test", limit: 10, batchSize: 1, isItem, send: down });
    yield* before.attach(store);
    yield* before("group", [{ id: "a" }, { id: "b" }]);
    expect(yield* stored).toEqual(["group/a", "group/b"]);

    const after = recording();
    yield* Fiber.joinAll(yield* after.send.attach(store));
    expect(after.sent).toEqual(["a", "b"]);
    expect(yield* stored).toEqual([]);

    const again = recording();
    expect(yield* again.send.attach(store)).toEqual([]);
    yield* again.send("group", []);
    expect(again.sent).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("drops the oldest write from a full outbox and from the table", () =>
  Effect.gen(function* () {
    const store = yield* makeOutboxStore();
    const send = makeOutboxes({
      engine: "Test",
      limit: 2,
      totalLimit: 3,
      batchSize: 1,
      isItem,
      send: down,
    });
    yield* send.attach(store);

    yield* send("one", [{ id: "a" }, { id: "b" }, { id: "c" }]);
    expect(send.pending("one").map(({ id }) => id)).toEqual(["b", "c"]);
    // Past the engine's total, the oldest of any key goes.
    yield* send("two", [{ id: "d" }, { id: "e" }]);
    expect(send.pending("one").map(({ id }) => id)).toEqual(["c"]);
    expect(yield* stored).toEqual(["one/c", "two/d", "two/e"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("never sends a write cancelled before or just after a restart", () =>
  Effect.gen(function* () {
    const store = yield* makeOutboxStore();
    const before = makeOutboxes({ engine: "Test", limit: 10, batchSize: 1, isItem, send: down });
    yield* before.attach(store);
    yield* before("group", [{ id: "a" }, { id: "b" }, { id: "c" }]);
    expect(yield* before.cancel("group", "a")).toBe("attempted");
    expect(yield* before.cancel("group", "b")).toBe("queued");

    const after = recording();
    // Before the restarted outbox has read the table, it cannot find the write to take back.
    expect(yield* after.send.cancel("group", "c")).toBe("absent");
    yield* Fiber.joinAll(yield* after.send.attach(store));
    expect(after.sent).toEqual([]);
    expect(yield* stored).toEqual([]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
