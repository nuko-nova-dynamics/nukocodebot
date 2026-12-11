// @effect-diagnostics nodeBuiltinImport:off -- A test that reads index.css from disk.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

// The default theme's Nuko palette must keep text legible over glass, where the glass is
// composited on the sky ground. WCAG AA: 4.5:1 for body text.
const css = NodeFS.readFileSync(new URL("./index.css", import.meta.url), "utf8");

function section(start: string, end: string): string {
  const begin = css.indexOf(start);
  if (begin < 0) throw new Error(`missing ${start}`);
  return css.slice(begin, css.indexOf(end, begin));
}

function splitDark(text: string): { light: string; dark: string } {
  const at = text.indexOf("@variant dark");
  return { light: text.slice(0, at), dark: text.slice(at) };
}

function hex(text: string, name: string): string {
  const match = new RegExp(`\\s${name}:\\s*(#[0-9a-f]{6})\\s*;`, "i").exec(text);
  if (!match?.[1]) throw new Error(`missing hex ${name}`);
  return match[1];
}

type Rgb = readonly [number, number, number];

function rgb(value: string): Rgb {
  return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)) as unknown as Rgb;
}

function over(top: Rgb, bottom: Rgb, alpha: number): Rgb {
  return top.map((c, i) => c * alpha + bottom[i]! * (1 - alpha)) as unknown as Rgb;
}

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const theme = splitDark(section(":root {\n  color-scheme: light;", "\n}\n"));
const nuko = splitDark(section("/* Nuko glass.", "@utility nk-ground"));

// The glass utility mixes a fill into transparency: `color-mix(in srgb, <fill> <n>%, transparent)`.
function glassOf(text: string, fallbackFill: string): { fill: string; alpha: number } {
  const match = /--nk-glass:\s*color-mix\(in srgb,\s*([^\s]+)\s+(\d+)%,\s*transparent\);/.exec(
    text,
  );
  if (!match?.[1] || !match[2]) throw new Error("missing --nk-glass");
  const fill = match[1] === "var(--card)" ? fallbackFill : match[1];
  if (!/^#[0-9a-f]{6}$/i.test(fill)) throw new Error(`unsupported glass fill ${fill}`);
  return { fill, alpha: Number(match[2]) / 100 };
}

// Text on the accent: a hex, or Tailwind's white.
function onAccentOf(text: string): string {
  const match = /\s--primary-foreground:\s*([^;]+);/.exec(text);
  const value = match?.[1]?.trim();
  if (value === "var(--color-white)") return "#ffffff";
  if (value && /^#[0-9a-f]{6}$/i.test(value)) return value;
  throw new Error(`unsupported --primary-foreground ${value}`);
}

const lightGlass = glassOf(nuko.light, hex(theme.light, "--card"));
const darkGlass = glassOf(nuko.dark, hex(theme.dark, "--card"));

const appearances = [
  {
    name: "light",
    tokens: theme.light,
    ground: [hex(nuko.light, "--nk-ground-top"), hex(nuko.light, "--nk-ground-bottom")],
    glass: lightGlass.fill,
    glassAlpha: lightGlass.alpha,
    onAccent: onAccentOf(theme.light),
  },
  {
    name: "dark",
    tokens: theme.dark,
    ground: [hex(nuko.dark, "--nk-ground-top"), hex(nuko.dark, "--nk-ground-bottom")],
    glass: darkGlass.fill,
    glassAlpha: darkGlass.alpha,
    onAccent: onAccentOf(theme.dark),
  },
];

const roles = ["--foreground", "--muted-foreground", "--secondary-label", "--primary"];

const inkCases = appearances.flatMap((appearance) =>
  roles.map((role) => ({ name: appearance.name, role, appearance })),
);

function backgroundsOf(appearance: (typeof appearances)[number]): ReadonlyArray<Rgb> {
  return appearance.ground.flatMap((ground) => [
    rgb(ground),
    over(rgb(appearance.glass), rgb(ground), appearance.glassAlpha),
  ]);
}

describe("Nuko glass palette contrast", () => {
  it.each(inkCases)(
    "$name $role keeps 4.5:1 over the ground and the glass",
    ({ appearance, role }) => {
      const ink = rgb(hex(appearance.tokens, role));
      for (const background of backgroundsOf(appearance)) {
        expect(contrast(ink, background)).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(appearances)("$name text on the accent keeps 4.5:1", (appearance) => {
    const accent = rgb(hex(appearance.tokens, "--primary"));
    expect(contrast(rgb(appearance.onAccent), accent)).toBeGreaterThanOrEqual(4.5);
  });
});
