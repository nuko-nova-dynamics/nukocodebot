import { describe, expect, it } from "vite-plus/test";

import {
  nukoArrangeRoster,
  nukoCreateSection,
  nukoDeleteSection,
  nukoEmptySidebarLayout,
  nukoMoveBot,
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
    keyOf: (b) => b.key,
    isPinned: (b) => b.pinned === true,
    sortPinned: (b) => b,
  });
const keys = (entries: ReadonlyArray<{ key: string }>) => entries.map((e) => e.key);
const toSection = (key: string) =>
  ({ key, to: { kind: "section", id: "s" }, index: 0, shown: [] }) as const;

describe("nukoArrangeRoster & layout edits", () => {
  const chief = { key: "e:chief" };
  const scout = { key: "e:scout" };
  const ledger = { key: "e:ledger" };
  const tree = [
    { bot: chief, depth: 0 },
    { bot: scout, depth: 1 },
    { bot: ledger, depth: 1 },
  ];

  it("partitions pinned, sectioned, unassigned, and hidden Bots and returns deleted-section Bots", () => {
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

    const restored = nukoDeleteSection(
      nukoMoveBot(
        nukoCreateSection(nukoEmptySidebarLayout(T0), { id: "s", name: "Work" }, T0),
        toSection(scout.key),
        T0,
      ),
      "s",
      T1,
    );
    expect(keys(arrange(tree, restored).unassigned)).toEqual([chief.key, scout.key, ledger.key]);
  });

  it("handles reporting indent, detached subtrees, and custom ordering", () => {
    expect(arrange(tree, null).unassigned.map((e) => e.depth)).toEqual([0, 1, 1]);
    const pinnedChief = [{ bot: { ...chief, pinned: true }, depth: 0 }, ...tree.slice(1)];
    expect(arrange(pinnedChief, null).unassigned.map((e) => e.depth)).toEqual([0, 0]);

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
    expect(roster.unassigned.map((e) => e.depth)).toEqual([0, 0, 0]);

    const deep = [
      { bot: chief, depth: 0 },
      { bot: { ...scout, pinned: true }, depth: 1 },
      { bot: { key: "e:egg" }, depth: 2 },
      { bot: ledger, depth: 1 },
    ];
    expect(arrange(deep, null).unassigned.map((e) => [e.key, e.depth])).toEqual([
      [chief.key, 0],
      [ledger.key, 1],
      ["e:egg", 0],
    ]);
  });

  it("preserves unseen Bots on nukoMoveBot and resolves ties deterministically in nukoNewestSidebarLayout", () => {
    let layout = nukoCreateSection(nukoEmptySidebarLayout(T0), { id: "s", name: "Work" }, T0);
    layout = { ...layout, sections: [{ ...layout.sections[0]!, bots: ["e:a", "other:x", "e:b"] }] };
    const moved = nukoMoveBot(
      layout,
      { key: "e:c", to: { kind: "section", id: "s" }, index: 1, shown: ["e:a", "e:b"] },
      T1,
    );
    expect(moved.sections[0]!.bots).toEqual(["e:a", "other:x", "e:c", "e:b"]);
    expect(moved.updatedAt).toBe(T1);

    const older = nukoEmptySidebarLayout(T0);
    const newer = nukoEmptySidebarLayout(T1);
    expect(nukoNewestSidebarLayout([older, null, newer])).toBe(newer);
    expect(nukoNewestSidebarLayout([null, undefined])).toBeNull();
    const mine = nukoCreateSection(nukoEmptySidebarLayout(T1), { id: "a", name: "Mine" }, T1);
    const theirs = nukoCreateSection(nukoEmptySidebarLayout(T1), { id: "b", name: "Theirs" }, T1);
    expect(nukoNewestSidebarLayout([mine, theirs])).toBe(nukoNewestSidebarLayout([theirs, mine]));
  });
});
