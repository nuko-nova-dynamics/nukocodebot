/** sRGB channels in 0..1. */
export type Rgb = readonly [number, number, number];
type Oklab = readonly [number, number, number];

/** The share of the Bot's color in the owner's bubble when contrast allows all of it. */
const TINT_WEIGHT = 0.22;
const TINT_STEP = 0.01;
/** WCAG AA for body text. */
const MIN_CONTRAST = 4.5;
/** Below this chroma a color reads as gray or white, so it would only dim the bubble. */
const MIN_CHROMA = 0.03;

const NUMBER = String.raw`(-?[\d.]+(?:e-?\d+)?%?|none)`;
const SPACE_FN = (name: string) =>
  new RegExp(
    String.raw`^${name}\(\s*${NUMBER}[\s,]+${NUMBER}[\s,]+${NUMBER}\s*(?:/[^)]*)?\)$`,
    "i",
  );
const RGB_RE = SPACE_FN("rgba?");
const SRGB_RE = new RegExp(
  String.raw`^color\(\s*srgb\s+${NUMBER}\s+${NUMBER}\s+${NUMBER}\s*(?:/[^)]*)?\)$`,
  "i",
);
const OKLCH_RE = SPACE_FN("oklch");
const OKLAB_RE = SPACE_FN("oklab");

function num(raw: string | undefined, percentOf: number): number {
  if (raw === undefined || raw === "none") return 0;
  return raw.endsWith("%") ? (Number.parseFloat(raw) / 100) * percentOf : Number.parseFloat(raw);
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function linearToSrgb(value: number): number {
  return value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
}

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function oklabToRgb([l, a, b]: Oklab): Rgb {
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    clamp01(linearToSrgb(4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_)),
    clamp01(linearToSrgb(-1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_)),
    clamp01(linearToSrgb(-0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_)),
  ];
}

