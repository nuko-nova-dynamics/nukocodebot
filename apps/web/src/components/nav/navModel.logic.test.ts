import { describe, expect, it } from "vite-plus/test";

import {
  countNeedsYouByBot,
  formatNavCount,
  chatsLeadBot,
  isPinnedBot,
  parseNavListMode,
  resolveActiveNavItem,
  resolveShownListMode,
  shouldShowTabBar,
  sortChatsPinned,
} from "./navModel.logic";

describe("navigation model", () => {
  it("falls back to Chats for a missing or unknown stored list mode", () => {
    expect(parseNavListMode("threads")).toBe("threads");
    expect(parseNavListMode(null)).toBe("chats");
    expect(parseNavListMode("folders")).toBe("chats");
  });

  it("shows Chats beside the Desk on desktop whatever mode was stored", () => {
    expect(resolveShownListMode("/desk", "threads")).toBe("chats");
    expect(resolveShownListMode("/env/thread", "threads")).toBe("threads");
  });

  it("shows the picked mode in the phone list, even from the Desk", () => {
    expect(resolveShownListMode("/desk", "threads", true)).toBe("threads");
  });

  it("marks the Desk, More pages, and otherwise the list mode as current", () => {
    expect(resolveActiveNavItem({ pathname: "/desk", listMode: "threads" })).toBe("desk");
    expect(resolveActiveNavItem({ pathname: "/pull-requests", listMode: "chats" })).toBe("more");
    expect(resolveActiveNavItem({ pathname: "/settings/general", listMode: "chats" })).toBe("more");
    expect(resolveActiveNavItem({ pathname: "/env/thread", listMode: "threads" })).toBe("threads");
  });

  it("marks the open list as current on a phone, even over the Desk", () => {
    expect(
      resolveActiveNavItem({ pathname: "/desk", listMode: "threads", phoneListOpen: true }),
    ).toBe("threads");
  });

  it("shows the tab bar on the Desk, at home and over the list, never inside a chat", () => {
    expect(shouldShowTabBar({ pathname: "/desk", listOpen: false })).toBe(true);
    expect(shouldShowTabBar({ pathname: "/", listOpen: false })).toBe(true);
    expect(shouldShowTabBar({ pathname: "/env/thread", listOpen: true })).toBe(true);
    expect(shouldShowTabBar({ pathname: "/env/thread", listOpen: false })).toBe(false);
  });

  it("puts a pinned chief first, ahead of the pinned Bots in their pinned order", () => {
    type Bot = {
      id: string;
      pinnedAt: string | null;
      botConfig: { chief?: boolean } | null;
    };
    const chief: Bot = { id: "chief", pinnedAt: null, botConfig: { chief: true } };
    const a: Bot = { id: "a", pinnedAt: "2026-01-01", botConfig: null };
    const b: Bot = { id: "b", pinnedAt: "2026-01-02", botConfig: null };
    const loose: Bot = { id: "loose", pinnedAt: null, botConfig: null };
    const pinnedChief: Bot = { ...chief, pinnedAt: "2026-01-03" };
    const pinned = [a, pinnedChief, b, loose].filter(isPinnedBot);
    expect(pinned.map((bot) => bot.id)).toEqual(["a", "chief", "b"]);
    const reversed = (bots: ReadonlyArray<Bot>) => bots.toReversed();
    expect(sortChatsPinned(pinned, reversed).map((bot) => bot.id)).toEqual(["chief", "b", "a"]);
  });

  it("leads Chats with an unpinned chief outside the pins, unless it is hidden", () => {
    const chief = { id: "chief", pinnedAt: null, botConfig: { chief: true } };
    const pinned = { id: "a", pinnedAt: "2026-01-01", botConfig: null };
    expect(isPinnedBot(chief)).toBe(false);
    expect(chatsLeadBot([pinned, chief], () => false)).toBe(chief);
    expect(chatsLeadBot([pinned, chief], (bot) => bot.id === "chief")).toBeNull();
    expect(chatsLeadBot([pinned, { ...chief, pinnedAt: "2026-01-02" }], () => false)).toBeNull();
  });

  it("counts what needs the user per Bot", () => {
    const counts = countNeedsYouByBot(
      [{ bot: "scout" }, { bot: "pixel" }, { bot: "scout" }],
      (bot) => bot,
    );
    expect(counts.get("scout")).toBe(2);
    expect(counts.get("pixel")).toBe(1);
    expect(counts.get("atlas")).toBeUndefined();
  });

  it("shows no badge at zero and caps long counts", () => {
    expect(formatNavCount(0)).toBeNull();
    expect(formatNavCount(7)).toBe("7");
    expect(formatNavCount(140)).toBe("99+");
  });
});
