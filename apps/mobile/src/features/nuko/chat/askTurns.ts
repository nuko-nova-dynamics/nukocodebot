export function askTurns<T>(
  waiting: ReadonlyArray<T>,
  skipped: ReadonlyArray<string>,
  keyOf: (item: T) => string,
): { readonly fresh: ReadonlyArray<T>; readonly order: ReadonlyArray<T> } {
  const turn = (item: T) => skipped.indexOf(keyOf(item));
  const fresh = waiting.filter((item) => turn(item) < 0);
  const later = waiting.filter((item) => turn(item) >= 0).sort((a, b) => turn(a) - turn(b));
  return { fresh, order: [...fresh, ...later] };
}

export const askLater = (skipped: ReadonlyArray<string>, key: string): ReadonlyArray<string> => [
  ...skipped.filter((other) => other !== key),
  key,
];

export const askStartingWith = <T>(
  waiting: ReadonlyArray<T>,
  start: string | null,
  keyOf: (item: T) => string,
): ReadonlyArray<T> => [
  ...waiting.filter((item) => keyOf(item) === start),
  ...waiting.filter((item) => keyOf(item) !== start),
];
