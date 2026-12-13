/**
 * Color math for Glass: parsing, WCAG contrast, alpha compositing, the CSS saturate() filter and
 * OKLCH. Colors are sRGB channel triples in 0..1. Browsers composite and filter in gamma-encoded
 * sRGB, so `over` and `saturate` work on the encoded channels, as the page does.
 */

export type Rgb = readonly [number, number, number];

export type Oklch = { readonly l: number; readonly c: number; readonly h: number };

const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_PATTERN.test(value);
}

/** `#rgb` or `#rrggbb` to channels, or null for anything else. */
function parseHex(hex: string): Rgb | null {
  if (!isHexColor(hex)) return null;
  const digits =
    hex.length === 4
      ? hex
          .slice(1)
          .split("")
          .map((digit) => digit + digit)
          .join("")
      : hex.slice(1);
  return [0, 2, 4].map((index) => Number.parseInt(digits.slice(index, index + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
}

export function rgbFromHex(hex: string): Rgb {
  const rgb = parseHex(hex);
  if (!rgb) throw new Error(`not a hex color: ${hex}`);
  return rgb;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export function toHex(rgb: Rgb): string {
  return `#${rgb
    .map((channel) =>
      Math.round(clamp01(channel) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** Normalizes a hex color to lowercase `#rrggbb`, or null. */
export function normalizeHex(value: unknown): string | null {
  if (!isHexColor(value)) return null;
  return toHex(rgbFromHex(value));
}

const toLinear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
const toGamma = (channel: number) =>
  channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;

export function relativeLuminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map(toLinear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(first: Rgb, second: Rgb): number {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** `top` at `alpha` painted over an opaque `bottom`. */
export function over(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return [0, 1, 2].map((index) => top[index]! * alpha + bottom[index]! * (1 - alpha)) as [
    number,
    number,
    number,
  ];
}

/** The CSS `saturate(amount)` filter (Filter Effects, feColorMatrix type="saturate"). */
export function saturate(rgb: Rgb, amount: number): Rgb {
  const [r, g, b] = rgb;
  const s = amount;
  return [
    clamp01((0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b),
    clamp01((0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b),
    clamp01((0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b),
  ];
}

export function toOklch(rgb: Rgb): Oklch {
  const [r, g, b] = rgb.map(toLinear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bAxis = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const chroma = Math.hypot(a, bAxis);
  const hue = chroma < 1e-6 ? 0 : (Math.atan2(bAxis, a) * 180) / Math.PI;
  return { l: lightness, c: chroma, h: (hue + 360) % 360 };
}

function oklchToLinear({ l, c, h }: Oklch): [number, number, number] {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const lPrime = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mPrime = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const sPrime = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * lPrime - 3.3077115913 * mPrime + 0.2309699292 * sPrime,
    -1.2684380046 * lPrime + 2.6097574011 * mPrime - 0.3413193965 * sPrime,
    -0.0041960863 * lPrime - 0.7034186147 * mPrime + 1.707614701 * sPrime,
  ];
}

const inGamut = (linear: readonly number[]) =>
  linear.every((channel) => channel >= -1e-4 && channel <= 1 + 1e-4);

/** OKLCH to sRGB, lowering chroma until the color fits the sRGB gamut. */
export function fromOklch(color: Oklch): Rgb {
  const l = clamp01(color.l);
  let low = 0;
  let high = Math.max(0, color.c);
  if (inGamut(oklchToLinear({ l, c: high, h: color.h }))) low = high;
  else {
    for (let step = 0; step < 24; step += 1) {
      const mid = (low + high) / 2;
      if (inGamut(oklchToLinear({ l, c: mid, h: color.h }))) low = mid;
      else high = mid;
    }
  }
  return oklchToLinear({ l, c: low, h: color.h }).map((channel) => toGamma(clamp01(channel))) as [
    number,
    number,
    number,
  ];
}

/** Mixes two colors in OKLab; `amount` is the share of `second`. */
export function mixOklab(first: Rgb, second: Rgb, amount: number): Rgb {
  const a = toOklch(first);
  const b = toOklch(second);
  const ax = a.c * Math.cos((a.h * Math.PI) / 180);
  const ay = a.c * Math.sin((a.h * Math.PI) / 180);
  const bx = b.c * Math.cos((b.h * Math.PI) / 180);
  const by = b.c * Math.sin((b.h * Math.PI) / 180);
  const x = ax + (bx - ax) * amount;
  const y = ay + (by - ay) * amount;
  return fromOklch({
    l: a.l + (b.l - a.l) * amount,
    c: Math.hypot(x, y),
    h: (Math.atan2(y, x) * 180) / Math.PI,
  });
}
