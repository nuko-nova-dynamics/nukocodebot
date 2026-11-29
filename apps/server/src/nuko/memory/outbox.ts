import * as Effect from "effect/Effect";

const ACCEPTED_LIMIT = 2_000;
const RETRY_AFTER = "30 seconds";

/**
 * One ordered outbox per key. A call adds its items and, unless a send is already running for that
 * key, sends the outbox in order, `batchSize` at a time. Items leave it only once `send` succeeds.
 * After a failure the outbox tries again every 30 seconds until it is empty, so an outage delays
 * items but does not strand them; a full outbox drops its oldest items. The outbox lives in memory.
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
          const sent = yield* Effect.result(options.send(key, batch));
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

  return Effect.fn("NukoMemory.outbox")(function* (key: K, items: ReadonlyArray<T>) {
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
}
