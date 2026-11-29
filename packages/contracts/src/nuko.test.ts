import { describe, expect, it } from "@effect/vitest";

import { nukoBotMessagePreview, nukoBotTree, nukoDirectReports, nukoReportsTo } from "./nuko.ts";

const bot = (id: string, botConfig: { reportsTo?: string; chief?: true } = {}) => ({
  id,
  botConfig,
});

describe("Nuko reporting chain", () => {
  it("sends an unassigned Bot to the chief, and with no chief to no one", () => {
    const chief = bot("nico", { chief: true });
    const loose = bot("ada");
    expect(nukoReportsTo(loose, [chief, loose])?.id).toBe("nico");
    expect(nukoReportsTo(chief, [chief, loose])).toBeUndefined();
    expect(nukoReportsTo(loose, [loose, bot("bea")])).toBeUndefined();
  });

  it("falls back to the chief when the named Bot is gone", () => {
    const bots = [bot("nico", { chief: true }), bot("ada", { reportsTo: "archived" })];
    expect(nukoReportsTo(bots[1]!, bots)?.id).toBe("nico");
  });

  it("lists Bots as a tree, each under the Bot it reports to", () => {
    const bots = [
      bot("ada", { reportsTo: "nico" }),
      bot("nico", { chief: true }),
      bot("bea", { reportsTo: "ada" }),
      bot("cal"),
    ];
    expect(nukoBotTree(bots).map(({ bot, depth }) => [bot.id, depth])).toEqual([
      ["nico", 0],
      ["ada", 1],
      ["bea", 2],
      ["cal", 1],
    ]);
    expect(nukoDirectReports(bots[1]!, bots).map((entry) => entry.id)).toEqual(["ada", "cal"]);
  });

  it("still lists every Bot when stored data holds a cycle", () => {
    const bots = [bot("ada", { reportsTo: "bea" }), bot("bea", { reportsTo: "ada" })];
    expect(nukoBotTree(bots).map(({ bot }) => bot.id)).toEqual(["ada", "bea"]);
  });
});

describe("nukoBotMessagePreview", () => {
  it("keeps the words of links, including URLs with parentheses", () => {
    expect(
      nukoBotMessagePreview(
        "Here is [Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)) and ![a chart](https://x.example/c.png).",
      ),
    ).toBe("Here is Mercury and a chart.");
  });

  it("cuts a long message at a word and drops markdown marks", () => {
    const preview = nukoBotMessagePreview(`## Status\n\n**All good.** ${"word ".repeat(60)}`);
    expect(preview?.startsWith("Status All good. word")).toBe(true);
    expect(preview?.endsWith("word…")).toBe(true);
    expect(preview!.length).toBeLessThanOrEqual(140);
  });

  it("returns null for an empty message", () => {
    expect(nukoBotMessagePreview("  \n")).toBeNull();
  });

  it("never cuts an emoji in half", () => {
    const preview = nukoBotMessagePreview(`${"a".repeat(138)}😀!`);
    expect(preview).toBe(`${"a".repeat(138)}…`);
  });
});
