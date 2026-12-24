import type { ThemeColorRole, ThemeColors } from "../themePalettes.ts";

import {
  contrastRatio,
  fromOklch,
  mixOklab,
  normalizeHex,
  over,
  relativeLuminance,
  rgbFromHex,
  saturate,
  toHex,
  toOklch,
  type Rgb,
} from "./glassColor.ts";
import { GLASS_DARK_COLORS, GLASS_LIGHT_COLORS } from "./glassPalette.ts";

/*
 * Presets and custom picks, resolved into the sky, each pane's tint and the theme colors. A pane's
 * tint never drops below what keeps all text at 4.5:1 over the worst sky color it can sit on, so no
 * pick can make text unreadable. Quiet text moves toward the body color before the tint grows.
 */

export type GlassAppearance = "light" | "dark";

const GLASS_PRESET_IDS = ["dusk", "rosewood", "amber", "sage", "orchard", "graphite"] as const;
export type GlassPresetId = (typeof GLASS_PRESET_IDS)[number];

type SkyStops = readonly [string, string, string];

export type GlassPreset = Readonly<{
  id: GlassPresetId;
  name: string;
  /** The sky top to bottom, and the accent, in light appearance. */
  light: Readonly<{ sky: SkyStops; accent: string }>;
  /** The dark accent; the night sky is derived from the light one unless a preset tunes it. */
  dark: Readonly<{ accent: string; sky?: SkyStops }>;
}>;

/* Names are proper names, untranslated like theme names. No preset uses blue. */
export const GLASS_PRESETS: ReadonlyArray<GlassPreset> = [
  {
    id: "dusk",
    name: "Dusk",
    light: { sky: ["#c9b3dc", "#e7c0d5", "#f6d8c4"], accent: "#7b3f78" },
    dark: { accent: "#d9a9d4", sky: ["#170f1f", "#34203a", "#6f3f45"] },
  },
  {
    id: "rosewood",
    name: "Rosewood",
    light: { sky: ["#e2b3c3", "#d4a2bc", "#f1d0c8"], accent: "#8c2f4f" },
    dark: { accent: "#f0a8c0" },
  },
  {
    id: "amber",
    name: "Amber",
    light: { sky: ["#f1cd8c", "#f0b48e", "#f6dcc8"], accent: "#86401a" },
    dark: { accent: "#f2b56b" },
  },
  {
    id: "sage",
    name: "Sage",
    light: { sky: ["#b6c8ab", "#d6dfc5", "#ece2cb"], accent: "#3f5d3a" },
    dark: { accent: "#a9cf9c" },
  },
  {
    id: "orchard",
    name: "Orchard",
    light: { sky: ["#f2bb9f", "#ebb2bb", "#bfd0ae"], accent: "#6e2f3f" },
    dark: { accent: "#f0a3a8" },
  },
  {
    id: "graphite",
    name: "Graphite",
    light: { sky: ["#c8c4c9", "#dcd8d6", "#b8b4bd"], accent: "#2c2830" },
    // A true neutral: the derived night sky picked up a violet cast over the Mac's grey material.
    dark: { accent: "#e6e0e8", sky: ["#131313", "#232222", "#363535"] },
  },
];

const DEFAULT_GLASS_PRESET_ID: GlassPresetId = "dusk";

export function isGlassPresetId(value: unknown): value is GlassPresetId {
  return typeof value === "string" && (GLASS_PRESET_IDS as ReadonlyArray<string>).includes(value);
}

export function getGlassPreset(id: GlassPresetId): GlassPreset {
  return GLASS_PRESETS.find((preset) => preset.id === id) ?? GLASS_PRESETS[0]!;
}

export const GLASS_CLARITY = { min: 0, max: 100, default: 70 } as const;
export const GLASS_BLUR = { min: 8, max: 56, default: 28 } as const;

/** What a person chose. `sky` and `accent` are null while they follow the preset. */
export type GlassPicks = Readonly<{
  preset: GlassPresetId;
  /** Two or three hex colors, top to bottom. */
  sky: ReadonlyArray<string> | null;
  accent: string | null;
  /** 0 is the most frosted glass, 100 the clearest that keeps text readable. */
  clarity: number;
  /** Frost blur in CSS pixels. */
  blur: number;
}>;

export const DEFAULT_GLASS_PICKS: GlassPicks = {
  preset: DEFAULT_GLASS_PRESET_ID,
  sky: null,
  accent: null,
  clarity: GLASS_CLARITY.default,
  blur: GLASS_BLUR.default,
};

