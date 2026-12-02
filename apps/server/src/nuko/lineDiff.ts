/** The non-blank lines of a text. */
export const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "");

// Above this many line pairs the table would take hundreds of MiB, so lines are matched by count.
const MAX_TABLE_CELLS = 1_000_000;

/** Each side's lines the other lacks, counting repeats, in order. No common-order matching. */
export const countDiff = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
  const without = (from: ReadonlyArray<string>, other: ReadonlyArray<string>) => {
    const left = new Map<string, number>();
    for (const line of other) left.set(line, (left.get(line) ?? 0) + 1);
    return from.filter((line) => {
      const count = left.get(line) ?? 0;
      if (count === 0) return true;
      left.set(line, count - 1);
      return false;
    });
  };
  return { removed: without(before, after), added: without(after, before) };
};

/**
 * Lines of `before` not in `after` and the reverse, in order, by longest common subsequence. Very
 * long texts fall back to matching lines by count, so the cost stays bounded.
 */
export const lineDiff = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
  if ((before.length + 1) * (after.length + 1) > MAX_TABLE_CELLS) return countDiff(before, after);
  const common = before.map(() => Array.from({ length: after.length + 1 }, () => 0));
  common.push(Array.from({ length: after.length + 1 }, () => 0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      common[i]![j] =
        before[i] === after[j]
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const removed: Array<string> = [];
  const added: Array<string> = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      i += 1;
      j += 1;
    } else if (
      j >= after.length ||
      (i < before.length && common[i + 1]![j]! >= common[i]![j + 1]!)
    ) {
      removed.push(before[i]!);
      i += 1;
    } else {
      added.push(after[j]!);
      j += 1;
    }
  }
  return { removed, added };
};
