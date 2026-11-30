import { nukoIsBot } from "@t3tools/contracts";
import { contrastRatio, parseCssColor } from "@t3tools/client-runtime/nuko/bot-chat-tint";
import { botHasUnseenMessage } from "@t3tools/client-runtime/state/bot-avatar";

import type { HomeBotRow } from "../../bots/homeBots";

/** What a Bot's row says under its name, most urgent first. */
export type NukoBotRowLine =
  | { readonly kind: "needs-you"; readonly count: number }
  | { readonly kind: "stopped" }
  | { readonly kind: "progress"; readonly text: string }
  | { readonly kind: "preview"; readonly text: string }
  | { readonly kind: "none" };

export interface NukoBotRowView {
  /** The web sidebar's rule: a message the user has not opened, or a chat never opened. */
  readonly unread: boolean;
  readonly line: NukoBotRowLine;
  /** When the Bot last told the user something. */
  readonly messagedAt: string | null;
}

/**
 * A Bot's row on the phone home. `progress` is the working Bot's latest progress line
 * (`nukoBotRowProgress`), shown under its name in place of the last message.
 */
export function nukoBotRowView(row: HomeBotRow, progress?: string | null): NukoBotRowView {
  const config = row.bot.botConfig;
  const preview = config?.messagePreview?.trim() ?? "";
  const line: NukoBotRowLine =
    row.status.needsYou > 0
      ? { kind: "needs-you", count: row.status.needsYou }
      : row.status.state === "blocked"
        ? { kind: "stopped" }
        : progress != null && progress !== ""
          ? { kind: "progress", text: progress }
          : preview !== ""
            ? { kind: "preview", text: preview }
            : { kind: "none" };
  return {
    unread: botHasUnseenMessage(row.bot),
    line,
    messagedAt: config?.messagedAt ?? null,
  };
}

/** The chief leads the home on its own; every other Bot keeps its place in the reporting tree. */
export function nukoSplitChief(candidates: ReadonlyArray<HomeBotRow>): {
  readonly chief: HomeBotRow | null;
  readonly others: ReadonlyArray<HomeBotRow>;
} {
  const rows = candidates.filter(({ bot }) => nukoIsBot(bot));
  const chief = rows.find(({ bot }) => bot.botConfig?.chief === true) ?? null;
  return { chief, others: chief === null ? rows : rows.filter((row) => row !== chief) };
}

// Close to the home's background in each theme; only used to tell when a Bot would vanish on it.
const SCREEN = { light: "#fafafa", dark: "#0b0b0b" } as const;
/** Below this the avatar's color and the home's background read as one. */
const MIN_PLATE_CONTRAST = 1.6;

/**
 * The round plate behind a Bot's avatar: a light wash of its own color, or, when its color is
 * nearly the background's (a white Bot in the light theme, a black one in the dark), the opposite
 * tone so the avatar stays visible.
 */
export function nukoAvatarPlateColor(botColor: string, theme: "light" | "dark"): string {
  const bot = parseCssColor(botColor);
  const screen = parseCssColor(SCREEN[theme]);
  if (bot === null || screen === null) return theme === "light" ? "#0000000f" : "#ffffff1a";
  if (contrastRatio(bot, screen) < MIN_PLATE_CONTRAST) {
    return theme === "light" ? "#2b2b2e" : "#e4e4e7";
  }
  return `${botColor.slice(0, 7)}${theme === "light" ? "24" : "33"}`;
}
