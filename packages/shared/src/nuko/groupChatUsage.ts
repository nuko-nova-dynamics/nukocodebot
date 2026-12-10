const RECENT_WINDOW_MS = 60 * 60_000;
const HIGH_BURN_RECENT_MESSAGES = 6;
const HIGH_BURN_TOTAL_MESSAGES_MULTI_BOT = 12;

export type GroupChatTokenBurnLevel = "none" | "notice" | "high";

export interface GroupChatTokenBurnAssessment {
  readonly level: GroupChatTokenBurnLevel;
  readonly memberCount: number;
  readonly recentCount: number;
  readonly totalCount: number;
}

/**
 * Assesses whether a Bot group chat is burning tokens rapidly so the UI can warn the user
 * (every post in a group chat wakes multiple Bots).
 */
export function assessGroupChatTokenBurn(input: {
  readonly isGroup: boolean;
  readonly memberCount: number;
  readonly messages: ReadonlyArray<{ readonly createdAt: string }>;
  readonly nowMs: number;
}): GroupChatTokenBurnAssessment {
  const totalCount = input.messages.length;
  if (!input.isGroup || input.memberCount < 2) {
    return { level: "none", memberCount: input.memberCount, recentCount: 0, totalCount };
  }
  const cutoffMs = input.nowMs - RECENT_WINDOW_MS;
  let recentCount = 0;
  for (const message of input.messages) {
    const atMs = Date.parse(message.createdAt);
    if (Number.isFinite(atMs) && atMs >= cutoffMs) {
      recentCount += 1;
    }
  }
  const isHighBurn =
    recentCount >= HIGH_BURN_RECENT_MESSAGES ||
    (input.memberCount >= 3 && totalCount >= HIGH_BURN_TOTAL_MESSAGES_MULTI_BOT);
  return {
    level: isHighBurn ? "high" : "notice",
    memberCount: input.memberCount,
    recentCount,
    totalCount,
  };
}

/**
 * The time a group chat's burn window ends at: the clock, or the newest message when the clock
 * lags behind it, so a message that just arrived always counts as recent.
 */
export function groupChatBurnNowMs(
  clockMs: number,
  messages: ReadonlyArray<{ readonly createdAt: string }>,
): number {
  let latest = 0;
  for (const message of messages) {
    const parsed = Date.parse(message.createdAt);
    if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
  }
  return Math.max(clockMs, latest);
}
