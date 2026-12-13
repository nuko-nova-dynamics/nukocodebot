import { describe, expect, it } from "vite-plus/test";

import { GLASS_PRESETS } from "@t3tools/shared/nukoGlass/glassPresets";
import { flattenThemeColor, themeColorContrastRatio } from "@t3tools/shared/mobileTheme";

import { glassFrost, glassMobileThemeVariables, glassModeLook } from "./glassMobileTheme";

const APPEARANCES = ["light", "dark"] as const;
// The clear surfaces sit on the frost; cards add their own glass on top of it.
const PANES = ["--color-screen", "--color-drawer", "--color-grouped-card"] as const;

/** Every sky color a pane can sit over on the phone: the gradient stops, the cloud and the light. */
function skyColors(preset: (typeof GLASS_PRESETS)[number]["id"], appearance: "light" | "dark") {
  const look = glassModeLook(preset, appearance);
  return [...look.sky, look.deep, look.glow];
}

const cases = GLASS_PRESETS.flatMap((preset) =>
  APPEARANCES.map((appearance) => ({ name: preset.name, preset: preset.id, appearance })),
);

describe("Glass on the phone", () => {
  it.each(cases)(
    "keeps text readable on every pane over the $name $appearance sky",
    ({ preset, appearance }) => {
      const variables = glassMobileThemeVariables(preset, appearance);
      for (const pane of PANES) {
        for (const sky of skyColors(preset, appearance)) {
          const frosted = flattenThemeColor(glassFrost(preset, appearance), sky);
          const surface = flattenThemeColor(variables[pane], frosted);
          expect(
            themeColorContrastRatio(variables["--color-foreground"], surface),
            `${pane} body over ${sky}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            themeColorContrastRatio(variables["--color-foreground-muted"], surface),
            `${pane} muted over ${sky}`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    },
  );
});
