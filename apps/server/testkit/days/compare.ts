import type { Failure } from "./judge.ts";

export interface SavedDay {
  readonly seed: number;
  readonly days: string;
  readonly unplayed?: string;
  readonly found: ReadonlyArray<Pick<Failure, "check" | "way">>;
}

/** Files from before a day had a kind only say whether it had stops. */
const withItsKind = (line: unknown): unknown => {
  const { days, stops, ...day } = (line ?? {}) as { days?: unknown; stops?: unknown };
  return days === undefined && typeof stops === "boolean"
    ? { ...day, days: stops ? "stops" : "normal" }
    : line;
};

const isSavedDay = (line: unknown): line is SavedDay => {
  const { days, found, seed, unplayed } = (line ?? {}) as Partial<SavedDay>;
  return (
    Number.isSafeInteger(seed) &&
    typeof days === "string" &&
    (unplayed === undefined || typeof unplayed === "string") &&
    Array.isArray(found) &&
    found.every((failure) => typeof failure?.check === "string" && typeof failure.way === "string")
  );
};

/** Undefined when a line is not a saved day. */
export const savedDaysIn = (text: string): ReadonlyArray<SavedDay> | undefined => {
  try {
    const lines: ReadonlyArray<unknown> = text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => withItsKind(JSON.parse(line)));
    return lines.every(isSavedDay) ? lines : undefined;
  } catch {
    return undefined;
  }
};

export const whyNotComparable = (files: ReadonlyArray<ReadonlyArray<SavedDay>>) => {
  for (const days of files) {
    if (days.length === 0) return "a file has no days";
    if (new Set(days.map(({ seed }) => seed)).size < days.length) return "a seed is saved twice";
  }
  return new Set(files.flat().map(({ days }) => days)).size > 1
    ? "the days are of different kinds"
    : undefined;
};

export const compareDays = (before: ReadonlyArray<SavedDay>, after: ReadonlyArray<SavedDay>) => {
  const played = new Map(
    before.filter(({ unplayed }) => unplayed === undefined).map((day) => [day.seed, day]),
  );
  const both = after.flatMap((now) => {
    const earlier = played.get(now.seed);
    return earlier === undefined || now.unplayed !== undefined ? [] : [{ now, earlier }];
  });
  const onlyIn = (day: SavedDay, other: SavedDay) =>
    day.found.filter(
      ({ check, way }) =>
        !other.found.some((failure) => failure.check === check && failure.way === way),
    );
  const compared = new Set(both.map(({ now }) => now.seed));
  const seeds = new Set([...before, ...after].map(({ seed }) => seed));
  return {
    compared: compared.size,
    notCompared: [...seeds].filter((seed) => !compared.has(seed)),
    newlyFailing: both
      .map(({ now, earlier }) => ({ seed: now.seed, found: onlyIn(now, earlier) }))
      .filter(({ found }) => found.length > 0),
    noLongerFailing: both
      .filter(({ now, earlier }) => earlier.found.length > 0 && now.found.length === 0)
      .map(({ now }) => now.seed),
  };
};