export type GlassPaneAlphas = Readonly<{ sidebar: number; workspace: number; dense: number }>;

/**
 * The Mac app with native vibrancy: the desktop shows through the window, greyed and blurred by
 * the system material. The sky becomes a wash over it, more colorful than the web sky so the
 * preset still reads through the grey, and each pane lays a light tint of the preset's hue on top.
 */
export type GlassVibrancyLook = Readonly<{
  sky: SkyStops;
  glow: string;
  tint: string;
  alphas: GlassPaneAlphas;
}>;

export type GlassModeLook = Readonly<{
  sky: SkyStops;
  /** A deeper patch of the middle color, so the frost has shapes to soften. */
  deep: string;
  /** A soft light in the sky: the sun in light appearance, the horizon at night. */
  glow: string;
  /** The color each pane lays over its frost. */
  tint: string;
  alphas: GlassPaneAlphas;
  vibrancy: GlassVibrancyLook;
  colors: ThemeColors;
}>;

export type GlassLook = Readonly<{ light: GlassModeLook; dark: GlassModeLook; blur: number }>;

/* How much more colorful the sky is painted, as frosted glass shows it; glass.css uses the same number. */
export const GLASS_FROST_SATURATION = 1.5;
/* The white sheen along each pane's top edge, by appearance. */
const SHEEN_ALPHA: Record<GlassAppearance, number> = { light: 0.4, dark: 0.05 };
/* How strongly the sky tints the native vibrancy material on the Mac; glass.css's --glass-wash. */
export const GLASS_VIBRANCY_WASH: Record<GlassAppearance, number> = { light: 0.58, dark: 0.5 };
/* How much more colorful the sky is painted over vibrancy, against the material's grey. */
const VIBRANCY_SKY_CHROMA: Record<GlassAppearance, number> = { light: 1.55, dark: 2.6 };
/*
 * The range the macOS under-window material spans over any desktop (it is never fully clear). The
 * Mac check confirms these; they bound the pane tints over vibrancy.
 */
const VIBRANCY_MATERIAL: Record<GlassAppearance, ReadonlyArray<string>> = {
  light: ["#8f8f8f", "#f2f2f2"],
  dark: ["#1e1e1e", "#6a6a6a"],
};

/* All text needs 4.5:1; the margin absorbs rounding in the browser. */
const BODY_CONTRAST = 4.6;
const QUIET_LIMIT = 0.55;

type PaneRange = Record<keyof GlassPaneAlphas, readonly [number, number]>;

/*
 * Tint per pane at the frosted end (clarity 0) and the clear end (clarity 100), before the floor.
 * Dark glass is smoked: a near-black tint, laid on thicker over the workspace than the sidebar, so
 * the reading surface sits deeper than the list beside it and quiet text can stay quiet.
 */
const PANE_RANGE: Record<GlassAppearance, PaneRange> = {
  light: { sidebar: [0.8, 0.04], workspace: [0.86, 0.14], dense: [0.94, 0.42] },
  dark: { sidebar: [0.8, 0.26], workspace: [0.88, 0.42], dense: [0.95, 0.58] },
};
/*
 * Over vibrancy the material already frosts the desktop, so the panes need little tint. The
 * slider eases toward the clear end, and the sidebar stays a step clearer than the workspace.
 */
const VIBRANCY_PANE_RANGE: Record<GlassAppearance, PaneRange> = {
  light: { sidebar: [0.75, 0], workspace: [0.8, 0.1], dense: [0.94, 0.45] },
  dark: { sidebar: [0.75, 0.36], workspace: [0.85, 0.46], dense: [0.95, 0.58] },
};
const VIBRANCY_SIDEBAR_STEP = 0.06;
/* A stock button's hover paints the fill at 90% over whatever is under it. */
const FILL_HOVER_ALPHA = 0.9;
/* An accent label often sits on a faint wash of the fill (bg-primary/10 badges). */
const ACCENT_WASH_ALPHA = 0.12;
const HOVER_SHIFT = 0.06;
const HOUSE_INK = "#1f1828";

const DUSK = getGlassPreset("dusk");
const WHITE: Rgb = [1, 1, 1];

