import { describe, expect, it } from "vite-plus/test";

import {
  BOT_AVATAR_COLORS,
  botAvatarColorName,
  botAvatarReaction,
  botAvatarShownState,
  botAvatarThinkingBadge,
  botHasUnseenMessage,
  botProgressLine,
} from "./botAvatar.ts";

describe("botHasUnseenMessage", () => {
  const messagedAt = "2026-11-29T06:00:00.000Z";

  it("is unread when the Bot messaged after the last visit", () => {
    expect(
      botHasUnseenMessage({ botConfig: { messagedAt }, lastVisitedAt: "2026-11-29T05:00:00.000Z" }),
    ).toBe(true);
  });

  it("is read once Julio visited after the message", () => {
    expect(
      botHasUnseenMessage({ botConfig: { messagedAt }, lastVisitedAt: "2026-11-29T07:00:00.000Z" }),
    ).toBe(false);
  });

  it("is unread when the chat was never opened, as for a Bot another Bot created", () => {
    expect(botHasUnseenMessage({ botConfig: { messagedAt }, lastVisitedAt: null })).toBe(true);
    expect(botHasUnseenMessage({ botConfig: { messagedAt } })).toBe(true);
  });

  it("is read when the Bot never messaged", () => {
    expect(botHasUnseenMessage({ botConfig: {}, lastVisitedAt: null })).toBe(false);
    expect(botHasUnseenMessage({ lastVisitedAt: "2026-11-29T05:00:00.000Z" })).toBe(false);
  });
});

describe("botProgressLine", () => {
  const progress = { runId: "run-2", text: "Checking the build" };

  it("shows the running turn's line", () => {
    expect(botProgressLine({ botConfig: { progress }, runtime: { activeRunId: "run-2" } })).toBe(
      "Checking the build",
    );
  });

  it("hides a line from an earlier turn and when nothing runs", () => {
    expect(botProgressLine({ botConfig: { progress }, runtime: { activeRunId: "run-3" } })).toBe(
      null,
    );
    expect(botProgressLine({ botConfig: { progress }, runtime: { activeRunId: null } })).toBe(null);
  });
});

describe("botAvatarReaction", () => {
  it("celebrates once when a Bot settles after thinking or working", () => {
    expect(botAvatarReaction("thinking", "idle")).toBe("done");
    expect(botAvatarReaction("working", "idle")).toBe("done");
  });

  it("plays the new state's own motion for every other change, and nothing when unchanged", () => {
    expect(botAvatarReaction("idle", "thinking")).toBe("thinking");
    expect(botAvatarReaction("thinking", "waiting")).toBe("waiting");
    expect(botAvatarReaction("blocked", "idle")).toBe("idle");
    expect(botAvatarReaction("waiting", "waiting")).toBeNull();
  });
});

describe("botAvatarShownState", () => {
  it("keeps a small thinking avatar's body and badges it, and leaves large ones and other states", () => {
    expect(botAvatarShownState("thinking", 28)).toBe("idle");
    expect(botAvatarThinkingBadge("thinking", 28)).toBe(true);
    expect(botAvatarShownState("thinking", 96)).toBe("thinking");
    expect(botAvatarThinkingBadge("thinking", 96)).toBe(false);
    expect(botAvatarShownState("working", 28)).toBe("working");
    expect(botAvatarThinkingBadge("blocked", 28)).toBe(false);
  });
});

describe("botAvatarColorName", () => {
  it("names every picker color, so a screen reader never reads a hex code", () => {
    const names = BOT_AVATAR_COLORS.map((color) => botAvatarColorName(color));
    expect(names.filter((name) => name.startsWith("#"))).toEqual([]);
    expect(new Set(names).size).toBe(BOT_AVATAR_COLORS.length);
  });
});
