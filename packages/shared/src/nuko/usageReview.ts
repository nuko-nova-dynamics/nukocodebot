/**
 * The name Review my usage gives a Bot the server cannot name (an archived Bot whose thread is
 * gone): its thread id's first 12 characters. Apps show their own words for it instead.
 */
export function nukoUnnamedBotLabel(botThreadId: string): string {
  return botThreadId.slice(0, 12);
}

/** True when a usage review row's Bot name is the stand-in for a Bot the server could not name. */
export function nukoUsageBotUnnamed(row: {
  readonly botThreadId: string;
  readonly botName: string;
}): boolean {
  return row.botName === nukoUnnamedBotLabel(row.botThreadId);
}