const ACCENT_ROLES = new Set<ThemeColorRole>([
  "accent",
  "accentForeground",
  "focus",
  "update",
  "updateForeground",
  "updateSurface",
  "accentSurface",
  "accentSurfaceForeground",
  "messageAction",
  "messageActionForeground",
  "messageActionHover",
  "terminalCursor",
  "terminalSelection",
]);
/* Status and search colors keep their meaning in every preset. */
const FIXED_ROLES = new Set<ThemeColorRole>([
  "error",
  "errorForeground",
  "errorSurface",
  "warning",
  "warningForeground",
  "warningSurface",
  "searchMatchBackground",
  "searchMatchForeground",
  "searchMatchActiveBackground",
  "searchMatchActiveForeground",
]);

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const lerp = (from: number, to: number, amount: number) => from + (to - from) * amount;
const ceil2 = (value: number) => Math.ceil(value * 100 - 1e-9) / 100;

function threeStops(sky: ReadonlyArray<string>): SkyStops {
  const stops = sky.map((color) => normalizeHex(color) ?? "#000000");
  if (stops.length >= 3) return [stops[0]!, stops[1]!, stops[2]!];
  const first = stops[0] ?? "#000000";
  const last = stops[1] ?? first;
  return [first, toHex(mixOklab(rgbFromHex(first), rgbFromHex(last), 0.5)), last];
}

/** The sky's hue and how colorful it is, from the chroma-weighted mean of its stops. */
function skyCharacter(sky: SkyStops): { hue: number; chroma: number } {
  let x = 0;
  let y = 0;
  let chroma = 0;
  for (const stop of sky) {
    const lch = toOklch(rgbFromHex(stop));
    x += lch.c * Math.cos((lch.h * Math.PI) / 180);
    y += lch.c * Math.sin((lch.h * Math.PI) / 180);
    chroma += lch.c;
  }
  const hue = (((Math.atan2(y, x) * 180) / Math.PI) % 360) + 360;
  return { hue: hue % 360, chroma: chroma / sky.length };
}

/** The same hues at night: dark at the top, a warmer glow toward the horizon. */
function deriveNightSky(lightSky: SkyStops): SkyStops {
  const lightness = [0.19, 0.28, 0.38] as const;
  return lightSky.map((stop, index) => {
    const lch = toOklch(rgbFromHex(stop));
    // Yellows and ambers turn olive and brown when dark, so they keep less color at night.
    const cap = lch.h >= 40 && lch.h <= 120 ? 0.045 : 0.075;
    return toHex(fromOklch({ l: lightness[index]!, c: Math.min(lch.c * 1.05, cap), h: lch.h }));
  }) as unknown as SkyStops;
}

/** A light accent for dark appearance with the same hue as the picked one. */
function deriveNightAccent(accent: string): string {
  const lch = toOklch(rgbFromHex(accent));
  return toHex(fromOklch({ l: clamp(lch.l, 0.78, 0.86), c: Math.min(lch.c, 0.13), h: lch.h }));
}

function deepOf(sky: SkyStops, mode: GlassAppearance): string {
  const mid = toOklch(rgbFromHex(sky[1]));
  if (mode === "light") {
    return toHex(fromOklch({ l: mid.l * 0.85, c: Math.min(mid.c * 1.35 + 0.01, 0.2), h: mid.h }));
  }
  const top = toOklch(rgbFromHex(sky[0]));
  return toHex(fromOklch({ l: 0.13, c: Math.min(top.c, 0.05), h: top.h }));
}

function glowOf(sky: SkyStops, mode: GlassAppearance): string {
  if (mode === "light") return toHex(mixOklab(rgbFromHex(sky[0]), WHITE, 0.65));
  const bottom = toOklch(rgbFromHex(sky[2]));
  return toHex(fromOklch({ l: 0.38, c: Math.min(bottom.c * 1.2, 0.1), h: bottom.h }));
}

function tintOf(mode: GlassAppearance, hue: number, chroma: number, isDusk: boolean): string {
  if (isDusk) return mode === "light" ? "#fffbff" : "#0c0810";
  return mode === "light"
    ? toHex(fromOklch({ l: 0.99, c: Math.min(chroma * 0.15, 0.012), h: hue }))
    : toHex(fromOklch({ l: 0.14, c: Math.min(chroma * 0.4, 0.022), h: hue }));
}

/** The pane tint over vibrancy: a light (or deep) shade of the sky's hue, never plain white. */
function vibrancyTintOf(mode: GlassAppearance, hue: number, chroma: number): string {
  return mode === "light"
    ? toHex(fromOklch({ l: 0.965, c: Math.min(chroma * 0.9, 0.045), h: hue }))
    : toHex(fromOklch({ l: 0.12, c: Math.min(chroma * 0.9, 0.035), h: hue }));
}

