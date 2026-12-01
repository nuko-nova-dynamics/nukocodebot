import * as Effect from "effect/Effect";

const ACCEPTED_LIMIT = 2_000;
const RETRY_AFTER = "30 seconds";

/**
 * One ordered in-memory outbox per key, sent in order `batchSize` at a time. Items leave only once
 * `send` succeeds; after a failure it retries every 30 seconds, and a full outbox drops its oldest.
 * `cancel` takes back an item not sent yet.
 */
export function makeOutboxes<K, T extends { readonly id: string }, E>(options: {
  readonly engine: string;
  readonly limit: number;
  readonly batchSize: number;
  readonly send: (key: K, batch: ReadonlyArray<T>) => Effect.Effect<void, E>;
}) {
  // Ids the engine already holds, so an item queued twice is sent once.
  const accepted = new Set<string>();
  const markAccepted = (ids: Iterable<string>) => {
    for (const id of ids) accepted.add(id);
    for (const id of accepted) {
      if (accepted.size <= ACCEPTED_LIMIT) break;
      accepted.delete(id);
    }
  };

  interface Outbox {
    items: T[];
    sending: boolean;
    retrying: boolean;
  }
  const outboxes = new Map<K, Outbox>();

  const drain = (key: K, box: Outbox): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (box.sending) return Effect.void;
      box.sending = true;
      return Effect.gen(function* () {
        while (box.items.length > 0) {
          const batch = box.items.slice(0, options.batchSize);
          for (const item of batch) inFlight.set(item.id, { key, item });
          markAttempted(batch.map(({ id }) => id));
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
          box.items = box.items.filter(({ id }) => !done.has(id));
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
            : Effect.logWarning(`${options.engine} did not take a write; it stays queued.`).pipe(
                Effect.andThen(scheduleRetry(key, box)),
              ),
        ),
      );
    });

  const scheduleRetry = (key: K, box: Outbox) =>
    Effect.sync(() => {
      box.retrying = true;
    }).pipe(
      Effect.andThen(
        Effect.forkDetach(
          Effect.sleep(RETRY_AFTER).pipe(
            Effect.andThen(
              Effect.sync(() => {
                box.retrying = false;
              }),
            ),
            Effect.andThen(drain(key, box)),
          ),
        ),
      ),
      Effect.asVoid,
    );

  // The batch being sent: too late to take back, maybe not held by the engine yet.
  const inFlight = new Map<string, { readonly key: K; readonly item: T }>();
  // Ids sent at least once. A send that timed out may still have reached the engine.
  const attempted = new Set<string>();
  const markAttempted = (ids: Iterable<string>) => {
    for (const id of ids) attempted.add(id);
    for (const id of attempted) {
      if (attempted.size <= ACCEPTED_LIMIT) break;
      attempted.delete(id);
    }
  };

  /**
   * Takes an item out of the outbox. `queued`: it was never sent, so the engine cannot hold it.
   * `attempted`: a send was tried, so only the engine can say it does not hold it. `sending`: on
   * its way now. `absent`: sent, or dropped.
   */
  const cancel = (key: K, id: string): "queued" | "attempted" | "sending" | "absent" => {
    if (inFlight.has(id)) return "sending";
    const box = outboxes.get(key);
    const before = box?.items.length ?? 0;
    if (box !== undefined) box.items = box.items.filter((item) => item.id !== id);
    if ((box?.items.length ?? 0) === before) return "absent";
    return attempted.has(id) ? "attempted" : "queued";
  };

  const enqueue = Effect.fn("NukoMemory.outbox")(function* (key: K, items: ReadonlyArray<T>) {
    let outbox = outboxes.get(key);
    if (outbox === undefined) {
      outbox = { items: [], sending: false, retrying: false };
      outboxes.set(key, outbox);
    }
    for (const item of items) {
      if (accepted.has(item.id) || outbox.items.some(({ id }) => id === item.id)) continue;
      outbox.items.push(item);
    }
    const overflow = outbox.items.length - options.limit;
    if (overflow > 0) {
      outbox.items.splice(0, overflow);
      yield* Effect.logWarning(`${options.engine} is behind; dropped ${overflow} oldest items.`);
    }
    yield* drain(key, outbox);
  });
  /** What is still waiting to reach the engine under `key`, including what is being sent. */
  const pending = (key: K): ReadonlyArray<T> => {
    const queued = outboxes.get(key)?.items ?? [];
    // A full outbox can drop an item while its send is still running.
    const sending = [...inFlight.values()].flatMap((entry) =>
      entry.key === key && !queued.includes(entry.item) ? [entry.item] : [],
    );
    return [...queued, ...sending];
  };
  return Object.assign(enqueue, { cancel, pending });
}
