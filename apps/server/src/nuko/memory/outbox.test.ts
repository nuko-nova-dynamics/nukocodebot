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

/** An outbox whose engine takes every write, recording each one. */
const recording = () => {
  const sent: string[] = [];
  const send = makeOutboxes({
    engine: "Test",
    destination: "here",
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
      destination: "here",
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
    const before = makeOutboxes({ ...downOptions, limit: 10 });
    yield* before.attach(store);
    yield* before("group", [{ id: "a" }, { id: "b" }]);
    expect(yield* stored).toEqual(["group/a", "group/b"]);

    const after = recording();
    const sends = yield* after.send.attach(store);
    // "a" was being sent when the server stopped, and may still land; the resend waits as a retry,
    // and so does a new write to the same key.
    yield* after.send("group", [{ id: "c" }]);
    expect(after.sent).toEqual([]);
    yield* TestClock.adjust("30 seconds");
    yield* Fiber.joinAll(sends);
    expect(after.sent).toEqual(["a", "b", "c"]);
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
    const send = makeOutboxes({ ...downOptions, limit: 2, totalLimit: 3 });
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
    const before = makeOutboxes({ ...downOptions, limit: 10 });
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

it.effect("keeps a write queued when the database does not let it go", () =>
  Effect.gen(function* () {
    const kept: OutboxStore = {
      load: () => Effect.succeed([]),
      add: () => Effect.succeed(true),
      markAttempted: () => Effect.void,
      remove: () => Effect.succeed(false),
    };
    const send = makeOutboxes({ ...downOptions, limit: 10 });
    yield* send.attach(kept);
    yield* send("group", [{ id: "a" }, { id: "b" }]);

    expect(yield* send.cancel("group", "b")).toBe("kept");
    expect(send.pending("group").map(({ id }) => id)).toEqual(["a", "b"]);
  }),
);

it.effect("never keeps the row of a write cancelled while it was being saved", () =>
  Effect.gen(function* () {
    const saving = yield* Deferred.make<void>();
    const saved = yield* Deferred.make<void>();
    const rows = new Set<string>();
    const slow: OutboxStore = {
      load: () => Effect.succeed([]),
      add: (_engine, _destination, items) =>
        Deferred.succeed(saving, undefined).pipe(
          Effect.andThen(Deferred.await(saved)),
          Effect.andThen(Effect.sync(() => items.forEach(({ id }) => rows.add(id)))),
          Effect.as(true),
        ),
      markAttempted: () => Effect.void,
      remove: (_engine, _destination, _key, ids) =>
        Effect.sync(() => ids.forEach((id) => rows.delete(id))).pipe(Effect.as(true)),
    };
    const send = makeOutboxes({ ...downOptions, limit: 10 });
    yield* send.attach(slow);
    const queueing = yield* Effect.forkChild(send("group", [{ id: "a" }]));
    yield* Deferred.await(saving);

    expect(yield* send.cancel("group", "a")).toBe("queued");
    yield* Deferred.succeed(saved, undefined);
    yield* Fiber.join(queueing);
    expect([...rows]).toEqual([]);
  }),
);

it.effect("holds a new write while the restarted outbox is still reading its table", () =>
  Effect.gen(function* () {
    const removing = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const store: OutboxStore = {
      load: () =>
        Effect.succeed([
          { key: "group", id: "a", seq: 0, item: { id: "a" }, attempted: true },
          { key: "group", id: "bad", seq: 1, item: 42, attempted: false },
        ]),
      add: () => Effect.succeed(true),
      markAttempted: () => Effect.void,
      remove: (_engine, _destination, _key, ids) =>
        ids.includes("bad")
          ? Deferred.succeed(removing, undefined).pipe(
              Effect.andThen(Deferred.await(removed)),
              Effect.as(true),
            )
          : Effect.succeed(true),
    };
    const after = recording();
    const attaching = yield* Effect.forkChild(after.send.attach(store));
    yield* Deferred.await(removing);

    yield* after.send("group", [{ id: "c" }]);
    expect(after.sent).toEqual([]);
    yield* Deferred.succeed(removed, undefined);
    const sends = yield* Fiber.join(attaching);
    yield* TestClock.adjust("30 seconds");
    yield* Fiber.joinAll(sends);
    expect(after.sent).toEqual(["a", "c"]);
  }),
);

it.effect("lifts the restart hold on a key whose recovered writes were all dropped", () =>
  Effect.gen(function* () {
    const store: OutboxStore = {
      load: () =>
        Effect.succeed([
          { key: "group", id: "a", seq: 0, item: { id: "a" }, attempted: true },
          { key: "other", id: "b", seq: 1, item: { id: "b" }, attempted: false },
        ]),
      add: () => Effect.succeed(true),
      markAttempted: () => Effect.void,
      remove: () => Effect.succeed(true),
    };
    const sent: string[] = [];
    const send = makeOutboxes({
      engine: "Test",
      destination: "here",
      limit: 10,
      totalLimit: 1,
      batchSize: 1,
      isItem,
      send: (_key: string, batch: ReadonlyArray<Item>) =>
        Effect.sync(() => sent.push(...batch.map(({ id }) => id))),
    });
    yield* Fiber.joinAll(
      yield* send.attach(store).pipe(Effect.tap(() => TestClock.adjust("30 seconds"))),
    );

    yield* send("group", [{ id: "c" }]);
    expect(sent).toEqual(["b", "c"]);
  }),
);
