// oxlint-disable effecttsgo/node-builtin-import -- measures the checked-in stylesheet's own default colors.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import {
  contrastRatio,
  isHexColor,
  over,
  relativeLuminance,
  rgbFromHex,
  saturate,
  toOklch,
  type Rgb,
} from "@t3tools/shared/nukoGlass/glassColor";
import {
  accentInk,
  DEFAULT_GLASS_PICKS,
  frostBackdrops,
  GLASS_CLARITY,
  GLASS_CSS_VARIABLE_NAMES,
  GLASS_FROST_SATURATION,
  GLASS_PRESETS,
  GLASS_VIBRANCY_WASH,
  glassCssVariables,
  isGlassCssVariableSet,
  paneOverlays,
  resolveGlassLook,
  vibrancyBackdrops,
  type GlassAppearance,
  type GlassModeLook,
  type GlassPaneAlphas,
} from "@t3tools/shared/nukoGlass/glassPresets";

const glassCss = NodeFS.readFileSync(new URL("./glass.css", import.meta.url), "utf8");
const APPEARANCES = ["light", "dark"] as const;
const PANES = ["sidebar", "workspace", "dense"] as const;

/** Blue is what Julio asked to leave out: an OKLCH hue between cyan-blue and violet-blue. */
function isBlue(hex: string): boolean {
  const { c, h } = toOklch(rgbFromHex(hex));
  return c > 0.03 && h >= 215 && h <= 275;
}

/** The darkest (light appearance) or lightest (dark) color text can sit on in a pane. */
function worstSurfaces(
  look: GlassModeLook,
  mode: GlassAppearance,
  pane: keyof GlassPaneAlphas,
  vibrancy = false,
) {
  const alpha = (vibrancy ? look.vibrancy.alphas : look.alphas)[pane];
  const backdrops = vibrancy ? vibrancyBackdrops(look.vibrancy, mode) : frostBackdrops(look);
  const tint = rgbFromHex(vibrancy ? look.vibrancy.tint : look.tint);
  return backdrops.flatMap((backdrop) => {
    const surface = over(tint, alpha, backdrop);
    return [
      surface,
      ...paneOverlays(mode, look.colors).map((overlay) =>
        over(overlay.color, overlay.alpha, surface),
      ),
    ];
  });
}

function expectReadable(look: GlassModeLook, mode: GlassAppearance, vibrancy = false) {
  for (const pane of PANES) {
    for (const surface of worstSurfaces(look, mode, pane, vibrancy)) {
      for (const body of [look.colors.text, look.colors.sidebarForeground]) {
        expect(contrastRatio(rgbFromHex(body), surface)).toBeGreaterThanOrEqual(4.5);
      }
      for (const secondary of [look.colors.textMuted, look.colors.sidebarMutedForeground]) {
        expect(contrastRatio(rgbFromHex(secondary), surface)).toBeGreaterThanOrEqual(3);
      }
    }
  }
}

/** `var(--glass-l-sky-1, #c9b3dc)` fallbacks in glass.css, by variable. */
function cssFallbacks(): Record<string, string> {
  const fallbacks: Record<string, string> = {};
  for (const match of glassCss.matchAll(/var\((--glass-[ld]-[a-z0-9-]+),\s*([^)]+)\)/g)) {
    fallbacks[match[1]!] = match[2]!.trim();
  }
  return fallbacks;
}

describe("Glass presets", () => {
  it("are six named presets with unique ids and hex colors", () => {
    expect(GLASS_PRESETS).toHaveLength(6);
    expect(new Set(GLASS_PRESETS.map((preset) => preset.id)).size).toBe(GLASS_PRESETS.length);
    expect(GLASS_PRESETS[0]!.id).toBe("dusk");
    for (const preset of GLASS_PRESETS) {
      expect(preset.name.trim()).not.toBe("");
      const colors = [
        ...preset.light.sky,
        preset.light.accent,
        preset.dark.accent,
        ...(preset.dark.sky ?? []),
      ];
      for (const color of colors) expect(isHexColor(color)).toBe(true);
    }
  });

  it("keeps the take-three palette as the default preset", () => {
    const dusk = GLASS_PRESETS[0]!;
    expect(dusk.light.sky).toEqual(["#c9b3dc", "#e7c0d5", "#f6d8c4"]);
    expect(dusk.light.accent).toBe("#7b3f78");
  });

  it("uses no blue in any preset, light or dark", () => {
    for (const preset of GLASS_PRESETS) {
      const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset: preset.id });
      for (const mode of APPEARANCES) {
        const { sky, deep, glow, tint, vibrancy, colors } = look[mode];
        for (const color of [
          ...sky,
          deep,
          glow,
          tint,
          ...vibrancy.sky,
          vibrancy.glow,
          vibrancy.tint,
          colors.accent,
          colors.messageAction,
        ]) {
          expect(isBlue(color), `${preset.id} ${mode} ${color}`).toBe(false);
        }
      }
    }
  });

  it("gives every preset light and dark looks whose skies read as day and night", () => {
    for (const preset of GLASS_PRESETS) {
      const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset: preset.id });
      const lightness = (mode: GlassAppearance) =>
        Math.max(...look[mode].sky.map((stop) => toOklch(rgbFromHex(stop)).l));
      expect(lightness("dark")).toBeLessThan(0.45);
      expect(toOklch(rgbFromHex(look.light.sky[1])).l).toBeGreaterThan(0.6);
    }
  });
});

