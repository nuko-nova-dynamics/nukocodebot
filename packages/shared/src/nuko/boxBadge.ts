/** The badge's dollars: two decimals, and "<$0.01" for a cost too small to show as cents. */
export const nukoBoxUsd = (value: number) =>
  value > 0 && value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;

/** A box's memory in whole GiB, as the badge's details say it. */
export const nukoBoxMemoryGib = (memMib: number) => Math.round(memMib / 1024);
