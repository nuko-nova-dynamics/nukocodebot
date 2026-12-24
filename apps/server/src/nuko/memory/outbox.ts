import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";

const ACCEPTED_LIMIT = 2_000;
const RETRY_AFTER = "30 seconds";
/** Every key's items together, per engine, so a long outage cannot grow the table without end. */
const TOTAL_LIMIT = 500;

/** One queued write as Nuko's database keeps it. */
export interface StoredItem {
  readonly key: string;
  readonly id: string;
  /** Queue order across every key of one engine, kept across restarts. */
  readonly seq: number;
  readonly item: unknown;
  readonly attempted: boolean;
  /** Acknowledged durable writes (via `stage`) stay protected from eviction across restarts. */
  readonly durable?: boolean | undefined;
}

/**
 * Where outboxes keep their items so a restart sends them instead of dropping them. Nothing fails:
 * `load` answers undefined and `add` and `remove` false when the database did not do it.
 */
export interface OutboxStore {
  /** The engine's items for `destination`; items queued for any other destination are dropped. */
  readonly load: (
    engine: string,
    destination: string,
  ) => Effect.Effect<ReadonlyArray<StoredItem> | undefined>;
  readonly add: (
    engine: string,
    destination: string,
    items: ReadonlyArray<Omit<StoredItem, "attempted">>,
  ) => Effect.Effect<boolean>;
  readonly markAttempted: (
    engine: string,
    destination: string,
    key: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
  readonly remove: (
    engine: string,
    destination: string,
    key: string,
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<boolean>;
}

/** The outbox table in Nuko's database. A failed read or write is logged and reported. */
export const makeOutboxStore = Effect.fn("NukoMemory.outboxStore")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS nuko_memory_outbox (
      engine TEXT NOT NULL,
      destination TEXT NOT NULL,
      key TEXT NOT NULL,
      id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      item_json TEXT NOT NULL,
      attempted INTEGER NOT NULL DEFAULT 0,
      durable INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (engine, destination, key, id)
    )
  `;
  // Add `durable` to existing databases created before durable outbox staging existed.
  yield* sql`ALTER TABLE nuko_memory_outbox ADD COLUMN durable INTEGER NOT NULL DEFAULT 0`.pipe(
    Effect.ignore,
  );
  const quietly = <A, E>(what: string, effect: Effect.Effect<A, E>, fallback: A) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`The memory outbox could not ${what}.`, { cause }).pipe(
          Effect.as(fallback),
        ),
      ),
    );
  const parse = (json: string): unknown => {
    try {
      return JSON.parse(json);
    } catch {
      return undefined;
    }
  };
  return {
    load: (engine, destination) =>
      quietly(
        "read its queue",
        Effect.gen(function* () {
          const moved = yield* sql<{ id: string }>`
            DELETE FROM nuko_memory_outbox
            WHERE engine = ${engine} AND destination != ${destination}
            RETURNING id
          `;
          if (moved.length > 0) {
            yield* Effect.logWarning(
              `${engine} moved; dropped ${moved.length} writes queued for where it was.`,
            );
          }
          const rows = yield* sql<{
            key: string;
            id: string;
            seq: number;
            itemJson: string;
            attempted: number;
            durable: number;
          }>`
            SELECT key, id, seq, item_json AS "itemJson", attempted, durable FROM nuko_memory_outbox
            WHERE engine = ${engine} AND destination = ${destination} ORDER BY seq
          `;
          return rows.map(({ itemJson, attempted, durable, ...row }) => ({
            ...row,
            item: parse(itemJson),
            attempted: attempted !== 0,
            ...(durable !== 0 ? { durable: true } : {}),
          }));
        }),
        undefined,
      ),
    add: (engine, destination, items) => {
      const rows = items.map(({ key, id, seq, item, durable }): Record<string, unknown> => ({
        engine,
        destination,
        key,
        id,
        seq,
        item_json: JSON.stringify(item),
        durable: durable === true ? 1 : 0,
      }));
      return Arr.isReadonlyArrayNonEmpty(rows)
        ? quietly(
            "save a write",
            sql`INSERT INTO nuko_memory_outbox ${sql.insert(rows)} ON CONFLICT DO NOTHING`.pipe(
              Effect.as(true),
            ),
            false,
          )
        : Effect.succeed(true);
    },
    markAttempted: (engine, destination, key, ids) =>
      ids.length === 0
        ? Effect.void
        : quietly(
            "mark a write sent",
            sql`
              UPDATE nuko_memory_outbox SET attempted = 1
              WHERE engine = ${engine} AND destination = ${destination} AND key = ${key}
                AND id IN ${sql.in(ids)}
            `.pipe(Effect.asVoid),
            undefined,
          ),
    remove: (engine, destination, key, ids) =>
      ids.length === 0
        ? Effect.succeed(true)
        : quietly(
            "remove a write",
            sql`
              DELETE FROM nuko_memory_outbox
              WHERE engine = ${engine} AND destination = ${destination} AND key = ${key}
                AND id IN ${sql.in(ids)}
            `.pipe(Effect.as(true)),
            false,
          ),
  } satisfies OutboxStore;
});

// Outboxes made before the server opened its database; `attachOutboxStore` gives them the store.
const waiting = new Set<(store: OutboxStore) => Effect.Effect<unknown>>();
let shared: OutboxStore | undefined;

/** Gives every outbox Nuko's database and sends what an earlier run left queued. */
export const attachOutboxStore = Effect.fn("NukoMemory.attachOutboxStore")(function* (
  store: OutboxStore,
) {
  shared = store;
  for (const attach of waiting) yield* attach(store);
});

/**
 * One ordered outbox per key, sent `batchSize` at a time; an item leaves once `send` succeeds, a
 * failure retries every 30 seconds, and a full outbox drops its oldest. An attached store keeps
 * each item across a restart, so `send` must accept a resend of what reached the engine just
 * before one.
 */
export function makeOutboxes<K extends string, T extends { readonly id: string }, E>(options: {
  readonly engine: string;
  /** Where the engine is, such as its URL; a write queued for another place is not sent here. */
  readonly destination: string;
  readonly limit: number;
  readonly batchSize: number;
  readonly send: (key: K, batch: ReadonlyArray<T>) => Effect.Effect<void, E>;
  /** Checks an item read back from the store; one that fails is dropped. */
  readonly isItem: (value: unknown) => value is T;
  /** Every key together; defaults to 500. */
  readonly totalLimit?: number;
}) {
  const { engine, destination } = options;
  const totalLimit = options.totalLimit ?? TOTAL_LIMIT;
  // Ids the engine already holds, so an item queued twice is sent once.
  const accepted = new Set<string>();
  const markAccepted = (ids: Iterable<string>) => {
    for (const id of ids) accepted.add(id);
    for (const id of accepted) {
      if (accepted.size <= ACCEPTED_LIMIT) break;
      accepted.delete(id);
    }
  };

  interface Entry {
    readonly item: T;
    seq: number;
    /** The store holds it. */
    saved: boolean;
    /** Acknowledged durable writes (via `stage`) are protected from eviction. */
    readonly durable?: boolean | undefined;
  }
  interface Outbox {
    entries: Entry[];
    sending: boolean;
    retrying: boolean;
    /** A send cut off by the last restart may still land; nothing goes out until the retry. */
    holding: boolean;
  }
  const outboxes = new Map<K, Outbox>();
  const outboxFor = (key: K) => {
    let box = outboxes.get(key);
    if (box === undefined) {
      box = { entries: [], sending: false, retrying: false, holding: false };
      outboxes.set(key, box);
    }
    return box;
  };
  let nextSeq = 0;

  let store: OutboxStore | undefined;
  let attaching = false;
  // Before the store's items are read, a cancel cannot find them; they must not be sent later.
  const cancelledEarly = new Set<string>();

  /** Takes the oldest non-durable items past each key's limit and the engine's total out of memory. */
  const evict = (key?: K) => {
    const dropped = new Map<K, Entry[]>();
    const drop = (box: K, entries: Entry[]) =>
      dropped.set(box, [...(dropped.get(box) ?? []), ...entries]);
    for (const [boxKey, box] of outboxes) {
      if (key !== undefined && boxKey !== key) continue;
      while (box.entries.length > options.limit) {
        const idx = box.entries.findIndex((entry) => entry.durable !== true);
        if (idx === -1) break;
        const [removed] = box.entries.splice(idx, 1);
        if (removed !== undefined) drop(boxKey, [removed]);
      }
    }
    let total = 0;
    for (const box of outboxes.values()) total += box.entries.length;
    while (total > totalLimit) {
      let oldest:
        | { readonly key: K; readonly box: Outbox; readonly idx: number; readonly seq: number }
        | undefined;
      for (const [boxKey, box] of outboxes) {
        const idx = box.entries.findIndex((entry) => entry.durable !== true);
        if (idx === -1) continue;
        const head = box.entries[idx]!;
        if (oldest === undefined || head.seq < oldest.seq) {
          oldest = { key: boxKey, box, idx, seq: head.seq };
        }
      }
      if (oldest === undefined) break;
      const [removed] = oldest.box.entries.splice(oldest.idx, 1);
      if (removed !== undefined) drop(oldest.key, [removed]);
      total -= 1;
    }
    return dropped;
  };

  /** Brings the store in line with memory: evicted items out, items it lacks in. */
  const sync = Effect.fn("NukoMemory.outboxSync")(function* (dropped: Map<K, Entry[]>) {
    let count = 0;
    for (const [boxKey, entries] of dropped) {
      count += entries.length;
      // An unsaved row may still be on its way in; the check after each insert removes it.
      if (store !== undefined) {
        yield* store.remove(
          engine,
          destination,
          boxKey,
          entries.map(({ item }) => item.id),
        );
      }
    }
    if (count > 0) yield* Effect.logWarning(`${engine} is behind; dropped ${count} oldest items.`);
    if (store === undefined) return;
    for (const [key, box] of outboxes) {
      const unsaved = box.entries.filter(({ saved }) => !saved);
      if (unsaved.length === 0) continue;
      const added = yield* store.add(
        engine,
        destination,
        unsaved.map(({ item, seq, durable }) => ({
          key,
          id: item.id,
          seq,
          item,
          ...(durable === true ? { durable: true } : {}),
        })),
      );
      if (!added) continue;
      // Cancelled, evicted or sent while the insert ran: its row must not outlive it.
      const left = unsaved.filter((entry) => !outboxFor(key).entries.includes(entry));
      for (const entry of unsaved) entry.saved = true;
      yield* store.remove(
        engine,
        destination,
        key,
        left.map(({ item }) => item.id),
      );
    }
  });

  const drain = (key: K, box: Outbox): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (box.sending || box.holding) return Effect.void;
      box.sending = true;
      return Effect.gen(function* () {
        while (box.entries.length > 0 && !box.holding) {
          const batch = box.entries.slice(0, options.batchSize).map(({ item }) => item);
          for (const item of batch) inFlight.set(item.id, { key, item });
          const first = batch.filter((item) => !attempted.has(item));
          for (const item of batch) attempted.add(item);
          if (store !== undefined) {
            yield* store.markAttempted(
              engine,
              destination,
              key,
              first.map(({ id }) => id),
            );
          }
          const sent = yield* Effect.result(options.send(key, batch)).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const { id } of batch) inFlight.delete(id);
              }),
            ),
          );
          if (sent._tag === "Failure") return false;
          const done = new Set(batch.map(({ id }) => id));
          markAccepted(done);
          box.entries = box.entries.filter(({ item }) => !done.has(item.id));
          // A row left behind is sent again after a restart, which the engine accepts.
          if (store !== undefined) yield* store.remove(engine, destination, key, [...done]);
        }
        return true;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            box.sending = false;
          }),
        ),
        Effect.flatMap((emptied) =>
          emptied || box.retrying
            ? Effect.void
            : Effect.logWarning(`${engine} did not take a write; it stays queued.`).pipe(
                Effect.andThen(retryLater(key, box)),
                Effect.asVoid,
              ),
        ),
      );
    });

  const retryLater = (key: K, box: Outbox) =>
    Effect.sync(() => {
      box.retrying = true;
    }).pipe(
      Effect.andThen(
        Effect.forkDetach(
          Effect.sleep(RETRY_AFTER).pipe(
            Effect.andThen(
              Effect.sync(() => {
                box.retrying = false;
                box.holding = false;
              }),
            ),
            Effect.andThen(drain(key, box)),
          ),
        ),
      ),
    );

  // The batch being sent: too late to take back, maybe not held by the engine yet.
  const inFlight = new Map<string, { readonly key: K; readonly item: T }>();
  // Items sent at least once, kept as long as the item is. A send that timed out may still have
  // reached the engine.
  const attempted = new WeakSet<T>();

  /**
   * Reads what an earlier run left, puts it ahead of anything queued since, and starts sending it.
   * Returns the sends it started. A failed read leaves the outbox unattached; the next write tries
   * again.
   */
  const attach = Effect.fn("NukoMemory.outboxAttach")(function* (next: OutboxStore) {
    if (store !== undefined || attaching) return [];
    attaching = true;
    const rows = yield* next.load(engine, destination).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          attaching = false;
        }),
      ),
    );
    if (rows === undefined) return [];
    waiting.delete(attach);
    const unusable = new Map<string, string[]>();
    const earlier = new Map<K, Entry[]>();
    // A send cut off by the restart may still land, so it waits as a failed send would.
    const cutOff = new Set<K>();
    for (const row of rows) {
      const key = row.key as K;
      if (
        !options.isItem(row.item) ||
        row.item.id !== row.id ||
        cancelledEarly.has(row.id) ||
        accepted.has(row.id) ||
        outboxes.get(key)?.entries.some(({ item }) => item.id === row.id)
      ) {
        unusable.set(row.key, [...(unusable.get(row.key) ?? []), row.id]);
        continue;
      }
      if (row.attempted) {
        attempted.add(row.item);
        cutOff.add(key);
      }
      earlier.set(key, [
        ...(earlier.get(key) ?? []),
        {
          item: row.item,
          seq: row.seq,
          saved: true,
          ...(row.durable === true ? { durable: true } : {}),
        },
      ]);
      nextSeq = Math.max(nextSeq, row.seq + 1);
    }
    // Synchronous from here until `store` is set: nothing can enqueue in between.
    for (const box of outboxes.values()) {
      for (const entry of box.entries) entry.seq = nextSeq++;
    }
    for (const [key, entries] of earlier) {
      const box = outboxFor(key);
      box.entries = [...entries, ...box.entries];
    }
    for (const key of cutOff) outboxFor(key).holding = true;
    store = next;
    cancelledEarly.clear();
    const dropped = evict();
    for (const [key, ids] of unusable) yield* next.remove(engine, destination, key, ids);
    yield* sync(dropped);
    const sends: Array<Fiber.Fiber<void>> = [];
    for (const [key, box] of outboxes) {
      // A hold always gets its timer, even if eviction emptied the queue, or it would never lift.
      if (box.holding) sends.push(yield* retryLater(key, box));
      else if (box.entries.length > 0) sends.push(yield* Effect.forkDetach(drain(key, box)));
    }
    return sends;
  });
  waiting.add(attach);

  /**
   * Takes an item out of the outbox. `queued`: it was never sent, so the engine cannot hold it.
   * `attempted`: a send was tried, so only the engine can say it does not hold it. `sending`: on
   * its way now. `kept`: Nuko's database did not let it go, so it stays queued. `absent`: sent, or
   * dropped.
   */
  const cancel = Effect.fn("NukoMemory.outboxCancel")(function* (key: K, id: string) {
    if (inFlight.has(id)) return "sending" as const;
    const box = outboxes.get(key);
    const taken = box?.entries.find(({ item }) => item.id === id);
    if (box === undefined || taken === undefined) {
      if (store === undefined) {
        cancelledEarly.add(id);
        for (const early of cancelledEarly) {
          if (cancelledEarly.size <= ACCEPTED_LIMIT) break;
          cancelledEarly.delete(early);
        }
      }
      return "absent" as const;
    }
    // Out of memory first, so no send can take it while the row is deleted.
    box.entries = box.entries.filter((entry) => entry !== taken);
    // Also when unsaved: an insert may have landed; one still running is cleaned up after it.
    if (store !== undefined) {
      const removed = yield* store.remove(engine, destination, key, [id]);
      if (!removed) {
        const at = box.entries.findIndex(({ seq }) => seq > taken.seq);
        box.entries.splice(at === -1 ? box.entries.length : at, 0, taken);
        if (!box.holding) yield* Effect.forkDetach(drain(key, box));
        return "kept" as const;
      }
    }
    return attempted.has(taken.item) ? ("attempted" as const) : ("queued" as const);
  });

  const enqueue = Effect.fn("NukoMemory.outbox")(function* (
    key: K,
    items: ReadonlyArray<T>,
    ifDropped: "lost" | "learned again" = "learned again",
  ) {
    if (store === undefined && shared !== undefined) yield* attach(shared);
    const outbox = outboxFor(key);
    // Queued and evicted with no yield between, so a send never takes an item being evicted.
    for (const item of items) {
      if (accepted.has(item.id) || outbox.entries.some((entry) => entry.item.id === item.id)) {
        continue;
      }
      const protectedItems = [...outboxes.values()]
        .flatMap(({ entries }) => entries)
        .filter((entry) => entry.durable === true).length;
      const durable = ifDropped === "lost" && protectedItems < totalLimit;
      outbox.entries.push({ item, seq: nextSeq++, saved: false, ...(durable ? { durable } : {}) });
    }
    yield* sync(evict(key));
    if (!outbox.holding) yield* drain(key, outbox);
  });
  /**
   * Durably persists `items` into the backing store (when attached) and starts draining in the
   * background without blocking on remote delivery. Returns true only when every item is either
   * already accepted or safely staged (persisted in SQLite when a store is attached).
   */
  const stage = Effect.fn("NukoMemory.outboxStage")(function* (key: K, items: ReadonlyArray<T>) {
    if (store === undefined && shared !== undefined) yield* attach(shared);
    if (store === undefined && shared !== undefined) return false;
    const outbox = outboxFor(key);
    const toAdd = items.filter(
      (item) =>
        !accepted.has(item.id) &&
        !inFlight.has(item.id) &&
        !outbox.entries.some((entry) => entry.item.id === item.id),
    );
    if (toAdd.length > 0) {
      // Apply backpressure rather than evicting previously acknowledged durable entries.
      const durableInKey = outbox.entries.filter((entry) => entry.durable === true).length;
      if (durableInKey + toAdd.length > options.limit) return false;
      let durableTotal = 0;
      for (const box of outboxes.values()) {
        durableTotal += box.entries.filter((entry) => entry.durable === true).length;
      }
      if (durableTotal + toAdd.length > totalLimit) return false;
      for (const item of toAdd) {
        outbox.entries.push({ item, seq: nextSeq++, saved: false, durable: true });
      }
    }
    yield* sync(evict(key));
    const durable = items.every((item) => {
      if (accepted.has(item.id) || inFlight.has(item.id)) return true;
      const entry = outbox.entries.find((candidate) => candidate.item.id === item.id);
      if (entry === undefined) return false;
      return store === undefined ? true : entry.saved;
    });
    if (!durable && store !== undefined && toAdd.length > 0) {
      const addedIds = new Set(toAdd.map((item) => item.id));
      outbox.entries = outbox.entries.filter(
        (entry) => !(addedIds.has(entry.item.id) && !entry.saved),
      );
      return false;
    }
    if (!outbox.holding) yield* Effect.forkDetach(drain(key, outbox));
    return durable;
  });
  /** What is still waiting to reach the engine under `key`, including what is being sent. */
  const pending = (key: K): ReadonlyArray<T> => {
    const queued = (outboxes.get(key)?.entries ?? []).map(({ item }) => item);
    // A full outbox can drop an item while its send is still running.
    const sending = [...inFlight.values()].flatMap((entry) =>
      entry.key === key && !queued.includes(entry.item) ? [entry.item] : [],
    );
    return [...queued, ...sending];
  };
  const holdsWhatEarlierRunsLeft = Effect.fn("NukoMemory.outboxHoldsEarlier")(function* () {
    if (store === undefined && shared !== undefined) yield* attach(shared);
    return store !== undefined;
  });
  return Object.assign(enqueue, { stage, cancel, pending, attach, holdsWhatEarlierRunsLeft });
}
