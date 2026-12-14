import { describe, expect, it } from "vite-plus/test";

import {
  chatsLeadBot,
  classifyNavRoute,
  countNeedsYouByBot,
  formatNavCount,
  homeBot,
  isPinnedBot,
  navModeForShortcut,
  navTargetOfRoute,
  navTargetOpens,
  parseNavLastRoutes,
  resolveActiveTab,
  shouldShowTabBar,
  sortChatsPinned,
} from "./navModel.logic";

describe("navigation model", () => {
  it("names a page by the router's decoded params: Bot home, a thread, a draft, a linked thread", () => {
    expect(navTargetOfRoute("/bots", {})).toEqual({ kind: "home" });
    expect(navTargetOfRoute("/desk", {})).toEqual({ kind: "home" });
    // An imported thread's colon arrives encoded in the path and decoded in the params.
    expect(
      navTargetOfRoute("/env/imported%3Aabc", { environmentId: "env", threadId: "imported:abc" }),
    ).toEqual({ kind: "thread", environmentId: "env", threadId: "imported:abc" });
    expect(navTargetOfRoute("/draft/abc", { draftId: "abc" })).toEqual({
      kind: "draft",
      draftId: "abc",
    });
    expect(
      navTargetOfRoute("/linked/via/env/thread", {
        viaEnvironmentId: "via",
        linkedEnvironmentId: "env",
        linkedThreadId: "thread",
      }),
    ).toEqual({
      kind: "linked",
      viaEnvironmentId: "via",
      environmentId: "env",
      threadId: "thread",
    });
    expect(navTargetOfRoute("/settings/general", {})).toBeNull();
    expect(navTargetOfRoute("/pull-requests", {})).toBeNull();
  });

  it("puts Bot home and Bot chats in Bots, other threads in Threads, and other pages in neither", () => {
    const isBot = (ids: { threadId: string }) => ids.threadId === "bot";
    const classify = (pathname: string, params: Record<string, string> = {}) =>
      classifyNavRoute(pathname, navTargetOfRoute(pathname, params), isBot);
    expect(classify("/bots")).toBe("bots");
    expect(classify("/desk")).toBe("bots");
    expect(classify("/env/bot", { environmentId: "env", threadId: "bot" })).toBe("bots");
    expect(classify("/env/thread", { environmentId: "env", threadId: "thread" })).toBe("threads");
    expect(classify("/draft/abc", { draftId: "abc" })).toBe("threads");
    expect(classify("/new")).toBe("threads");
    expect(classify("/settings/general")).toBeNull();
    expect(classify("/pull-requests")).toBeNull();
    expect(classify("/")).toBeNull();
  });

  it("opens a remembered page only while its own store still holds it", () => {
    const checks = {
      shell: (ids: { threadId: string }) =>
        ids.threadId === "live"
          ? { archivedAt: null }
          : ids.threadId === "archived"
            ? { archivedAt: "2026-01-01" }
            : undefined,
      draftLive: (draftId: string) => draftId === "kept",
      connected: (environmentId: string) => environmentId !== "gone",
    };
    const thread = (threadId: string) => ({
      kind: "thread" as const,
      environmentId: "env",
      threadId,
    });
    expect(navTargetOpens({ kind: "home" }, checks)).toBe(true);
    expect(navTargetOpens(thread("live"), checks)).toBe(true);
    expect(navTargetOpens(thread("archived"), checks)).toBe(false);
    expect(navTargetOpens(thread("missing"), checks)).toBe(false);
    expect(navTargetOpens({ kind: "draft", draftId: "kept" }, checks)).toBe(true);
    expect(navTargetOpens({ kind: "draft", draftId: "discarded" }, checks)).toBe(false);
    const linked = (viaEnvironmentId: string, environmentId: string, threadId = "missing") => ({
      kind: "linked" as const,
      viaEnvironmentId,
      environmentId,
      threadId,
    });
    // Read through a machine this client reaches; once the thread's own machine connects, held there.
    expect(navTargetOpens(linked("via", "gone"), checks)).toBe(true);
    expect(navTargetOpens(linked("gone", "gone"), checks)).toBe(false);
    expect(navTargetOpens(linked("via", "env", "live"), checks)).toBe(true);
    expect(navTargetOpens(linked("via", "env"), checks)).toBe(false);
  });

  it("reads saved last routes, and drops what it cannot read", () => {
    expect(parseNavLastRoutes(null)).toEqual({ bots: null, threads: null });
    expect(parseNavLastRoutes("{")).toEqual({ bots: null, threads: null });
    const bot = { kind: "thread", environmentId: "env", threadId: "bot" };
    const draft = { kind: "draft", draftId: "abc" };
    expect(parseNavLastRoutes(JSON.stringify({ bots: bot, threads: draft }))).toEqual({
      bots: bot,
      threads: draft,
    });
    // Bots holds only Bot home or a Bot's chat; Threads never Bot home.
    expect(parseNavLastRoutes(JSON.stringify({ bots: draft, threads: { kind: "home" } }))).toEqual({
      bots: null,
      threads: null,
    });
    expect(
      parseNavLastRoutes(JSON.stringify({ bots: { kind: "thread", threadId: 4 }, threads: 7 })),
    ).toEqual({ bots: null, threads: null });
  });

  it("marks the phone tab: the open sheet's mode, More's pages, Bot home, then the mode", () => {
    expect(resolveActiveTab({ pathname: "/bots", mode: "threads", sheetOpen: true })).toBe(
      "threads",
    );
    expect(resolveActiveTab({ pathname: "/pull-requests", mode: "bots" })).toBe("more");
    expect(resolveActiveTab({ pathname: "/settings/general", mode: "threads" })).toBe("more");
    expect(resolveActiveTab({ pathname: "/bots", mode: "threads" })).toBe("bots");
    expect(resolveActiveTab({ pathname: "/env/thread", mode: "threads" })).toBe("threads");
    expect(resolveActiveTab({ pathname: "/env/bot", mode: "bots" })).toBe("bots");
  });

  it("shows the tab bar on Bot home, at home and over the list, never inside a chat", () => {
    expect(shouldShowTabBar({ pathname: "/bots", listOpen: false })).toBe(true);
    expect(shouldShowTabBar({ pathname: "/", listOpen: false })).toBe(true);
    expect(shouldShowTabBar({ pathname: "/env/thread", listOpen: true })).toBe(true);
    expect(shouldShowTabBar({ pathname: "/env/thread", listOpen: false })).toBe(false);
  });

  it("takes ⌘1 and ⌘2 on a Mac and Ctrl elsewhere, with no other modifier", () => {
    const key = (init: Partial<KeyboardEvent>) => ({
      key: "",
      code: "",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      ...init,
    });
    expect(navModeForShortcut(key({ key: "1", code: "Digit1", metaKey: true }), true)).toBe("bots");
    expect(navModeForShortcut(key({ key: "2", code: "Digit2", metaKey: true }), true)).toBe(
      "threads",
    );
    // A layout that types another character on the digit key still picks by the key's place.
    expect(navModeForShortcut(key({ key: "&", code: "Digit1", metaKey: true }), true)).toBe("bots");
    expect(navModeForShortcut(key({ key: "1", code: "Digit1", ctrlKey: true }), false)).toBe(
      "bots",
    );
    expect(navModeForShortcut(key({ key: "1", code: "Digit1", ctrlKey: true }), true)).toBeNull();
    expect(
      navModeForShortcut(key({ key: "1", code: "Digit1", metaKey: true, shiftKey: true }), true),
    ).toBeNull();
    expect(navModeForShortcut(key({ key: "3", code: "Digit3", metaKey: true }), true)).toBeNull();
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

  it("leads the Bots with an unpinned chief outside the pins, unless it is hidden", () => {
    const chief = { id: "chief", pinnedAt: null, botConfig: { chief: true } };
    const pinned = { id: "a", pinnedAt: "2026-01-01", botConfig: null };
    expect(isPinnedBot(chief)).toBe(false);
    expect(chatsLeadBot([pinned, chief], () => false)).toBe(chief);
    expect(chatsLeadBot([pinned, chief], (bot) => bot.id === "chief")).toBeNull();
    expect(chatsLeadBot([pinned, { ...chief, pinnedAt: "2026-01-02" }], () => false)).toBeNull();
  });

  it("addresses Bot home to the chief, else the first pinned Bot, else the oldest", () => {
    const old = { id: "old", pinnedAt: null, botConfig: null };
    const pinned = { id: "pinned", pinnedAt: "2026-01-01", botConfig: null };
    const chief = { id: "chief", pinnedAt: null, botConfig: { chief: true } };
    expect(homeBot([old, pinned, chief])?.id).toBe("chief");
    expect(homeBot([old, pinned])?.id).toBe("pinned");
    expect(homeBot([old])?.id).toBe("old");
    expect(homeBot([])).toBeNull();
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
