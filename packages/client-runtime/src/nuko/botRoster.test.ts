import { describe, expect, it } from "vite-plus/test";

import {
  nukoArrangeRoster,
  nukoCreateSection,
  nukoDeleteSection,
  nukoEmptySidebarLayout,
  nukoMoveBot,
  nukoMoveSection,
  nukoNewestSidebarLayout,
  nukoSetBotHidden,
} from "./botRoster.ts";

interface Bot {
  readonly key: string;
  readonly pinned?: boolean;
}

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T11:00:00.000Z";

const arrange = (
  tree: ReadonlyArray<{ bot: Bot; depth: number }>,
  layout: ReturnType<typeof nukoEmptySidebarLayout> | null,
) =>
  nukoArrangeRoster({
    tree,
    layout,
    keyOf: (bot) => bot.key,
    isPinned: (bot) => bot.pinned === true,
    sortPinned: (bots) => bots,
  });

const keys = (entries: ReadonlyArray<{ key: string }>) => entries.map((entry) => entry.key);
const toSection = (key: string) =>
  ({ key, to: { kind: "section", id: "s" }, index: 0, shown: [] }) as const;

describe("nukoArrangeRoster", () => {
  const chief = { key: "e:chief" };
  const scout = { key: "e:scout" };
  const ledger = { key: "e:ledger" };
  const tree = [
    { bot: chief, depth: 0 },
    { bot: scout, depth: 1 },
    { bot: ledger, depth: 1 },
  ];

  it("shows each Bot once: pinned first, then sections, then the rest, hidden apart", () => {
    let layout = nukoCreateSection(nukoEmptySidebarLayout(T0), { id: "s", name: "Work" }, T0);
    layout = nukoMoveBot(layout, toSection(scout.key), T0);
    layout = nukoSetBotHidden(layout, ledger.key, true, T0);
    const roster = arrange(
      [{ bot: { ...chief, pinned: true }, depth: 0 }, ...tree.slice(1)],
      layout,
    );
    expect(keys(roster.pinned)).toEqual([chief.key]);
    expect(keys(roster.sections[0]!.entries)).toEqual([scout.key]);
    expect(roster.unassigned).toEqual([]);
    expect(keys(roster.hidden)).toEqual([ledger.key]);
  });

  it("keeps the reporting indent until Julio orders the list, and never under a stranger", () => {
    expect(arrange(tree, null).unassigned.map((entry) => entry.depth)).toEqual([0, 1, 1]);
    const pinnedChief = [{ bot: { ...chief, pinned: true }, depth: 0 }, ...tree.slice(1)];
    expect(arrange(pinnedChief, null).unassigned.map((entry) => entry.depth)).toEqual([0, 0]);
    const ordered = nukoMoveBot(
      nukoEmptySidebarLayout(T0),
      {
        key: ledger.key,
        to: { kind: "unassigned" },
        index: 0,
        shown: keys(tree.map((e) => e.bot)),
      },
      T1,
    );
    const roster = arrange(tree, ordered);
    expect(keys(roster.unassigned)).toEqual([ledger.key, chief.key, scout.key]);
    expect(roster.unassigned.map((entry) => entry.depth)).toEqual([0, 0, 0]);
  });

  it("moves a Bot whose manager sits elsewhere after its old tree, not between its manager's reports", () => {
    const egg = { key: "e:egg" };
    const deep = [
      { bot: chief, depth: 0 },
      { bot: { ...scout, pinned: true }, depth: 1 },
      { bot: egg, depth: 2 },
      { bot: ledger, depth: 1 },
    ];
    const roster = arrange(deep, null);
    expect(roster.unassigned.map((entry) => [entry.key, entry.depth])).toEqual([
      [chief.key, 0],
      [ledger.key, 1],
      [egg.key, 0],
    ]);
  });

  it("returns a deleted section's Bots to the list", () => {
    let layout = nukoCreateSection(nukoEmptySidebarLayout(T0), { id: "s", name: "Work" }, T0);
    layout = nukoMoveBot(layout, toSection(scout.key), T0);
    layout = nukoDeleteSection(layout, "s", T1);
    expect(keys(arrange(tree, layout).unassigned)).toEqual([chief.key, scout.key, ledger.key]);
  });
});

describe("nukoMoveBot", () => {
  it("places a Bot before the one shown at the index and keeps Bots this client cannot see", () => {
    let layout = nukoCreateSection(nukoEmptySidebarLayout(T0), { id: "s", name: "Work" }, T0);
    layout = { ...layout, sections: [{ ...layout.sections[0]!, bots: ["e:a", "other:x", "e:b"] }] };
    const moved = nukoMoveBot(
      layout,
      { key: "e:c", to: { kind: "section", id: "s" }, index: 1, shown: ["e:a", "e:b"] },
      T1,
    );
    expect(moved.sections[0]!.bots).toEqual(["e:a", "other:x", "e:c", "e:b"]);
    expect(moved.updatedAt).toBe(T1);
  });
});

describe("nukoMoveSection", () => {
  it("swaps a section with its neighbour and leaves the ends alone", () => {
    let layout = nukoEmptySidebarLayout(T0);
    for (const id of ["a", "b", "c"]) layout = nukoCreateSection(layout, { id, name: id }, T0);
    const order = (next: typeof layout) => next.sections.map((section) => section.id);
    const down = nukoMoveSection(layout, "a", 1, T1);
    expect(order(down)).toEqual(["b", "a", "c"]);
    expect(down.updatedAt).toBe(T1);
    expect(order(nukoMoveSection(layout, "c", -1, T1))).toEqual(["a", "c", "b"]);
    expect(nukoMoveSection(layout, "a", -1, T1)).toBe(layout);
    expect(nukoMoveSection(layout, "c", 1, T1)).toBe(layout);
  });
});

describe("nukoNewestSidebarLayout", () => {
  it("shows the latest edit of the copies the servers keep", () => {
    const older = nukoEmptySidebarLayout(T0);
    const newer = nukoEmptySidebarLayout(T1);
    expect(nukoNewestSidebarLayout([older, null, newer])).toBe(newer);
    expect(nukoNewestSidebarLayout([null, undefined])).toBeNull();
  });

  it("picks the same copy in any order when two devices saved at the same moment", () => {
    const mine = nukoCreateSection(nukoEmptySidebarLayout(T1), { id: "a", name: "Mine" }, T1);
    const theirs = nukoCreateSection(nukoEmptySidebarLayout(T1), { id: "b", name: "Theirs" }, T1);
    expect(nukoNewestSidebarLayout([mine, theirs])).toBe(nukoNewestSidebarLayout([theirs, mine]));
  });
});
