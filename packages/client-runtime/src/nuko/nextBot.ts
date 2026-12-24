export function nukoNextWaiting(input: {
  readonly order: ReadonlyArray<string>;
  readonly waiting: ReadonlySet<string>;
  readonly here: string;
}): string | null {
  const order = [...new Set([...input.order, ...input.waiting])];
  const start = order.indexOf(input.here);
  const after = [...order.slice(start + 1), ...order.slice(0, Math.max(start, 0))];
  return after.find((key) => key !== input.here && input.waiting.has(key)) ?? null;
}

export function nukoHeldOffer(input: {
  readonly held: string | null;
  readonly next: string | null;
  readonly waiting: ReadonlySet<string>;
  readonly pointing: boolean;
}): string | null {
  const { held, next, waiting, pointing } = input;
  return held !== null && (pointing || waiting.has(held)) ? held : next;
}