/** A sky color made more colorful for the wash over the Mac's grey material. */
function vibrancyWashOf(hex: string, mode: GlassAppearance): string {
  const lch = toOklch(rgbFromHex(hex));
  return toHex(fromOklch({ ...lch, c: lch.c * VIBRANCY_SKY_CHROMA[mode] }));
}

function retint(hex: string, hue: number, chromaScale: number): string {
  const lch = toOklch(rgbFromHex(hex));
  if (lch.c < 0.004) return hex;
  return toHex(fromOklch({ l: lch.l, c: lch.c * chromaScale, h: hue }));
}

function shiftLightness(color: Rgb, delta: number): Rgb {
  const lch = toOklch(color);
  return fromOklch({ ...lch, l: clamp(lch.l + delta, 0, 1) });
}

/** The text color on a fill: the house ink or white, else pure black or white for 4.5:1. */
export function accentInk(accent: string, darkInk = HOUSE_INK, lightInk = "#ffffff"): string {
  const fill = rgbFromHex(accent);
  const dark = contrastRatio(rgbFromHex(darkInk), fill);
  const light = contrastRatio(rgbFromHex(lightInk), fill);
  if (Math.max(dark, light) >= 4.5) return dark >= light ? darkInk : lightInk;
  return contrastRatio([0, 0, 0], fill) >= contrastRatio(WHITE, fill) ? "#000000" : "#ffffff";
}

/** The base colors with the preset's hue on the neutrals; the accent roles come later. */
function neutralColorsFor(
  mode: GlassAppearance,
  neutral: { hue: number; chromaScale: number } | null,
): Record<ThemeColorRole, string> {
  const base = mode === "light" ? GLASS_LIGHT_COLORS : GLASS_DARK_COLORS;
  const colors = { ...base } as Record<ThemeColorRole, string>;
  if (neutral) {
    for (const role of Object.keys(colors) as ThemeColorRole[]) {
      if (ACCENT_ROLES.has(role) || FIXED_ROLES.has(role)) continue;
      colors[role] = retint(colors[role], neutral.hue, neutral.chromaScale);
    }
  }
  return colors;
}

/* Solid colors text can sit on, besides the panes' own glass. */
const SOLID_SURFACE_ROLES: ReadonlyArray<ThemeColorRole> = [
  "canvas",
  "chrome",
  "toolbar",
  "toolbarControl",
  "toolbarControlHover",
  "surface",
  "surfaceRaised",
  "surfaceOverlay",
  "secondary",
  "muted",
  "messageSurface",
  "codeBackground",
  "terminalBackground",
  "sidebar",
  "sidebarControlSurface",
  "sidebarRowHover",
  "sidebarRowActive",
  "sidebarRowSelected",
  "accentSurface",
  "updateSurface",
];

type AccentFill = Readonly<{ fill: string; ink: string; hover: string }>;

/**
 * A solid accent fill (send, CTAs, switches) and its ink. The ink keeps 4.5:1 at rest, on the
 * fill's own hover (which moves away from the ink), and through a stock button's hover, the fill
 * at 90% over any surface. A mid-tone no ink can hold that well moves a little away from its ink.
 */
function accentFill(pick: string, surfaces: ReadonlyArray<Rgb>): AccentFill {
  const pickLch = toOklch(rgbFromHex(pick));
  const score = (fill: Rgb, ink: string) => {
    const inkRgb = rgbFromHex(ink);
    const away = relativeLuminance(inkRgb) > 0.5 ? -HOVER_SHIFT : HOVER_SHIFT;
    const awayHover = shiftLightness(fill, away);
    // White or black cannot move further from its ink, so its hover steps toward it instead.
    const hover = toHex(awayHover) === toHex(fill) ? shiftLightness(fill, -away) : awayHover;
    const states = [fill, hover, ...surfaces.map((s) => over(fill, FILL_HOVER_ALPHA, s))];
    return { ink, hover, min: Math.min(...states.map((state) => contrastRatio(inkRgb, state))) };
  };
  const result = (fill: Rgb, best: ReturnType<typeof score>): AccentFill => ({
    fill: toHex(fill),
    ink: best.ink,
    hover: toHex(best.hover),
  });

  const pickRgb = rgbFromHex(pick);
  const house = [score(pickRgb, HOUSE_INK), score(pickRgb, "#ffffff")]
    .filter((candidate) => candidate.min >= BODY_CONTRAST)
    .sort((a, b) => b.min - a.min)[0];
  if (house) return result(pickRgb, house);
  const plain = [score(pickRgb, "#000000"), score(pickRgb, "#ffffff")].sort(
    (a, b) => b.min - a.min,
  )[0]!;
  if (plain.min >= BODY_CONTRAST) return result(pickRgb, plain);
  const direction = relativeLuminance(rgbFromHex(plain.ink)) > 0.5 ? -1 : 1;
  for (let step = 1; step <= 100; step += 1) {
    const fill = fromOklch({ ...pickLch, l: clamp(pickLch.l + direction * step * 0.01, 0, 1) });
    const candidate = score(fill, plain.ink);
    if (candidate.min >= BODY_CONTRAST) return result(fill, candidate);
  }
  return result(
    direction < 0 ? [0, 0, 0] : WHITE,
    score(direction < 0 ? [0, 0, 0] : WHITE, plain.ink),
  );
}

