const pad = (value: number) => String(value).padStart(2, "0");

/** The local calendar day of `ms` as `YYYY-MM-DD`. */
export function nukoLocalDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Milliseconds from `ms` until the next local midnight. */
export function nukoMsUntilNextDay(ms: number): number {
  const date = new Date(ms);
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  return next.getTime() - ms;
}
