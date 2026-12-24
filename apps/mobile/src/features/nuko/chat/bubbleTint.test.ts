import { themeColorContrastRatio } from "@t3tools/shared/mobileTheme";
import { expect, it } from "vite-plus/test";

import { nukoBubbleMarkdown, type NukoBubbleTheme } from "./bubbleTint";

const dark: NukoBubbleTheme = {
  "--color-user-bubble": "#161616",
  "--color-user-bubble-foreground": "#f5f5f5",
  "--color-user-bubble-foreground-muted": "rgba(245, 245, 245, 0.78)",
  "--color-user-bubble-skill-foreground": "#4678f2",
  "--color-md-link": "#3b70f1",
};
const styles = {
  user: { nativeTextStyle: { linkColor: "#3b70f1" } },
  assistant: { nativeTextStyle: { linkColor: "#3b70f1", color: "#e5e5e5" } },
};
const bot = { threadId: "bot-thread", avatar: null };

it("draws a Bot's reply links at 4.5:1 on the bubble the reply sits on", () => {
  const link = nukoBubbleMarkdown(bot, styles, dark).assistant.nativeTextStyle.linkColor;

  expect(themeColorContrastRatio(link, dark["--color-user-bubble"])).toBeGreaterThanOrEqual(4.5);
});

it("keeps reply links as the theme draws them outside a Bot's chat", () => {
  expect(nukoBubbleMarkdown(null, styles, dark)).toBe(styles);
});
