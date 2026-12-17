import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

const WRITE_CALLBACK = Symbol.for("@effect/platform-node-shared/NodeSink/writeCallback");

export const acknowledgedWrite = (
  bytes: Uint8Array,
  settle: (error: unknown) => void,
): Stream.Stream<Uint8Array> => {
  let observed = false;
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
