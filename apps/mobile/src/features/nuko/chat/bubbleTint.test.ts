import { contrastRatio, parseCssColor } from "@t3tools/client-runtime/nuko/bot-chat-tint";
import { BOT_AVATAR_COLORS } from "@t3tools/client-runtime/state/bot-avatar";
import { BUILT_IN_THEME_IDS } from "@t3tools/shared/themePalettes";
import { describe, expect, it } from "vite-plus/test";

import { getMobileThemeVariables } from "../../../lib/mobileTheme";
import { NUKO_BUBBLE_SECONDARY, nukoBubbleColors, nukoPaintedOn } from "./bubbleTint";

const bot = (color: string) => ({ threadId: "bot", avatar: { shape: "cat" as const, color } });

describe("nukoBubbleColors", () => {
  it("keeps the text and every derived color readable, for every palette and Bot color", () => {
    for (const themeId of BUILT_IN_THEME_IDS) {
      for (const appearance of ["light", "dark"] as const) {
        const theme = getMobileThemeVariables(themeId, appearance);
        const base = parseCssColor(theme["--color-user-bubble"])!;
        const text = parseCssColor(theme["--color-user-bubble-foreground"])!;
        for (const color of BOT_AVATAR_COLORS) {
          const colors = nukoBubbleColors(bot(color), theme);
          if (colors === null) continue;
          const tinted = parseCssColor(colors.bubble)!;
          const where = `${themeId} ${appearance} ${color} on ${colors.bubble}`;
          expect(contrastRatio(tinted, text), `text, ${where}`).toBeGreaterThanOrEqual(
            Math.min(4.5, contrastRatio(base, text)),
          );
          for (const [key, token] of Object.entries(NUKO_BUBBLE_SECONDARY)) {
            const derived = parseCssColor(colors[key as keyof typeof NUKO_BUBBLE_SECONDARY])!;
            const own = contrastRatio(nukoPaintedOn(theme[token], base)!, base);
            // The feed raises links to 4.5:1 on the plain bubble, so they keep 4.5:1 here.
            const floor = key === "link" ? 4.5 : Math.min(4.5, own);
            expect(contrastRatio(derived, tinted), `${key}, ${where}`).toBeGreaterThanOrEqual(
              floor,
            );
          }
        }
      }
    }
  });

  it("keeps a colored Bot's tint in the dark theme", () => {
    const theme = getMobileThemeVariables("t3-code", "dark");
    for (const color of ["#f2384b", "#8b5cf6", "#1fbf68"]) {
      expect(nukoBubbleColors(bot(color), theme)?.bubble, color).not.toBe(
        theme["--color-user-bubble"],
      );
    }
  });
});
