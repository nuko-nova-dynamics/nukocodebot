import { BotAvatarShape, botAvatarLook } from "@t3tools/contracts/bots";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_GALLERY,
  BOT_NEEDS_YOU_STATE,
  botAvatarColorName,
  botAvatarEngineState,
  botAvatarFor,
  botAvatarStillSvg,
} from "./botAvatar.ts";

describe("botAvatarColorName", () => {
  it("names every picker color, so a screen reader never reads a hex code", () => {
    const names = BOT_AVATAR_COLORS.map((color) => botAvatarColorName(color));
    expect(names.filter((name) => name.startsWith("#"))).toEqual([]);
    expect(new Set(names).size).toBe(BOT_AVATAR_COLORS.length);
  });
});

describe("botAvatarFor", () => {
  it("draws the shape and color the server sends to the iPhone for every Bot", () => {
    expect(BOT_AVATAR_GALLERY.map((avatar) => avatar.definition.id)).toEqual(
      BotAvatarShape.literals,
    );
    for (const threadId of ["thread-a", "thread-b", "nico", "", "0f9c6e1a-1234"]) {
      const look = botAvatarLook(threadId);
      const drawn = botAvatarFor(threadId);
      expect([drawn.definition.id, drawn.color]).toEqual([look.shape, look.color]);
    }
    const chosen = botAvatarFor("thread-a", { shape: "cat", color: "#123456" });
    expect([chosen.definition.id, chosen.color]).toEqual(["cat", "#123456"]);
  });
});

describe("botAvatarEngineState", () => {
  it("draws a Bot that needs Alex with open eyes on him, not the renderer's bored slits", () => {
    expect(botAvatarEngineState("waiting")).toBe(BOT_NEEDS_YOU_STATE);
    expect(botAvatarEngineState("idle")).toBe("idle");
    const avatar = botAvatarFor("bot-1", { shape: "cat", color: "#f8a01c" });
    expect(botAvatarStillSvg(avatar, "waiting", "neutral")).not.toBe(
      botAvatarStillSvg(avatar, "idle", "neutral"),
    );
  });
});
