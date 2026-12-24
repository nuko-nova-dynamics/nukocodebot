const RECENT = "memory-cleanup:recent:";

export const recentCleanupKey = (botThreadId: string) => `${RECENT}${botThreadId}`;

export const botOfRecentCleanupKey = (key: string): string | null =>
  key.startsWith(RECENT) ? key.slice(RECENT.length) : null;