function rgbToOklab(rgb: Rgb): Oklab {
  const [r, g, b] = rgb.map(srgbToLinear) as unknown as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/**
 * Reads the color forms a browser's computed style and Nuko's palettes use: hex, rgb(),
 * color(srgb ...), oklch() and oklab(). Anything else is null, and the chat keeps its colors.
 */
export function parseCssColor(input: string): Rgb | null {
  const text = input.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(text)?.[1];
  if (hex !== undefined) {
    return [0, 2, 4].map(
      (at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255,
    ) as unknown as Rgb;
  }
  let match = RGB_RE.exec(text);
  if (match) return [num(match[1], 255) / 255, num(match[2], 255) / 255, num(match[3], 255) / 255];
  match = SRGB_RE.exec(text);
  if (match) return [num(match[1], 1), num(match[2], 1), num(match[3], 1)];
  match = OKLCH_RE.exec(text);
  if (match) {
    const hue = (num(match[3], 360) * Math.PI) / 180;
    const chroma = num(match[2], 0.4);
    return oklabToRgb([num(match[1], 1), chroma * Math.cos(hue), chroma * Math.sin(hue)]);
  }
  match = OKLAB_RE.exec(text);
  if (match) return oklabToRgb([num(match[1], 1), num(match[2], 0.4), num(match[3], 0.4)]);
  return null;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map(srgbToLinear) as unknown as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const toHex = (rgb: Rgb) =>
  `#${rgb
    .map((channel) =>
      Math.round(clamp01(channel) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

/**
 * A color drawn on the bubble: an opaque color, or a translucent one, which depends on the bubble
 * under it and is given as its color over a surface.
 */
export type TintForeground = Rgb | ((surface: Rgb) => Rgb);

const resolveForeground = (foreground: TintForeground, surface: Rgb): Rgb =>
  typeof foreground === "function" ? foreground(surface) : foreground;

/** `rgb` at `alpha` over `surface`, as the bubble paints a translucent text color. */
export function compositeOver(rgb: Rgb, alpha: number, surface: Rgb): Rgb {
  return [0, 1, 2].map(
    (axis) => rgb[axis]! * alpha + surface[axis]! * (1 - alpha),
  ) as unknown as Rgb;
}

/**
 * the owner's bubble in a Bot's chat: the bubble color with as much of the Bot's color as keeps every
 * foreground drawn on it (text, muted text, links) at 4.5:1 or better, or no worse than on the
 * theme's own bubble, up to `TINT_WEIGHT`. A gray, white or black Bot, or colors that cannot be
 * read, leave the bubble as it is (null).
 */
export function nukoBotTint(
  botColor: string,
  surface: Rgb,
  text: TintForeground | ReadonlyArray<TintForeground>,
): string | null {
  const bot = parseCssColor(botColor);
  if (bot === null) return null;
  const botLab = rgbToOklab(bot);
  if (Math.hypot(botLab[1], botLab[2]) < MIN_CHROMA) return null;
  const foregrounds: ReadonlyArray<TintForeground> =
    typeof text === "function" || typeof text[0] === "number"
      ? [text as TintForeground]
      : (text as ReadonlyArray<TintForeground>);
  const floors = foregrounds.map((foreground) =>
    Math.min(MIN_CONTRAST, contrastRatio(surface, resolveForeground(foreground, surface))),
  );
  const surfaceLab = rgbToOklab(surface);
  for (let weight = TINT_WEIGHT; weight > 0; weight -= TINT_STEP) {
    const mixed = oklabToRgb(
      [0, 1, 2].map(
        (axis) => surfaceLab[axis]! * (1 - weight) + botLab[axis]! * weight,
      ) as unknown as Oklab,
    );
    const hex = toHex(mixed);
    // Checked after rounding, since the rounded color is what the bubble paints.
    const painted = parseCssColor(hex);
    if (
      painted !== null &&
      foregrounds.every(
        (foreground, index) =>
          contrastRatio(painted, resolveForeground(foreground, painted)) >= floors[index]!,
      )
    ) {
      return hex;
    }
  }
  return null;
}

const OWN_BUBBLE = {
  light: { lightness: 0.88, chroma: 0.068, ink: 0.24, step: 0.01 },
  dark: { lightness: 0.45, chroma: 0.095, ink: 1, step: -0.01 },
} as const;

export interface NukoOwnBubbleColors {
  readonly background: string;
  readonly text: string;
}

export function nukoOwnBubble(
  botColor: string,
  appearance: keyof typeof OWN_BUBBLE,
): NukoOwnBubbleColors | null {
  const bot = parseCssColor(botColor);
  if (bot === null) return null;
  const [, a, b] = rgbToOklab(bot);
  const chroma = Math.hypot(a, b);
  if (chroma < MIN_CHROMA) return null;
  const look = OWN_BUBBLE[appearance];
  const hue = (lightness: number, amount: number) => {
    const scale = Math.min(1, amount / chroma);
    return oklabToRgb([lightness, a * scale, b * scale]);
  };
  const ink = look.ink === 1 ? ([1, 1, 1] as const) : hue(look.ink, 0.04);
  let lightness: number = look.lightness;
  while (contrastRatio(hue(lightness, look.chroma), ink) < MIN_CONTRAST + 0.2)
    lightness += look.step;
  return { background: toHex(hue(lightness, look.chroma)), text: toHex(ink) };
}

const shadedColors = new Map<string, string>();

/**
 * Darkens a Bot color toward black in Oklab (`color-mix(in oklab, color 78%, black)`), returned as
 * `#rrggbb` so SVG renderers on web, iOS, and Android all paint the same shade.
 */
export function nukoShadeColor(color: string, keep = 0.78): string {
  const key = `${color.toLowerCase()}:${keep}`;
  const cached = shadedColors.get(key);
  if (cached !== undefined) return cached;
  const parsed = parseCssColor(color);
  if (parsed === null) return color;
  const [l, a, b] = rgbToOklab(parsed);
  const hex = toHex(oklabToRgb([l * keep, a * keep, b * keep]));
  shadedColors.set(key, hex);
  return hex;
}
