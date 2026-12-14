const SECOND = 1_000;
export const LINKED_RETRY_LIMIT_MS = 24 * 60 * 60 * SECOND;

export const nextReadRetry = (now: number, previous?: { since: number; delay: number }) => ({
  since: previous?.since ?? now,
  delay: Math.min(previous === undefined ? 5 * SECOND : previous.delay * 2, 300 * SECOND),
});
