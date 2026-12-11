// oxlint-disable effecttsgo/node-builtin-import -- A test that reads index.css from disk.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

// The default theme's Nuko palette must keep text legible on the dusk sky and over glass, where
// the glass is composited on each stop of the sky. WCAG AA: 4.5:1 for body text. Primary ink may
// sit on the bare sky; ink-2, ink-3 and the accent only ever sit on glass.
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
const nuko = splitDark(section("/* Nuko glass", "@utility nk-ground"));

// The sky: `--nk-ground: linear-gradient(180deg, <hex> 0%, <hex> n%, <hex> n%, <hex> 100%)`.
function skyOf(text: string): ReadonlyArray<string> {
  const match = /--nk-ground:\s*linear-gradient\(([^;]+)\);/.exec(text);
  if (!match?.[1]) throw new Error("missing --nk-ground");
  const stops = match[1].match(/#[0-9a-f]{6}/gi) ?? [];
  if (stops.length !== 4) throw new Error(`expected four sky stops, found ${stops.length}`);
  return stops;
}

// Glass mixes a fill into transparency: `color-mix(in srgb, <fill> <n>%, transparent)`. Panels use
// --nk-glass; cards on them use --nk-glass-strong.
function glassOf(
  text: string,
  fallbackFill: string,
  token: "--nk-glass" | "--nk-glass-strong" = "--nk-glass",
): { fill: string; alpha: number } {
  const match = new RegExp(
    `${token}:\\s*color-mix\\(in srgb,\\s*([^\\s]+)\\s+(\\d+)%,\\s*transparent\\);`,
  ).exec(text);
  if (!match?.[1] || !match[2]) throw new Error(`missing ${token}`);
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

const appearances = [
  { name: "light", tokens: theme.light, nuko: nuko.light },
  { name: "dark", tokens: theme.dark, nuko: nuko.dark },
].map(({ name, tokens, nuko: glassTokens }) => {
  const glass = glassOf(glassTokens, hex(tokens, "--card"));
  const card = glassOf(glassTokens, hex(tokens, "--card"), "--nk-glass-strong");
  const sky = skyOf(glassTokens).map(rgb);
  const overGlass = sky.map((stop) => over(rgb(glass.fill), stop, glass.alpha));
  return {
    name,
    tokens,
    glassTokens,
    sky,
    overGlass,
    // A card sits on a panel, so its glass composites over the panel's.
    overCard: overGlass.map((panel) => over(rgb(card.fill), panel, card.alpha)),
    onAccent: onAccentOf(tokens),
  };
});

// Roles that sit only on glass; primary ink may also sit on the bare sky.
const glassRoles = ["--muted-foreground", "--secondary-label", "--primary"];

describe("Nuko dusk palette contrast", () => {
  it.each(appearances)("$name sky has the four stops the ground tokens bound", (appearance) => {
    expect(appearance.sky).toHaveLength(4);
    expect(appearance.sky[0]).toEqual(rgb(hex(appearance.glassTokens, "--nk-ground-top")));
  });

  it.each(appearances)(
    "$name primary ink keeps 4.5:1 on every sky stop and over the glass",
    (appearance) => {
      const ink = rgb(hex(appearance.tokens, "--foreground"));
      for (const background of [...appearance.sky, ...appearance.overGlass]) {
        expect(contrast(ink, background)).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(appearances.flatMap((appearance) => glassRoles.map((role) => ({ ...appearance, role }))))(
    "$name $role keeps 4.5:1 over the glass on every sky stop",
    (appearance) => {
      const ink = rgb(hex(appearance.tokens, appearance.role));
      for (const background of appearance.overGlass) {
        expect(contrast(ink, background)).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(
    appearances.flatMap((appearance) =>
      ["--foreground", ...glassRoles].map((role) => ({ ...appearance, role })),
    ),
  )("$name $role keeps 4.5:1 on a card over the glass on every sky stop", (appearance) => {
    const ink = rgb(hex(appearance.tokens, appearance.role));
    for (const background of appearance.overCard) {
      expect(contrast(ink, background)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(appearances)("$name text on the accent keeps 4.5:1", (appearance) => {
    const accent = rgb(hex(appearance.tokens, "--primary"));
    expect(contrast(rgb(appearance.onAccent), accent)).toBeGreaterThanOrEqual(4.5);
  });
});
