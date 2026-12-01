import { contrastRatio, parseCssColor } from "@t3tools/client-runtime/nuko/bot-chat-tint";
import { botHasUnseenMessage } from "@t3tools/client-runtime/state/bot-avatar";

import type { HomeBotRow } from "../../bots/homeBots";

/** What needs the user, or that the Bot stopped, at the start of its row's preview line. */
export type NukoBotRowMark =
  | { readonly kind: "needs-you"; readonly count: number }
  | { readonly kind: "stopped" };

export interface NukoBotRowView {
  /**
   * A message the user has not opened, or a chat never opened. A Bot waiting on the user already
   * says so louder, so it is not also unread.
   */
  readonly unread: boolean;
  readonly mark: NukoBotRowMark | null;
  /** The Bot is thinking or working, so its line says what it is doing instead of its message. */
  readonly working: boolean;
  /**
   * The line after the mark: what a working Bot is doing (null while it has not said), else the
   * first line of its last message to the user.
   */
  readonly preview: string | null;
  /** When the Bot last told the user something, else when its latest turn started. */
  readonly at: string | null;
}

/**
 * A Bot's row in the phone's Bot list, as web's roster draws it. `progress` is the working Bot's
 * latest progress line (`botProgressLine`).
 */
export function nukoBotRowView(row: HomeBotRow, progress: string | null = null): NukoBotRowView {
  const config = row.bot.botConfig;
  const preview = config?.messagePreview?.trim() ?? "";
  const mark: NukoBotRowMark | null =
    row.status.needsYou > 0
      ? { kind: "needs-you", count: row.status.needsYou }
      : row.status.state === "blocked"
        ? { kind: "stopped" }
        : null;
  const working =
    mark === null && (row.status.state === "thinking" || row.status.state === "working");
  return {
    unread: row.status.needsYou === 0 && botHasUnseenMessage(row.bot),
    mark,
    working,
    preview: working ? progress : preview === "" ? null : preview,
    at: config?.messagedAt ?? row.bot.latestRun?.startedAt ?? null,
  };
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
