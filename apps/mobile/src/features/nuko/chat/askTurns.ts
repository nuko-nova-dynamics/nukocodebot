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

export interface AskShown {
  readonly key: string;
  readonly questionId: string | undefined;
}

export function askStays<T>(
  waiting: ReadonlyArray<T>,
  shown: AskShown | null,
  keyOf: (item: T) => string,
  replacedBy: (item: T) => string | undefined,
): T | undefined {
  if (shown === null) return undefined;
  const same = waiting.find((item) => keyOf(item) === shown.key);
  if (same !== undefined || shown.questionId === undefined) return same;
  return waiting.find((item) => replacedBy(item) === shown.questionId);
}
