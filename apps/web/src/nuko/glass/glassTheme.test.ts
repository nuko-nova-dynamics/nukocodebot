import { describe, expect, it } from "vite-plus/test";

import {
  getThemeColorsForMode,
  getThemeDefinition,
  getThemeModes,
  isKnownThemePreference,
  isReservedThemeId,
  parseThemeFile,
  themeAllowsSidebarArtwork,
  THEME_FILE_VERSION,
  themeIdFromName,
} from "../../themePalette";
import { GLASS_THEME, GLASS_THEME_ID } from "./glassTheme";

function contrastRatio(first: string, second: string): number {
  const luminance = (hex: string) =>
    [1, 3, 5]
      .map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255)
      .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Glass theme", () => {
  it("is a built-in theme choice with light and dark appearances", () => {
    expect(getThemeDefinition(GLASS_THEME_ID)).toBe(GLASS_THEME);
    expect(isKnownThemePreference(GLASS_THEME_ID)).toBe(true);
    // A saved or published theme must not take over the Glass id.
    expect(isReservedThemeId(GLASS_THEME_ID)).toBe(true);
    expect(getThemeModes(GLASS_THEME)).toEqual(["light", "dark"]);
    expect(themeAllowsSidebarArtwork(GLASS_THEME_ID)).toBe(false);
  });

  it("has an id no saved or published theme can hold", () => {
    // A built-in shadows a custom theme with the same id, and custom ids come from theme names.
    for (const name of ["Glass", "Nuko Glass", "nuko_glass", "Nuko-Glass"]) {
      expect(themeIdFromName(name)).not.toBe(GLASS_THEME_ID);
    }
    expect(() =>
      parseThemeFile({
        version: THEME_FILE_VERSION,
        id: GLASS_THEME_ID,
        name: "Mine",
        appearance: "light",
        colors: {},
      }),
    ).toThrow(/ids may only contain/);
  });

  it("keeps text readable on its solid surfaces in both appearances", () => {
    for (const mode of ["light", "dark"] as const) {
      const colors = getThemeColorsForMode(GLASS_THEME, mode)!;
      expect(contrastRatio(colors.text, colors.canvas)).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(colors.textMuted, colors.canvas)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.placeholder, colors.surfaceRaised)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.sidebarMutedForeground, colors.sidebar)).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        contrastRatio(colors.messageActionForeground, colors.messageAction),
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.accentForeground, colors.accent)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
