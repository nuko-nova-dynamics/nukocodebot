import {
  nukoArrangeRoster,
  nukoCreateSection,
  nukoEmptySidebarLayout,
} from "@t3tools/client-runtime/nuko/bot-roster";
import { describe, expect, it } from "vite-plus/test";

import { nukoLayoutStamp, nukoMoveBotToGroup, nukoSectionOf, nukoShownLayout } from "./botRoster";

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

describe("nukoMoveBotToGroup", () => {
  const bots = ["e:chief", "e:scout", "e:ledger"];
  const arrange = (layout: ReturnType<typeof layoutAt> | null) =>
    nukoArrangeRoster({
      tree: bots.map((bot) => ({ bot, depth: 0 })),
      layout,
      keyOf: (bot) => bot,
      isPinned: () => false,
      sortPinned: (pinned) => pinned,
    });

  it("puts a Bot at the end of a section, then back outside every section", () => {
    let layout = nukoCreateSection(layoutAt(T0), { id: "s", name: "Work" }, T0);
    const now = new Date(T1);
    for (const key of ["e:ledger", "e:scout"]) {
      layout = nukoMoveBotToGroup({
        layout,
        roster: arrange(layout),
        key,
        to: { kind: "section", id: "s" },
        now,
      });
    }
    expect(layout.sections[0]?.bots).toEqual(["e:ledger", "e:scout"]);
    expect(nukoSectionOf(layout, "e:scout")).toBe("s");
    expect(layout.updatedAt > T1).toBe(true);

    layout = nukoMoveBotToGroup({
      layout,
      roster: arrange(layout),
      key: "e:ledger",
      to: { kind: "unassigned" },
      now,
    });
    expect(nukoSectionOf(layout, "e:ledger")).toBeNull();
    expect(arrange(layout).unassigned.map((entry) => entry.key)).toEqual(["e:chief", "e:ledger"]);
  });

  it("starts a layout when no server has one", () => {
    const layout = nukoMoveBotToGroup({
      layout: null,
      roster: arrange(null),
      key: "e:scout",
      to: { kind: "unassigned" },
      now: new Date(T0),
    });
    expect(layout.updatedAt).toBe(T0);
    expect(layout.unassigned).toEqual(["e:chief", "e:ledger", "e:scout"]);
  });
});