/**
 * The accent for text and icons: the pick, darker in light appearance or lighter in dark, until
 * text in it keeps 4.5:1 on every surface it can sit on, including a faint wash of the fill (an
 * accent badge).
 */
function readableAccent(
  pick: string,
  mode: GlassAppearance,
  surfaces: ReadonlyArray<Rgb>,
  fill: string,
): string {
  const lch = toOklch(rgbFromHex(pick));
  const direction = mode === "light" ? -1 : 1;
  const fillRgb = rgbFromHex(fill);
  const grounds = surfaces.flatMap((surface) => [
    surface,
    over(fillRgb, ACCENT_WASH_ALPHA, surface),
  ]);
  const readable = (color: Rgb) =>
    grounds.every((ground) => contrastRatio(color, ground) >= BODY_CONTRAST);
  for (let step = 0; step <= 100; step += 1) {
    const candidate = fromOklch({ ...lch, l: clamp(lch.l + direction * step * 0.01, 0, 1) });
    if (readable(candidate)) return toHex(candidate);
  }
  return direction < 0 ? "#000000" : "#ffffff";
}

type Ink = Readonly<{ color: Rgb; minimum: number }>;
type Overlay = Readonly<{ color: Rgb; alpha: number }>;

/** The least tint (in hundredths) that keeps every ink readable over every backdrop and overlay. */
function paneFloor(
  backdrops: ReadonlyArray<Rgb>,
  tint: Rgb,
  inks: ReadonlyArray<Ink>,
  overlays: ReadonlyArray<Overlay>,
): number {
  const inkLuminances = inks.map((ink) => ({
    luminance: relativeLuminance(ink.color),
    minimum: ink.minimum,
  }));
  const readableOn = (surface: Rgb) => {
    const luminance = relativeLuminance(surface);
    return inkLuminances.every(
      (ink) =>
        (Math.max(ink.luminance, luminance) + 0.05) / (Math.min(ink.luminance, luminance) + 0.05) >=
        ink.minimum,
    );
  };
  for (let step = 0; step <= 100; step += 1) {
    const alpha = step / 100;
    const readable = backdrops.every((backdrop) => {
      const pane = over(tint, alpha, backdrop);
      return (
        readableOn(pane) &&
        overlays.every((overlay) => readableOn(over(overlay.color, overlay.alpha, pane)))
      );
    });
    if (readable) return alpha;
  }
  return 1;
}

/** Every color a pane's frost can show of the sky, after the frost's saturate filter. */
export function frostBackdrops(look: Pick<GlassModeLook, "sky" | "deep" | "glow">): Rgb[] {
  return [...look.sky, look.deep, look.glow].map((color) =>
    saturate(rgbFromHex(color), GLASS_FROST_SATURATION),
  );
}

/**
 * The native material at its extremes, washed with the sky as glass.css paints it there: the sky
 * gradient, and the glow over it where they overlap.
 */
export function vibrancyBackdrops(
  vibrancy: Pick<GlassVibrancyLook, "sky" | "glow">,
  mode: GlassAppearance,
): Rgb[] {
  const wash = GLASS_VIBRANCY_WASH[mode];
  const glow = rgbFromHex(vibrancy.glow);
  return VIBRANCY_MATERIAL[mode].flatMap((material) =>
    vibrancy.sky.flatMap((color) => {
      const sky = over(rgbFromHex(color), wash, rgbFromHex(material));
      return [sky, over(glow, wash, sky)];
    }),
  );
}

/** Row highlights and the top sheen that sit on a pane, by appearance. */
export function paneOverlays(mode: GlassAppearance, colors: ThemeColors): Overlay[] {
  return mode === "light"
    ? [{ color: rgbFromHex(colors.text), alpha: 0.09 }]
    : [
        { color: WHITE, alpha: 0.09 },
        { color: WHITE, alpha: SHEEN_ALPHA.dark },
      ];
}