describe("Glass readability", () => {
  it("keeps body text at 4.5:1 and secondary text at 3:1 in the default preset, light and dark", () => {
    const look = resolveGlassLook(DEFAULT_GLASS_PICKS);
    for (const mode of APPEARANCES) expectReadable(look[mode], mode);
  });

  it("holds in glass.css's own defaults, measured against the worst sky color", () => {
    // glass.css carries the default preset as fallbacks; measure what it paints, not the resolver.
    const fallbacks = cssFallbacks();
    expect(Object.keys(fallbacks)).toHaveLength(GLASS_CSS_VARIABLE_NAMES.length - 1);
    const defaults = glassCssVariables(resolveGlassLook(DEFAULT_GLASS_PICKS));
    for (const [name, value] of Object.entries(fallbacks)) expect(value).toBe(defaults[name]);
    expect(glassCss).toContain(`--glass-frost-saturation: ${GLASS_FROST_SATURATION};`);
    expect(glassCss).toContain(`--glass-wash: ${Math.round(GLASS_VIBRANCY_WASH.light * 100)}%;`);
    expect(glassCss).toContain(`--glass-wash: ${Math.round(GLASS_VIBRANCY_WASH.dark * 100)}%;`);

    const look = resolveGlassLook(DEFAULT_GLASS_PICKS);
    for (const [prefix, mode] of [
      ["l", "light"],
      ["d", "dark"],
    ] as const) {
      const tint = fallbacks[`--glass-${prefix}-tint`]!.split(" ").map(
        (channel) => Number(channel) / 255,
      );
      const sky = ["sky-1", "sky-2", "sky-3", "sky-deep", "sky-glow"].map((name) =>
        saturate(rgbFromHex(fallbacks[`--glass-${prefix}-${name}`]!), GLASS_FROST_SATURATION),
      );
      for (const pane of PANES) {
        const alpha = Number(fallbacks[`--glass-${prefix}-${pane}-alpha`]);
        for (const backdrop of sky) {
          const surface = over(tint as [number, number, number], alpha, backdrop);
          const colors = look[mode].colors;
          expect(contrastRatio(rgbFromHex(colors.text), surface)).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(rgbFromHex(colors.textMuted), surface)).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it("stays readable at the clearest setting in every preset, and over the Mac's vibrancy", () => {
    for (const preset of GLASS_PRESETS) {
      for (const clarity of [GLASS_CLARITY.min, GLASS_CLARITY.default, GLASS_CLARITY.max]) {
        const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset: preset.id, clarity });
        for (const mode of APPEARANCES) {
          expectReadable(look[mode], mode);
          expectReadable(look[mode], mode, true);
        }
      }
    }
  });

  it("stays readable for custom picks, however dark or bright the sky", () => {
    for (const sky of [
      ["#000000", "#ffffff"],
      ["#1f3a2a", "#3d0b0b", "#101010"],
      ["#ffff00", "#ff00ff", "#00ffff"],
      ["#ffffff", "#ffffff"],
    ]) {
      const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, sky, clarity: GLASS_CLARITY.max });
      for (const mode of APPEARANCES) {
        expectReadable(look[mode], mode);
        expectReadable(look[mode], mode, true);
      }
    }
  });

  it("makes clearer glass for a higher transparency setting", () => {
    const frosted = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, clarity: GLASS_CLARITY.min });
    const clear = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, clarity: GLASS_CLARITY.max });
    for (const mode of APPEARANCES) {
      for (const pane of PANES) {
        expect(clear[mode].alphas[pane]).toBeLessThanOrEqual(frosted[mode].alphas[pane]);
      }
    }
    expect(clear.light.alphas.sidebar).toBeLessThan(frosted.light.alphas.sidebar);
  });
});

