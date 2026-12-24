import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";

const WRITE_CALLBACK = Symbol.for("@effect/platform-node-shared/NodeSink/writeCallback");

export interface AcknowledgedWrite<E> {
  readonly key: string;
  readonly line: string;
  readonly onTaken: () => void;
  readonly written: Deferred.Deferred<void, E>;
  state: "queued" | "taken" | "cancelled";
}

export interface AcknowledgedWriteErrors<E> {
  readonly writeFailed: (cause: unknown) => E;
  readonly timedOut: () => E;
  readonly conflicting: () => E;
}

export const makeAcknowledgedWrites = <E>(
  timeout: Duration.Input,
  errors: AcknowledgedWriteErrors<E>,
) => {
  const writes = new Map<string, AcknowledgedWrite<E>>();
  const forget = (write: AcknowledgedWrite<E>) => {
    if (writes.get(write.key) === write) writes.delete(write.key);
  };

  const send = Effect.fnUntraced(function* (
    key: string,
    line: string,
    onTaken: () => void,
    enqueue: (write: AcknowledgedWrite<E>) => Effect.Effect<void, E>,
  ) {
    const existing = writes.get(key);
    if (existing !== undefined && existing.line !== line)
      return yield* Effect.fail(errors.conflicting());
    const write = existing ?? {
      key,
      line,
      onTaken,
      written: Deferred.makeUnsafe<void, E>(),
      state: "queued" as const,
    };
    if (existing === undefined) {
      writes.set(key, write);
      yield* enqueue(write).pipe(Effect.tapError(() => Effect.sync(() => forget(write))));
    }
    yield* Deferred.await(write.written).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.suspend(() => {
            if (write.state === "queued") {
              write.state = "cancelled";
              forget(write);
            }
            return Effect.fail(errors.timedOut());
          }),
      }),
    );
    forget(write);
  });

  const toStream = (write: AcknowledgedWrite<E>): Stream.Stream<Uint8Array> => {
    if (write.state === "cancelled") return Stream.empty;
    write.state = "taken";
    write.onTaken();
    const bytes = new TextEncoder().encode(write.line);
    let observed = false;
    const settle = (error: unknown) => {
      if (error !== undefined) forget(write);
      Deferred.doneUnsafe(
        write.written,
        error === undefined ? Exit.void : Exit.fail(errors.writeFailed(error)),
      );
    };
    Object.defineProperty(bytes, WRITE_CALLBACK, {
      configurable: true,
      value: () => {
        observed = true;
        return settle;
      },
    });
    return Stream.make(bytes).pipe(
      Stream.concat(
        Stream.fromEffect(Effect.sync(() => observed || settle(undefined))).pipe(Stream.drain),
      ),
    );
  };

  const failAll = (error: E) =>
    Effect.sync(() => {
      for (const write of writes.values()) Deferred.doneUnsafe(write.written, Exit.fail(error));
      writes.clear();
    });

  return { send, toStream, failAll };
};
