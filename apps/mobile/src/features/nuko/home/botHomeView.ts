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

export { nukoAvatarPlateColor } from "@t3tools/client-runtime/nuko/bot-chat-tint";