const QUIET_ROLES = [
  "textMuted",
  "mutedForeground",
  "secondaryLabel",
  "sidebarMutedForeground",
  "placeholder",
] as const;

const inksOf = (colors: ReadonlyArray<string>): Ink[] =>
  colors.map((color) => ({ color: rgbFromHex(color), minimum: BODY_CONTRAST }));

const bodyInks = (colors: ThemeColors) => inksOf([colors.text, colors.sidebarForeground]);

const paneInks = (colors: ThemeColors) => [
  ...bodyInks(colors),
  ...inksOf(QUIET_ROLES.map((role) => colors[role])),
];

function quietInk(quiet: string, body: string, surfaces: ReadonlyArray<Rgb>): string {
  for (let amount = 0; amount < QUIET_LIMIT; amount += 0.05) {
    const ink = mixOklab(rgbFromHex(quiet), rgbFromHex(body), amount);
    if (surfaces.every((surface) => contrastRatio(ink, surface) >= BODY_CONTRAST))
      return toHex(ink);
  }
  return toHex(mixOklab(rgbFromHex(quiet), rgbFromHex(body), QUIET_LIMIT));
}

function paneAlphas(
  range: PaneRange,
  clarity: number,
  floor: (pane: keyof GlassPaneAlphas) => number,
  ease: (amount: number) => number = (amount) => amount,
): GlassPaneAlphas {
  const amount = ease(clamp(clarity, GLASS_CLARITY.min, GLASS_CLARITY.max) / GLASS_CLARITY.max);
  const alpha = (pane: keyof GlassPaneAlphas) =>
    ceil2(Math.max(floor(pane), lerp(range[pane][0], range[pane][1], amount)));
  return { sidebar: alpha("sidebar"), workspace: alpha("workspace"), dense: alpha("dense") };
}

function vibrancyAlphas(
  mode: GlassAppearance,
  clarity: number,
  floor: (pane: keyof GlassPaneAlphas) => number,
) {
  const range = VIBRANCY_PANE_RANGE[mode];
  const eased = paneAlphas(range, clarity, floor, (amount) => 1 - (1 - amount) ** 2);
  const workspace = Math.min(
    1,
    Math.max(eased.workspace, ceil2(eased.sidebar + VIBRANCY_SIDEBAR_STEP)),
  );
  return { sidebar: eased.sidebar, workspace, dense: Math.max(eased.dense, workspace) };
}

/** Every color text can land on over each pane's glass. */
function glassSurfaces(
  panes: ReadonlyArray<{ backdrops: ReadonlyArray<Rgb>; tint: Rgb; alphas: GlassPaneAlphas }>,
  overlays: ReadonlyArray<Overlay>,
): Rgb[] {
  return panes.flatMap(({ backdrops, tint, alphas }) =>
    [alphas.sidebar, alphas.workspace, alphas.dense].flatMap((alpha) =>
      backdrops.flatMap((backdrop) => {
        const pane = over(tint, alpha, backdrop);
        return [pane, ...overlays.map((overlay) => over(overlay.color, overlay.alpha, pane))];
      }),
    ),
  );
}

