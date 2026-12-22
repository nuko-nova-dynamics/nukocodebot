import { expect, it } from "vite-plus/test";

import { askLater, askStays, askTurns } from "./askTurns";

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

it("keeps the card on the screen when something else comes in", () => {
  const shown = { key: "question", questionId: "question" };
  const none = () => undefined;
  expect(askStays(["approval", "question"], shown, keyOf, none)).toBe("question");
  expect(askStays(["approval"], shown, keyOf, none)).toBeUndefined();
});

it("puts a draft's new version where the old one stood", () => {
  const shown = { key: "old", questionId: "old" };
  const replaced = (item: string) => (item === "new" ? "old" : undefined);
  expect(askStays(["approval", "other", "new"], shown, keyOf, replaced)).toBe("new");
});
