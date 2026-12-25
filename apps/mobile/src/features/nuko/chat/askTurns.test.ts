import { expect, it } from "vite-plus/test";

import { askLater, askStartingWith, askTurns } from "./askTurns";

const keyOf = (item: string) => item;

it("goes around everything that waits, in order, each time it is left for later", () => {
  let skipped: ReadonlyArray<string> = [];
  const shown = Array.from({ length: 7 }, () => {
    const open = askTurns(["A", "B", "C"], skipped, keyOf).order[0]!;
    skipped = askLater(skipped, open);
    return open;
  });
  expect(shown).toEqual(["A", "B", "C", "A", "B", "C", "A"]);
});

it("shows what is new before what was left for later", () => {
  expect(askTurns(["A", "B", "new"], ["A", "B"], keyOf).order).toEqual(["new", "A", "B"]);
});

it("starts with the request the Bot's row showed, and keeps the others in order", () => {
  expect(askStartingWith(["A", "B", "C"], "B", keyOf)).toEqual(["B", "A", "C"]);
  expect(askStartingWith(["A", "C"], "B", keyOf)).toEqual(["A", "C"]);
});