function resolveMode(
  mode: GlassAppearance,
  sky: SkyStops,
  accent: string,
  clarity: number,
  isDusk: boolean,
  character: { hue: number; chroma: number },
): GlassModeLook {
  const duskChroma = skyCharacter(DUSK.light.sky).chroma;
  const neutral = isDusk
    ? null
    : { hue: character.hue, chromaScale: clamp(character.chroma / duskChroma, 0.2, 1.4) };
  const colors = neutralColorsFor(mode, neutral);
  const accentRgb = rgbFromHex(accent);
  const surface = toHex(
    mixOklab(rgbFromHex(colors.canvas), accentRgb, mode === "light" ? 0.16 : 0.24),
  );
  colors.accentSurface = surface;
  colors.updateSurface = surface;
  colors.accentSurfaceForeground = colors.text;
  colors.terminalSelection = toHex(
    mixOklab(rgbFromHex(colors.terminalBackground), accentRgb, 0.25),
  );

  const shape = { sky, deep: deepOf(sky, mode), glow: glowOf(sky, mode) };
  const tint = tintOf(mode, character.hue, character.chroma, isDusk);
  const tintRgb = rgbFromHex(tint);
  const overlays = paneOverlays(mode, colors);
  const frost = frostBackdrops(shape);
  const vibrancyShape = {
    sky: sky.map((color) => vibrancyWashOf(color, mode)) as unknown as SkyStops,
    glow: vibrancyWashOf(shape.glow, mode),
    tint: vibrancyTintOf(mode, character.hue, character.chroma),
  };
  const vibrancyTintRgb = rgbFromHex(vibrancyShape.tint);
  const vibrancy = vibrancyBackdrops(vibrancyShape, mode);
  const alphasFor = (inks: typeof paneInks) => {
    const floorOver = (backdrops: ReadonlyArray<Rgb>, paneTint: Rgb) => () =>
      paneFloor(backdrops, paneTint, inks(colors), overlays);
    return {
      frost: paneAlphas(PANE_RANGE[mode], clarity, floorOver(frost, tintRgb)),
      vibrancy: vibrancyAlphas(mode, clarity, floorOver(vibrancy, vibrancyTintRgb)),
    };
  };
  const panesAt = (at: ReturnType<typeof alphasFor>) => [
    { backdrops: frost, tint: tintRgb, alphas: at.frost },
    { backdrops: vibrancy, tint: vibrancyTintRgb, alphas: at.vibrancy },
  ];
  const clearest = glassSurfaces(panesAt(alphasFor(bodyInks)), overlays);
  for (const role of QUIET_ROLES) colors[role] = quietInk(colors[role], colors.text, clearest);
  const readableAlphas = alphasFor(paneInks);
  const alphas = readableAlphas.frost;
  const vibrancyLook = { ...vibrancyShape, alphas: readableAlphas.vibrancy };

  // The pick fills solid controls as is; text and icons in the accent take a readable shade.
  const surfaces = [
    ...SOLID_SURFACE_ROLES.map((role) => rgbFromHex(colors[role])),
    ...glassSurfaces(panesAt(readableAlphas), overlays),
  ];
  const fill = accentFill(accent, surfaces);
  colors.messageAction = fill.fill;
  colors.messageActionForeground = fill.ink;
  colors.messageActionHover = fill.hover;
  const readable = readableAccent(accent, mode, surfaces, fill.fill);
  colors.accent = readable;
  colors.accentForeground = accentInk(readable);
  colors.focus = readable;
  colors.update = readable;
  colors.updateForeground = readable;
  colors.terminalCursor = readable;

  return { ...shape, tint, alphas, vibrancy: vibrancyLook, colors };
}

export function resolveGlassLook(picks: GlassPicks): GlassLook {
  const preset = getGlassPreset(picks.preset);
  const customSky = picks.sky && picks.sky.length >= 2 ? threeStops(picks.sky) : null;
  const customAccent = normalizeHex(picks.accent);
  const lightSky = customSky ?? preset.light.sky;
  const darkSky = (customSky ? null : preset.dark.sky) ?? deriveNightSky(lightSky);
  const lightAccent = customAccent ?? preset.light.accent;
  const darkAccent = customAccent ? deriveNightAccent(customAccent) : preset.dark.accent;
  const isDusk = preset.id === "dusk" && customSky === null;
  const character = skyCharacter(lightSky);
  const clarity = picks.clarity;
  return {
    light: resolveMode("light", lightSky, lightAccent, clarity, isDusk, character),
    dark: resolveMode("dark", darkSky, darkAccent, clarity, isDusk, character),
    blur: Math.round(clamp(picks.blur, GLASS_BLUR.min, GLASS_BLUR.max)),
  };
}

const rgbChannels = (hex: string) =>
  rgbFromHex(hex)
    .map((channel) => Math.round(channel * 255))
    .join(" ");

/*
 * The custom properties glass.css reads, by the check each value must pass. index.html's boot
 * script applies a saved set only when it has exactly these names, each passing its check; keep
 * the two in step (glassBoot.test.ts holds them together).
 */
const MODE_VARIABLES = {
  hex: [
    "sky-1",
    "sky-2",
    "sky-3",
    "sky-deep",
    "sky-glow",
    "vib-sky-1",
    "vib-sky-2",
    "vib-sky-3",
    "vib-sky-glow",
  ],
  rgb: ["tint", "vib-tint"],
  alpha: [
    "sidebar-alpha",
    "workspace-alpha",
    "dense-alpha",
    "vib-sidebar-alpha",
    "vib-workspace-alpha",
    "vib-dense-alpha",
  ],
} as const;
type GlassVariableKind = keyof typeof MODE_VARIABLES | "blur";

