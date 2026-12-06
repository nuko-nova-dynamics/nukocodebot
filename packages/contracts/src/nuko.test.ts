import { describe, expect, it } from "@effect/vitest";

import {
  applyNukoBotChainUpdate,
  nukoBotLatestLine,
  nukoBotMessagePreview,
  nukoBotTree,
  nukoChief,
  nukoDirectReports,
  nukoIsBot,
  nukoReportsTo,
} from "./nuko.ts";

const bot = (id: string, botConfig: { reportsTo?: string; chief?: true } = {}) => ({
  id,
  botConfig,
  lineage: { parentThreadId: null as string | null },
});

describe("Nuko reporting chain & identity", () => {
  it("resolves managers with chief fallback, builds trees, and tolerates cycles", () => {
    const chief = bot("nico", { chief: true });
    const loose = bot("ada");
    expect(nukoReportsTo(loose, [chief, loose])?.id).toBe("nico");
    expect(nukoReportsTo(chief, [chief, loose])).toBeUndefined();
    expect(nukoReportsTo(loose, [loose, bot("bea")])).toBeUndefined();
    expect(
      nukoReportsTo(bot("ada", { reportsTo: "archived" }), [
        chief,
        bot("ada", { reportsTo: "archived" }),
      ])?.id,
    ).toBe("nico");

    const treeBots = [
      bot("ada", { reportsTo: "nico" }),
      chief,
      bot("bea", { reportsTo: "ada" }),
      bot("cal"),
    ];
    expect(nukoBotTree(treeBots).map(({ bot: b, depth }) => [b.id, depth])).toEqual([
      ["nico", 0],
      ["ada", 1],
      ["bea", 2],
      ["cal", 1],
    ]);
    expect(nukoDirectReports(chief, treeBots).map((e) => e.id)).toEqual(["ada", "cal"]);

    const cycle = [bot("ada", { reportsTo: "bea" }), bot("bea", { reportsTo: "ada" })];
    expect(nukoBotTree(cycle).map(({ bot: b }) => b.id)).toEqual(["ada", "bea"]);
  });

  it("identifies root Bots, optional standbys, and the real chief over inherited children", () => {
    const root = { ...bot("chief", { chief: true }), createdAt: "2026-11-29" };
    const child = { ...root, id: "child", lineage: { parentThreadId: root.id } };
    const standby = {
      ...root,
      botConfig: { ...root.botConfig, standbyOf: { botThreadId: root.id } },
    };
    expect([
      nukoIsBot(root),
      nukoIsBot({ ...root, botConfig: null }),
      nukoIsBot(child, true),
      nukoIsBot(standby),
      nukoIsBot(standby, true),
    ]).toEqual([true, false, false, false, true]);
    expect(nukoChief([{ ...child, createdAt: "2026-11-28" }, root])).toBe(root);
    expect(nukoChief([root, { ...child, createdAt: "2026-11-30" }])).toBe(root);
    expect(nukoChief([child])).toBeUndefined();
  });

  it("strips markdown/links, truncates at words without splitting emojis, and returns null for blank", () => {
    expect(
      nukoBotMessagePreview(
        "Here is [Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)) and ![a chart](https://x.example/c.png).",
      ),
    ).toBe("Here is Mercury and a chart.");
    const preview = nukoBotMessagePreview(`## Status\n\n**All good.** ${"word ".repeat(60)}`);
    expect(preview?.startsWith("Status All good. word")).toBe(true);
    expect(preview?.endsWith("word…")).toBe(true);
    expect(preview!.length).toBeLessThanOrEqual(140);
    expect(nukoBotMessagePreview("  \n")).toBeNull();
    expect(nukoBotMessagePreview(`${"a".repeat(138)}😀!`)).toBe(`${"a".repeat(138)}…`);
  });

  it("shows the chat line, falls back to the stamped message, and keeps the newer line", () => {
    const messaged = { messagedAt: "2026-12-06T03:58:00.000Z", messagePreview: "v7 is up" };
    const steer = { at: "2026-12-06T03:54:00.000Z", text: "ehhh sooo", byUser: true } as const;
    // The stamp is the run's end, so it never outranks the line's own time.
    expect(nukoBotLatestLine({ ...messaged, chatLine: steer })).toEqual({
      at: steer.at,
      text: "ehhh sooo",
      byUser: true,
    });
    expect(nukoBotLatestLine(messaged)).toEqual({
      at: messaged.messagedAt,
      text: "v7 is up",
      byUser: false,
    });
    expect(nukoBotLatestLine({})).toBeUndefined();
    const older = { at: "2026-12-06T03:50:00.000Z", text: "No. It's profitable." };
    expect(applyNukoBotChainUpdate({ chatLine: steer }, { chatLine: older }).chatLine).toEqual(
      steer,
    );
    expect(applyNukoBotChainUpdate({ chatLine: older }, { chatLine: steer }).chatLine).toEqual(
      steer,
    );
  });
});
