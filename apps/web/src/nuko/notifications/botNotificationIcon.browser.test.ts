import { BOT_AVATAR_DEFAULT_COLORS, type BotAvatarShape } from "@t3tools/contracts/bots";
import { describe, expect, it } from "vite-plus/test";

import { nukoBotNotificationIcon } from "./botNotificationIcon";

describe("nukoBotNotificationIcon", () => {
  // An OS notification shows a Bot's avatar only when this draws it.
  it("draws every avatar shape as a PNG an OS notification can show", async () => {
    for (const [shape, color] of Object.entries(BOT_AVATAR_DEFAULT_COLORS)) {
      const icon = await nukoBotNotificationIcon("bot", { shape: shape as BotAvatarShape, color });
      expect(icon, shape).toMatch(/^data:image\/png;base64,.{100,}/);
    }
  });
});
