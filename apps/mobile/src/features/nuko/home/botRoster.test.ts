import { nukoEmptySidebarLayout } from "@t3tools/client-runtime/nuko/bot-roster";
import { nukoTeams } from "@t3tools/client-runtime/nuko/bot-teams";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../../test-fixtures";
import { buildHomeBots, type HomeBotRow } from "../../bots/homeBots";
import {
  nukoLayoutStamp,
  nukoMoveTeamToGroup,
  nukoPhoneTeams,
  nukoShownLayout,
  nukoTeamLines,
} from "./botRoster";

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T11:00:00.000Z";

const layoutAt = (updatedAt: string) => nukoEmptySidebarLayout(updatedAt);

describe("nukoShownLayout", () => {
  it("shows this phone's edit until a server holds one as new or newer", () => {
    const server = layoutAt(T0);
    const local = layoutAt(T1);
    expect(nukoShownLayout(server, local)).toBe(local);
    expect(nukoShownLayout(null, local)).toBe(local);
    const echo = layoutAt(T1);
    expect(nukoShownLayout(echo, local)).toBe(echo);
    expect(nukoShownLayout(server, null)).toBe(server);
  });
});

describe("nukoLayoutStamp", () => {
  it("stamps after a layout made on a clock ahead of this one", () => {
    expect(nukoLayoutStamp(new Date(T0), layoutAt(T1))).toBe("2026-12-01T11:00:00.001Z");
    expect(nukoLayoutStamp(new Date(T1), layoutAt(T0))).toBe(T1);
    expect(nukoLayoutStamp(new Date(T0), null)).toBe(T0);
  });
});

describe("nukoPhoneTeams", () => {
  const environmentId = EnvironmentId.make("local");
  const bot = (id: string, botConfig: Record<string, unknown> = {}) =>
    makeThreadShellFixture({
      environmentId,
      id: ThreadId.make(id),
      title: id,
      botConfig: { enabled: true, muteChildren: false, ...botConfig },
    });
  const { rows } = buildHomeBots({
    threads: [
      bot("captain", { chief: true }),
      bot("scout", { reportsTo: "captain" }),
      bot("egg", { reportsTo: "scout" }),
      bot("yolk", { reportsTo: "egg" }),
      bot("fern", { reportsTo: "scout" }),
      bot("piper", { reportsTo: "captain" }),
    ],
    environmentId: null,
    searching: false,
  });
  const keyOf = (id: string) => rows.find((row) => row.bot.id === id)!.key;
  const byHand = {
    ...layoutAt(T0),
    unassigned: ["piper", "fern", "yolk", "egg", "captain", "scout"].map(keyOf),
  };
  const arrange = (layout: NukoSidebarLayout, pinned: ReadonlyArray<string> = []) =>
    nukoPhoneTeams({
      tree: rows.map((row) => ({ bot: row, depth: row.nuko?.depth ?? 0 })),
      layout,
      keyOf: (row) => row.key,
      isChief: (row) => row.bot.botConfig?.chief === true,
      isPinned: (row) => pinned.includes(row.bot.id),
      sortPinned: (bots) => bots,
    });
  const nobody: ReadonlySet<string> = new Set();
  const lines = (
    entries: Parameters<typeof nukoTeams<HomeBotRow>>[0],
    folded = nobody,
    speaking = nobody,
  ) =>
    nukoTeamLines(nukoTeams(entries, { folded, speaking })).map(
      ({ team, depth, passing, last }) => [team.entry.bot.bot.id, depth, passing, last],
    );

  it("leads with the chief and hangs each Bot under its manager in the order made by hand", () => {
    const { lead, teams } = arrange(byHand);
    expect(lead?.bot.id).toBe("captain");
    expect(lines(teams.unassigned)).toEqual([
      ["piper", 0, [], false],
      ["scout", 0, [], true],
      ["fern", 1, [], false],
      ["egg", 1, [], true],
      ["yolk", 2, [], true],
    ]);
  });

  it("orders two chiefs as the Mac does: the unpinned one leads, a pinned one heads the pins", () => {
    const chiefs = ["captain", "piper"];
    const { lead, teams } = nukoPhoneTeams({
      tree: ["captain", "fern", "piper"].map((bot) => ({ bot, depth: 0 })),
      layout: null,
      keyOf: (bot) => bot,
      isChief: (bot) => chiefs.includes(bot),
      isPinned: (bot) => bot !== "piper",
      sortPinned: (bots) => bots.toReversed(),
    });
    expect(lead).toBe("piper");
    expect(teams.pinned.map(({ key }) => key)).toEqual(["captain", "fern"]);
  });

  it("runs a manager's line past the team of a Bot above its last report", () => {
    const { teams } = arrange(layoutAt(T0));
    expect(lines(teams.unassigned)).toEqual([
      ["scout", 0, [], false],
      ["egg", 1, [], false],
      ["yolk", 2, [0], true],
      ["fern", 1, [], true],
      ["piper", 0, [], true],
    ]);
  });

  it("keeps a waiting Bot in sight when its manager is folded", () => {
    const { teams } = arrange(byHand);
    const folded = new Set([keyOf("scout")]);
    expect(lines(teams.unassigned, folded).map(([id]) => id)).toEqual(["piper", "scout"]);
    expect(lines(teams.unassigned, folded, new Set([keyOf("egg")])).map(([id]) => id)).toEqual([
      "piper",
      "scout",
      "egg",
    ]);
  });

  it("moves a manager into a group with its team, and pins it with its team", () => {
    const moved = nukoMoveTeamToGroup({
      layout: { ...byHand, sections: [{ id: "events", name: "Events", bots: [] }] },
      teams: arrange(byHand).teams,
      key: keyOf("scout"),
      to: { kind: "section", id: "events" },
      now: new Date(T1),
    });
    const { teams } = arrange(moved);
    expect(lines(teams.sections[0]!.entries).map(([id]) => id)).toEqual([
      "scout",
      "fern",
      "egg",
      "yolk",
    ]);
    expect(lines(teams.unassigned).map(([id]) => id)).toEqual(["piper"]);
    expect(lines(arrange(byHand, ["scout"]).teams.pinned).map(([id]) => id)).toEqual([
      "scout",
      "fern",
      "egg",
      "yolk",
    ]);
  });
});
