import { botHasUnseenMessage } from "@t3tools/client-runtime/state/bot-avatar";
import { nukoBotLatestLine } from "@t3tools/contracts";

import type { HomeBotRow } from "../../bots/homeBots";

export type NukoBotRowMark =
  | { readonly kind: "needs-you"; readonly count: number }
  | { readonly kind: "stopped" }
  | { readonly kind: "workers-failed"; readonly count: number };

export interface NukoBotRowView {
  /**
   * A message the user has not opened, or a chat never opened. A Bot waiting on the user already
   * says so louder, so it is not also unread.
   */
  readonly unread: boolean;
  readonly mark: NukoBotRowMark | null;
  /** The Bot is thinking or working. A long press says what it is doing. */
  readonly working: boolean;
  /**
   * The start of the chat's newest line, whoever wrote it and whether or not the turn ended. Null
   * when the chat has none, or the server withheld its words because they looked like a secret.
   */
  readonly preview: string | null;
  /** The user wrote the newest line, so the row puts "You:" before it. */
  readonly previewByUser: boolean;
  /** When the chat's newest line was written. */
  readonly at: string | null;
}

/**
 * A Bot's row in the phone's Bot list, as web's roster draws it: the chat's newest line from
 * `nukoBotLatestLine`, which the server keeps current mid-turn and free of Bot-to-Bot traffic.
 */
export function nukoBotRowView(row: HomeBotRow): NukoBotRowView {
  const line = nukoBotLatestLine(row.bot.botConfig);
  const failedWorkers = row.nuko?.failedWorkers ?? 0;
  const mark: NukoBotRowMark | null =
    row.status.needsYou > 0
      ? { kind: "needs-you", count: row.status.needsYou }
      : row.status.state === "blocked"
        ? { kind: "stopped" }
        : failedWorkers > 0
          ? { kind: "workers-failed", count: failedWorkers }
          : null;
  return {
    unread: row.status.needsYou === 0 && botHasUnseenMessage(row.bot),
    mark,
    working:
      (mark === null || mark.kind === "workers-failed") &&
      (row.status.state === "thinking" || row.status.state === "working"),
    preview: line?.text ?? null,
    previewByUser: line?.byUser === true,
    at: line?.at ?? null,
  };
}