const GLASS_VARIABLE_KINDS: ReadonlyMap<string, GlassVariableKind> = new Map([
  ["--glass-frost-blur", "blur"],
  ...(["l", "d"] as const).flatMap((prefix) =>
    (Object.keys(MODE_VARIABLES) as Array<keyof typeof MODE_VARIABLES>).flatMap((kind) =>
      MODE_VARIABLES[kind].map((name) => [`--glass-${prefix}-${name}`, kind] as const),
    ),
  ),
]);

/** Every custom property Glass sets on the root, and so removes when it leaves. */
export const GLASS_CSS_VARIABLE_NAMES: ReadonlyArray<string> = [...GLASS_VARIABLE_KINDS.keys()];

const VALUE_CHECKS: Record<GlassVariableKind, (value: string) => boolean> = {
  hex: (value) => /^#[0-9a-f]{6}$/.test(value),
  rgb: (value) =>
    /^\d{1,3} \d{1,3} \d{1,3}$/.test(value) &&
    value.split(" ").every((channel) => Number(channel) <= 255),
  alpha: (value) => /^(?:0|1|0\.\d{1,2})$/.test(value),
  blur: (value) => {
    const pixels = /^(\d{1,2})px$/.exec(value)?.[1];
    return (
      pixels !== undefined && Number(pixels) >= GLASS_BLUR.min && Number(pixels) <= GLASS_BLUR.max
    );
  },
};

/** Whether a saved set of custom properties is exactly Glass's, each with a value it could hold. */
export function isGlassCssVariableSet(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length === GLASS_VARIABLE_KINDS.size &&
    entries.every(([name, raw]) => {
      const kind = GLASS_VARIABLE_KINDS.get(name);
      return kind !== undefined && typeof raw === "string" && VALUE_CHECKS[kind](raw);
    })
  );
}

/**
 * The custom properties glass.css reads, for both appearances at once (`--glass-l-*` and
 * `--glass-d-*`), so the page needs no script when the appearance flips.
 */
export function glassCssVariables(look: GlassLook): Record<string, string> {
  const variables: Record<string, string> = { "--glass-frost-blur": `${look.blur}px` };
  for (const [prefix, mode] of [
    ["l", look.light],
    ["d", look.dark],
  ] as const) {
    variables[`--glass-${prefix}-sky-1`] = mode.sky[0];
    variables[`--glass-${prefix}-sky-2`] = mode.sky[1];
    variables[`--glass-${prefix}-sky-3`] = mode.sky[2];
    variables[`--glass-${prefix}-sky-deep`] = mode.deep;
    variables[`--glass-${prefix}-sky-glow`] = mode.glow;
    variables[`--glass-${prefix}-vib-sky-1`] = mode.vibrancy.sky[0];
    variables[`--glass-${prefix}-vib-sky-2`] = mode.vibrancy.sky[1];
    variables[`--glass-${prefix}-vib-sky-3`] = mode.vibrancy.sky[2];
    variables[`--glass-${prefix}-vib-sky-glow`] = mode.vibrancy.glow;
    variables[`--glass-${prefix}-tint`] = rgbChannels(mode.tint);
    variables[`--glass-${prefix}-vib-tint`] = rgbChannels(mode.vibrancy.tint);
    variables[`--glass-${prefix}-sidebar-alpha`] = String(mode.alphas.sidebar);
    variables[`--glass-${prefix}-workspace-alpha`] = String(mode.alphas.workspace);
    variables[`--glass-${prefix}-dense-alpha`] = String(mode.alphas.dense);
    variables[`--glass-${prefix}-vib-sidebar-alpha`] = String(mode.vibrancy.alphas.sidebar);
    variables[`--glass-${prefix}-vib-workspace-alpha`] = String(mode.vibrancy.alphas.workspace);
    variables[`--glass-${prefix}-vib-dense-alpha`] = String(mode.vibrancy.alphas.dense);
  }
  return variables;
}

/** The splash colors the boot script shows before the app mounts. */
export function glassBootColors(look: GlassLook) {
  const boot = (mode: GlassModeLook) => ({
    background: mode.colors.canvas,
    foreground: mode.colors.text,
    accent: mode.colors.accent,
    chrome: mode.colors.chrome,
  });
  return { light: boot(look.light), dark: boot(look.dark) };
}

export function picksFollowPreset(picks: GlassPicks): boolean {
  return (
    picks.sky === null &&
    picks.accent === null &&
    picks.clarity === GLASS_CLARITY.default &&
    picks.blur === GLASS_BLUR.default
  );
}