describe("Glass over the Mac's vibrancy", () => {
  /* A mid-grey desktop under the light material, and the dark material over the same. */
  const MATERIAL: Record<GlassAppearance, Rgb> = {
    light: rgbFromHex("#e2e1d9"),
    dark: rgbFromHex("#5c5c5a"),
  };
  const paneOver = (look: GlassModeLook, mode: GlassAppearance, pane: keyof GlassPaneAlphas) =>
    over(
      rgbFromHex(look.vibrancy.tint),
      look.vibrancy.alphas[pane],
      over(rgbFromHex(look.vibrancy.sky[1]), GLASS_VIBRANCY_WASH[mode], MATERIAL[mode]),
    );

  it("keeps the sidebar a step clearer than the workspace", () => {
    for (const preset of GLASS_PRESETS) {
      for (const clarity of [GLASS_CLARITY.min, GLASS_CLARITY.default, GLASS_CLARITY.max]) {
        const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset: preset.id, clarity });
        for (const mode of APPEARANCES) {
          const { sidebar, workspace, dense } = look[mode].vibrancy.alphas;
          expect(workspace - sidebar, `${preset.id} ${mode} ${clarity}`).toBeGreaterThanOrEqual(
            0.06 - 1e-9,
          );
          expect(dense).toBeGreaterThanOrEqual(workspace);
        }
      }
    }
  });

  it("lets the desktop show through and keeps the preset's color in view", () => {
    for (const preset of GLASS_PRESETS.filter(({ id }) => id !== "graphite")) {
      const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset: preset.id });
      for (const mode of APPEARANCES) {
        const { sidebar, workspace } = look[mode].vibrancy.alphas;
        // The share of the window that is the desktop itself, under the wash and the tint.
        const desktop = (alpha: number) => (1 - alpha) * (1 - GLASS_VIBRANCY_WASH[mode]);
        expect(desktop(sidebar), `${preset.id} ${mode}`).toBeGreaterThanOrEqual(0.3);
        expect(desktop(workspace), `${preset.id} ${mode}`).toBeGreaterThanOrEqual(0.25);
        // Take four measured about 0.012 here: a grey wash. The preset's hue now carries.
        const chroma = toOklch(paneOver(look[mode], mode, "sidebar")).c;
        expect(chroma, `${preset.id} ${mode}`).toBeGreaterThanOrEqual(
          mode === "light" ? 0.03 : 0.025,
        );
      }
    }
  });
});

