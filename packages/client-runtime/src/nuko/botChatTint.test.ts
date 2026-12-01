import { BOT_AVATAR_COLORS } from "../state/botAvatar.ts";
import {
  BUILT_IN_THEMES,
  getThemeColorsForAppearance,
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
} from "@t3tools/shared/themePalettes";
import { describe, expect, it } from "vite-plus/test";

import { contrastRatio, nukoBotTint, parseCssColor, nukoAvatarNeedsPlate } from "./botChatTint.ts";

const palettes = [
  { name: "t3-code light", colors: T3_CODE_LIGHT_THEME_COLORS },
  { name: "t3-code dark", colors: T3_CODE_DARK_THEME_COLORS },
  ...BUILT_IN_THEMES.flatMap((theme) =>
    (["light", "dark"] as const).flatMap((appearance) => {
      const colors = getThemeColorsForAppearance(theme, appearance);
      return colors === null ? [] : [{ name: `${theme.id} ${appearance}`, colors }];
    }),
  ),
];
const botColors = [...BOT_AVATAR_COLORS, "#ffffff", "#000000", "#1a1a1a", "#ff0000", "#ffee00"];

describe("nukoBotTint", () => {
  it.each(palettes)("keeps Julio's text readable in $name for every Bot color", ({ colors }) => {
    const surface = parseCssColor(colors.messageSurface)!;
    const text = parseCssColor(colors.messageForeground)!;
    const floor = Math.min(4.5, contrastRatio(surface, text));
    for (const color of botColors) {
      const tint = nukoBotTint(color, surface, text);
      if (tint === null) continue;
      expect(
        contrastRatio(parseCssColor(tint)!, text),
        `${color} on ${tint}`,
      ).toBeGreaterThanOrEqual(floor);
    }
  });

  it("tints a colored Bot and leaves white, black and gray Bots alone", () => {
    const surface = parseCssColor(T3_CODE_LIGHT_THEME_COLORS.messageSurface)!;
    const text = parseCssColor(T3_CODE_LIGHT_THEME_COLORS.messageForeground)!;
    expect(nukoBotTint("#ef4444", surface, text)).not.toBeNull();
    expect(nukoBotTint("#ffffff", surface, text)).toBeNull();
    expect(nukoBotTint("#f4f4f4", surface, text)).toBeNull();
    expect(nukoBotTint("#000000", surface, text)).toBeNull();
  });

  it("reads the color forms computed styles return", () => {
    expect(parseCssColor("rgb(255, 0, 0)")).toEqual([1, 0, 0]);
    expect(parseCssColor("color(srgb 0.5 0.25 1)")).toEqual([0.5, 0.25, 1]);
    expect(parseCssColor("oklch(1 0 0)")?.map((channel) => Math.round(channel * 100))).toEqual([
      100, 100, 100,
    ]);
    expect(parseCssColor("oklab(0 0 0)")).toEqual([0, 0, 0]);
    expect(parseCssColor("var(--x)")).toBeNull();
  });
});

describe("nukoAvatarNeedsPlate", () => {
  it("plates a white or black Bot, which would vanish on one theme, and no other", () => {
    expect(nukoAvatarNeedsPlate("#f4f4f4")).toBe(true);
    expect(nukoAvatarNeedsPlate("#111111")).toBe(true);
    expect(nukoAvatarNeedsPlate("#ff6a1a")).toBe(false);
  });
});
