import type { NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";
import { describe, expect, it } from "vite-plus/test";

import { nukoCreateSection, nukoDeleteSection, nukoEmptySidebarLayout } from "./botRoster.ts";
import {
  nukoArrangeTeams,
  nukoHomeOf,
  nukoLiftChiefReports,
  nukoMoveTeam,
  type NukoTeam,
  nukoTeams,
} from "./botTeams.ts";

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T11:00:00.000Z";

const TREE = [
  { bot: "scout", depth: 0 },
  { bot: "egg", depth: 1 },
  { bot: "yolk", depth: 2 },
  { bot: "fern", depth: 1 },
  { bot: "ledger", depth: 0 },
  { bot: "abacus", depth: 1 },
  { bot: "piper", depth: 0 },
];
const EVERY_BOT_BY_HAND = ["piper", "fern", "ledger", "yolk", "egg", "abacus", "scout"];

const saved = (change: Partial<NukoSidebarLayout> = {}): NukoSidebarLayout => ({
  ...nukoEmptySidebarLayout(T0),
  unassigned: EVERY_BOT_BY_HAND,
  ...change,
});
const arrange = (layout: NukoSidebarLayout | null, pinned: ReadonlyArray<string> = []) =>
  nukoArrangeTeams({
    tree: TREE,
    layout,
    keyOf: (bot) => bot,
    isPinned: (bot) => pinned.includes(bot),
    sortPinned: (bots) => bots,
  });
const draw = (teams: ReadonlyArray<NukoTeam<string>>, indent = ""): ReadonlyArray<string> =>
  teams.flatMap(({ entry, awayFrom, reports }) => [
    `${indent}${entry.bot}${awayFrom === null ? "" : ` (${awayFrom})`}`,
    ...draw(reports, `${indent}- `),
  ]);
const nothing: ReadonlySet<string> = new Set();
const list = (
  entries: Parameters<typeof nukoTeams<string>>[0],
  view: Partial<Parameters<typeof nukoTeams<string>>[1]> = {},
) => draw(nukoTeams(entries, { folded: nothing, speaking: nothing, ...view }));
const group = { kind: "section", id: "home" } as const;
const ungrouped = { kind: "unassigned" } as const;

describe("nukoArrangeTeams", () => {
  it("keeps each Bot under its manager, with and without an order made by hand", () => {
    expect(list(arrange(null).unassigned)).toEqual([
      "scout",
      "- egg",
      "- - yolk",
      "- fern",
      "ledger",
      "- abacus",
      "piper",
    ]);
    expect(list(arrange(saved()).unassigned)).toEqual([
      "piper",
      "ledger",
      "- abacus",
      "scout",
      "- fern",
      "- egg",
      "- - yolk",
    ]);
  });

  it("lifts the Bots under the chief to the first level", () => {
    const lifted = nukoLiftChiefReports(
      [
        { bot: "chief", depth: 0 },
        { bot: "scout", depth: 1 },
        { bot: "egg", depth: 2 },
        { bot: "elsewhere", depth: 0 },
        { bot: "helper", depth: 1 },
      ],
      (bot) => bot === "chief",
    );
    expect(lifted.map(({ depth }) => depth)).toEqual([0, 0, 1, 0, 1]);
  });

  it("takes the team of a pinned manager along, and names the manager of a Bot pinned alone", () => {
    const manager = arrange(saved(), ["scout"]);
    expect(list(manager.pinned)).toEqual(["scout", "- fern", "- egg", "- - yolk"]);
    expect(list(manager.unassigned)).toEqual(["piper", "ledger", "- abacus"]);

    const alone = arrange(saved(), ["egg"]);
    expect(list(alone.pinned)).toEqual(["egg (scout)", "- yolk"]);
    expect(list(alone.unassigned)).toEqual(["piper", "ledger", "- abacus", "scout", "- fern"]);
  });

  it("shows the team of a hidden manager and says whose it is", () => {
    const roster = arrange(saved({ hidden: ["scout"] }));
    expect(list(roster.unassigned)).toEqual([
      "piper",
      "fern (scout)",
      "ledger",
      "- abacus",
      "egg (scout)",
      "- yolk",
    ]);
    expect(list(roster.hidden)).toEqual(["scout"]);
  });
});

describe("nukoMoveTeam", () => {
  const move = (
    layout: NukoSidebarLayout,
    to: Parameters<typeof nukoMoveTeam>[2],
    pinned: ReadonlyArray<string> = [],
  ) => nukoMoveTeam(layout, arrange(layout, pinned), to, T1);

  it("reorders Bots with the same manager and leaves the other Bots where they are", () => {
    const moved = move(saved(), {
      key: "egg",
      to: ungrouped,
      beside: { key: "fern", side: "before" },
    });
    expect(list(arrange(moved).unassigned)).toEqual([
      "piper",
      "ledger",
      "- abacus",
      "scout",
      "- egg",
      "- - yolk",
      "- fern",
    ]);
    const back = move(moved, {
      key: "egg",
      to: ungrouped,
      beside: { key: "fern", side: "after" },
    });
    expect(list(arrange(back).unassigned)).toEqual(list(arrange(saved()).unassigned));
  });

  it("reorders the team of a pinned manager", () => {
    const moved = move(
      nukoEmptySidebarLayout(T0),
      { key: "fern", to: ungrouped, beside: { key: "egg", side: "before" } },
      ["scout"],
    );
    expect(list(arrange(moved, ["scout"]).pinned)).toEqual([
      "scout",
      "- fern",
      "- egg",
      "- - yolk",
    ]);
  });

  it("takes the whole team with a manager, in the list and into a group and out of it", () => {
    const first = move(saved(), {
      key: "scout",
      to: ungrouped,
      beside: { key: "piper", side: "before" },
    });
    expect(list(arrange(first).unassigned)[0]).toBe("scout");
    expect(list(arrange(first).unassigned)[4]).toBe("piper");

    const made = nukoCreateSection(saved(), { id: "home", name: "Home" }, T0);
    const grouped = move(made, { key: "scout", to: group, beside: null });
    expect(grouped.sections[0]!.bots.toSorted()).toEqual(["egg", "fern", "scout", "yolk"]);
    expect(list(arrange(grouped).sections[0]!.entries)).toEqual([
      "scout",
      "- fern",
      "- egg",
      "- - yolk",
    ]);
    expect(list(arrange(grouped).unassigned)).toEqual(["piper", "ledger", "- abacus"]);

    const out = move(grouped, { key: "scout", to: ungrouped, beside: null });
    expect(out.sections[0]!.bots).toEqual([]);
    expect(list(arrange(out).unassigned)).toEqual(list(arrange(saved()).unassigned));
    expect(list(arrange(nukoDeleteSection(grouped, "home", T1)).unassigned)).toContain("- egg");
  });

  it("leaves a Bot placed elsewhere by hand when its manager moves, and says whose it is", () => {
    const made = nukoCreateSection(
      nukoCreateSection(saved(), { id: "home", name: "Home" }, T0),
      { id: "money", name: "Money" },
      T0,
    );
    const placed = move(made, { key: "egg", to: { kind: "section", id: "money" }, beside: null });
    const roster = arrange(move(placed, { key: "scout", to: group, beside: null }));
    expect(list(roster.sections[0]!.entries)).toEqual(["scout", "- fern"]);
    expect(list(roster.sections[1]!.entries)).toEqual(["egg (scout)", "- yolk"]);
  });

  it("keeps the order of a team when one of it is pinned or hidden while its manager moves", () => {
    const to = { key: "scout", to: ungrouped, beside: { key: "piper", side: "before" } } as const;
    const team = ["scout", "- fern", "- egg", "- - yolk"];
    expect(list(arrange(move(saved(), to, ["egg"])).unassigned).slice(0, 4)).toEqual(team);
    const hidden = move(saved({ hidden: ["fern"] }), to);
    expect(list(arrange({ ...hidden, hidden: [] }).unassigned).slice(0, 4)).toEqual(team);
  });

  it("moves a new Bot out of the group it is in because its manager is", () => {
    const layout = saved({
      sections: [{ id: "home", name: "Home", bots: ["scout", "fern"] }],
      unassigned: ["piper", "ledger", "abacus"],
    });
    expect(nukoHomeOf(arrange(layout), "egg")).toBe("home");
    const moved = arrange(move(layout, { key: "egg", to: ungrouped, beside: null }));
    expect(nukoHomeOf(moved, "egg")).toBeNull();
    expect(list(moved.sections[0]!.entries)).toEqual(["scout", "- fern"]);
    expect(list(moved.unassigned)).toContain("egg (scout)");
  });

  it("keeps the place of Bots this device does not see", () => {
    const layout = saved({
      sections: [{ id: "home", name: "Home", bots: ["piper", "other:bot", "ledger", "abacus"] }],
      unassigned: ["scout", "egg", "yolk", "fern"],
    });
    const moved = move(layout, {
      key: "scout",
      to: group,
      beside: { key: "ledger", side: "before" },
    });
    expect(moved.sections[0]!.bots.slice(0, 3)).toEqual(["piper", "other:bot", "scout"]);
  });
});

describe("nukoTeams", () => {
  it("tucks a folded team away but keeps showing the Bot in it that needs the owner", () => {
    const { unassigned } = arrange(saved());
    const folded = new Set(["scout"]);
    const teams = nukoTeams(unassigned, { folded, speaking: nothing });
    expect(draw(teams)).toEqual(["piper", "ledger", "- abacus", "scout"]);
    expect(teams.at(-1)).toMatchObject({ folded: true, tucked: ["fern", "egg", "yolk"] });
    expect(list(unassigned, { folded, speaking: new Set(["yolk"]) })).toEqual([
      "piper",
      "ledger",
      "- abacus",
      "scout",
      "- yolk (egg)",
    ]);
  });

  it("shows only the Bots that need the owner in a folded group", () => {
    const { unassigned } = arrange(saved());
    expect(list(unassigned, { closed: true, speaking: new Set(["egg", "piper"]) })).toEqual([
      "piper",
      "egg (scout)",
    ]);
  });
});