describe("Glass accent", () => {
  /** Every surface text can sit on in one appearance: solid colors and each pane's glass. */
  function textGrounds(look: GlassModeLook, mode: GlassAppearance): Rgb[] {
    const { colors } = look;
    const solid = [
      colors.canvas,
      colors.surface,
      colors.surfaceRaised,
      colors.surfaceOverlay,
      colors.secondary,
      colors.muted,
      colors.sidebar,
      colors.sidebarRowSelected,
      colors.accentSurface,
    ].map(rgbFromHex);
    const glass = PANES.flatMap((pane) => [
      ...worstSurfaces(look, mode, pane),
      ...worstSurfaces(look, mode, pane, true),
    ]);
    return [...solid, ...glass];
  }

  const PICKS = [
    "#757575",
    "#767676",
    "#808080",
    "#ffffff",
    "#000000",
    "#ffcc00",
    "#00ff00",
    "#f6d8c4",
    "#e7c0d5",
    "#ff3366",
    "#7b3f78",
    "#1f1828",
  ];

  it("keeps text on an accent fill at 4.5:1 at rest, on hover and on a button's hover", () => {
    for (const accent of PICKS) {
      const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, accent });
      for (const mode of APPEARANCES) {
        const { colors } = look[mode];
        const ink = rgbFromHex(colors.messageActionForeground);
        const fill = rgbFromHex(colors.messageAction);
        const states = [
          fill,
          rgbFromHex(colors.messageActionHover),
          // A stock button's hover: the fill at 90% over whatever is under it.
          ...textGrounds(look[mode], mode).map((ground) => over(fill, 0.9, ground)),
        ];
        for (const state of states) {
          expect(contrastRatio(ink, state), `${accent} ${mode}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("moves a mid-grey send button away from its ink on hover", () => {
    // Review case: #757575 held 4.61:1 at rest and fell to 3.59:1 on hover.
    const { colors } = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, accent: "#757575" }).light;
    const ink = rgbFromHex(colors.messageActionForeground);
    const rest = contrastRatio(ink, rgbFromHex(colors.messageAction));
    const hover = contrastRatio(ink, rgbFromHex(colors.messageActionHover));
    expect(hover).toBeGreaterThanOrEqual(rest);
  });

  it("gives accent text and icons a shade that keeps 4.5:1 wherever they sit", () => {
    for (const accent of PICKS) {
      const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, accent });
      for (const mode of APPEARANCES) {
        const { colors } = look[mode];
        const text = rgbFromHex(colors.accent);
        for (const ground of textGrounds(look[mode], mode)) {
          expect(contrastRatio(text, ground), `${accent} ${mode}`).toBeGreaterThanOrEqual(4.5);
          // An accent badge: the label on a 10% wash of the fill.
          const badge = over(rgbFromHex(colors.messageAction), 0.1, ground);
          expect(contrastRatio(text, badge), `${accent} ${mode}`).toBeGreaterThanOrEqual(4.5);
        }
        // The focus ring is the same shade, so it shows on every surface too.
        expect(colors.focus).toBe(colors.accent);
      }
    }
    // Review case: a white accent no longer makes "Default" labels vanish in light Glass.
    const white = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, accent: "#ffffff" }).light.colors;
    expect(white.messageAction).toBe("#ffffff");
    expect(relativeLuminance(rgbFromHex(white.accent))).toBeLessThan(0.1);
  });

  it("derives text on the accent that keeps 4.5:1, for any accent", () => {
    const accents = [
      "#7b3f78",
      "#808080",
      "#767676",
      "#ffcc00",
      "#00ff00",
      "#1f1828",
      "#ffffff",
      "#000000",
      "#2f55d4",
      "#ff3366",
    ];
    for (const accent of accents) {
      const ink = accentInk(accent);
      expect(contrastRatio(rgbFromHex(ink), rgbFromHex(accent))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("applies a custom accent to both appearances, with readable ink in each", () => {
    const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, accent: "#ffcc00" });
    // The pick fills solid controls as is; accent text takes a deeper shade of the same hue.
    expect(look.light.colors.messageAction).toBe("#ffcc00");
    const pickHue = toOklch(rgbFromHex("#ffcc00")).h;
    expect(Math.abs(toOklch(rgbFromHex(look.light.colors.accent)).h - pickHue)).toBeLessThan(8);
    for (const mode of APPEARANCES) {
      const colors = look[mode].colors;
      expect(
        contrastRatio(rgbFromHex(colors.accentForeground), rgbFromHex(colors.accent)),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(rgbFromHex(colors.messageActionForeground), rgbFromHex(colors.messageAction)),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(rgbFromHex(colors.updateForeground), rgbFromHex(colors.canvas)),
      ).toBeGreaterThanOrEqual(4.5);
    }
    // The dark accent keeps the hue and turns light enough for a dark window.
    expect(toOklch(rgbFromHex(look.dark.colors.messageAction)).l).toBeGreaterThanOrEqual(0.78);
    expect(toOklch(rgbFromHex(look.dark.colors.accent)).l).toBeGreaterThanOrEqual(0.78);
  });

  it("keeps every preset's solid surfaces readable, for Reduce Transparency", () => {
    for (const preset of GLASS_PRESETS) {
      const look = resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset: preset.id });
      for (const mode of APPEARANCES) {
        const colors = look[mode].colors;
        const on = (text: string, ground: string) =>
          contrastRatio(rgbFromHex(text), rgbFromHex(ground));
        expect(on(colors.text, colors.canvas)).toBeGreaterThanOrEqual(7);
        expect(on(colors.textMuted, colors.canvas)).toBeGreaterThanOrEqual(4.5);
        expect(on(colors.sidebarMutedForeground, colors.sidebar)).toBeGreaterThanOrEqual(4.5);
        expect(on(colors.placeholder, colors.surfaceRaised)).toBeGreaterThanOrEqual(4.5);
        expect(on(colors.accentSurfaceForeground, colors.accentSurface)).toBeGreaterThanOrEqual(
          4.5,
        );
      }
    }
  });
});

describe("Glass custom properties", () => {
  it("are exactly the names glass.css reads, each with a value the boot script accepts", () => {
    for (const preset of GLASS_PRESETS) {
      const variables = glassCssVariables(
        resolveGlassLook({ ...DEFAULT_GLASS_PICKS, preset: preset.id }),
      );
      expect(Object.keys(variables).toSorted()).toEqual([...GLASS_CSS_VARIABLE_NAMES].toSorted());
      expect(isGlassCssVariableSet(variables)).toBe(true);
    }
    for (const name of GLASS_CSS_VARIABLE_NAMES) {
      expect(glassCss).toContain(name === "--glass-frost-blur" ? name : `var(${name},`);
    }
  });
});
