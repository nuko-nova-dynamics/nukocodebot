import * as Effect from "effect/Effect";

export const shorten = Effect.fnUntraced(function* <A, E, R>(
  steps: ReadonlyArray<A>,
  stillFails: (fewer: ReadonlyArray<A>) => Effect.Effect<boolean, E, R>,
) {
  let shortest = steps;
  let size = Math.ceil(steps.length / 2);
  while (size >= 1) {
    let removedAny = false;
    for (let from = 0; from < shortest.length;) {
      const fewer = shortest.toSpliced(from, size);
      if (yield* stillFails(fewer)) {
        shortest = fewer;
        removedAny = true;
      } else from += size;
    }
    if (size > 1) size = Math.floor(size / 2);
    else if (!removedAny) break;
  }
  return shortest;
});
