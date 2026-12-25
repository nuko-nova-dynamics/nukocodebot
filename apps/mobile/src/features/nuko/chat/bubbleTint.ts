import {
  compositeOver,
  contrastRatio,
  nukoBotTint,
  nukoOwnBubble,
  parseCssColor,
  type Rgb,
} from "@t3tools/client-runtime/nuko/bot-chat-tint";
import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";
import { themeColorWithContrast } from "@t3tools/shared/mobileTheme";

/** The theme colors of the user's bubble: its surface and what is drawn straight on it. */
export interface NukoBubbleTheme {
  readonly "--color-user-bubble": string;
  readonly "--color-user-bubble-foreground": string;
  readonly "--color-user-bubble-foreground-muted": string;
  readonly "--color-user-bubble-skill-foreground": string;
  readonly "--color-md-link": string;
}

/** The secondary colors on the bubble, each re-derived on a tinted bubble. */
export const NUKO_BUBBLE_SECONDARY = {
  muted: "--color-user-bubble-foreground-muted",
  skill: "--color-user-bubble-skill-foreground",
  link: "--color-md-link",
} as const;

type BubbleBot = { readonly threadId: string; readonly avatar: BotAvatarChoice | null } | null;

export interface NukoBubbleColors {
  readonly bubble: string;
  readonly muted: string;
  readonly skill: string;
  readonly link: string;
}

const MIN_CONTRAST = 4.5;
const STEP = 0.02;
const RGBA = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i;

/** A theme color as painted on `surface`; a translucent one blends over it. */
export function nukoPaintedOn(value: string, surface: Rgb): Rgb | null {
  const rgba = RGBA.exec(value.trim());
  if (rgba === null) return parseCssColor(value);
  const rgb = [rgba[1], rgba[2], rgba[3]].map((channel) => Number(channel) / 255) as unknown as Rgb;
  return compositeOver(rgb, Number(rgba[4]), surface);
}

const luminance = (rgb: Rgb) => contrastRatio(rgb, [0, 0, 0]);
const toHex = (rgb: Rgb) =>
  `#${rgb
    .map((channel) =>
      Math.round(Math.min(1, Math.max(0, channel)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

/**
 * `color` moved toward white on a dark bubble, or toward black on a light one, until it reads at
 * `target` on `surface`. Checked after rounding, since the rounded color is what is painted.
 */
function untilReadable(color: Rgb, surface: Rgb, target: number): string {
  const towards = luminance(surface) < contrastRatio([0.5, 0.5, 0.5], [0, 0, 0]) ? 1 : 0;
  for (let weight = 0; weight <= 1; weight += STEP) {
    const hex = toHex(
      color.map((channel) => channel * (1 - weight) + towards * weight) as unknown as Rgb,
    );
    const painted = parseCssColor(hex);
    if (painted !== null && contrastRatio(painted, surface) >= target) return hex;
  }
  return toHex([towards, towards, towards]);
}

function ownBubble(color: string, text: Rgb): string | null {
  const onDark = luminance(text) > contrastRatio([0.5, 0.5, 0.5], [0, 0, 0]);
  const background = nukoOwnBubble(color, onDark ? "dark" : "light")?.background ?? null;
  const painted = background === null ? null : parseCssColor(background);
  return painted !== null && contrastRatio(text, painted) >= MIN_CONTRAST ? background : null;
}

/**
 * The user's bubble in a Bot's chat takes the Bot's color (web's rule, `nukoBotTint`, limited by
 * the message text at 4.5:1). The secondary colors on it (muted text and inline code, skills,
 * links) are then re-derived against the tinted bubble until each reads at 4.5:1, or at the
 * theme's own contrast on its plain bubble when that is lower. Null keeps the theme's bubble.
 */
export function nukoBubbleColors(
  bot: BubbleBot,
  theme: NukoBubbleTheme,
  botsFirst = false,
): NukoBubbleColors | null {
  if (bot === null) return null;
  const base = parseCssColor(theme["--color-user-bubble"]);
  const text = parseCssColor(theme["--color-user-bubble-foreground"]);
  if (base === null || text === null) return null;
  const color = botAvatarFor(bot.threadId, bot.avatar).color;
  const own = botsFirst ? ownBubble(color, text) : null;
  const bubble = own ?? nukoBotTint(color, base, text);
  const tinted = bubble === null ? null : parseCssColor(bubble);
  if (bubble === null || tinted === null) return null;
  const derive = (token: string, atLeast = 0): string | null => {
    const onBase = nukoPaintedOn(token, base);
    const onTint = nukoPaintedOn(token, tinted);
    if (onBase === null || onTint === null) return null;
    const floor = Math.min(MIN_CONTRAST, Math.max(atLeast, contrastRatio(onBase, base)));
    return untilReadable(onTint, tinted, floor);
  };
  const muted = derive(theme[NUKO_BUBBLE_SECONDARY.muted]);
  const skill = derive(theme[NUKO_BUBBLE_SECONDARY.skill]);
  // The feed already raises the link to 4.5:1 on the plain bubble (`themeColorWithContrast`).
  const link = derive(theme[NUKO_BUBBLE_SECONDARY.link], MIN_CONTRAST);
  if (muted === null || skill === null || link === null) return null;
  return { bubble, muted, skill, link };
}

/** The user's bubble color: tinted in a Bot's chat, the theme's otherwise. */
export function nukoTintedBubble(
  bot: BubbleBot,
  theme: NukoBubbleTheme,
  botsFirst = false,
): string {
  return nukoBubbleColors(bot, theme, botsFirst)?.bubble ?? theme["--color-user-bubble"];
}

interface BubbleMarkdownStyles {
  readonly user: { readonly nativeTextStyle: { readonly linkColor?: unknown } };
  readonly assistant: { readonly nativeTextStyle: { readonly linkColor?: unknown } };
}

/**
 * Upstream's markdown styles in a Bot's chat. The Bot's replies sit on the plain bubble, so their
 * links read at 4.5:1 on it as the user's do; the user's links and inline code take the derived colors.
 */
export function nukoBubbleMarkdown<Styles extends BubbleMarkdownStyles>(
  bot: BubbleBot,
  styles: Styles,
  theme: NukoBubbleTheme,
  botsFirst = false,
): Styles {
  if (bot === null) return styles;
  const replies = {
    ...styles,
    assistant: {
      ...styles.assistant,
      nativeTextStyle: {
        ...styles.assistant.nativeTextStyle,
        linkColor: themeColorWithContrast(theme["--color-md-link"], theme["--color-user-bubble"]),
      },
    },
  };
  const colors = nukoBubbleColors(bot, theme, botsFirst);
  if (colors === null) return replies;
  return {
    ...replies,
    user: {
      ...styles.user,
      nativeTextStyle: {
        ...styles.user.nativeTextStyle,
        linkColor: colors.link,
        inlineCodeColor: colors.muted,
      },
    },
  };
}
