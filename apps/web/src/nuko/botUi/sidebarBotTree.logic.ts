import { nukoBotTreeOf } from "@t3tools/client-runtime/nuko/bot-chain";

type Bot = Parameters<typeof nukoBotTreeOf>[0][number];

/**
 * The sidebar's Bots in reporting order. The chief heads the roster as a row like any other, and
 * the Bots under it move up a level, so its direct reports line up with it and with other
 * machines' top Bots instead of all sitting one step in.
 */
export function nukoSidebarBotTree<T extends Bot>(
  bots: ReadonlyArray<T>,
): ReadonlyArray<{ bot: T; depth: number }> {
  let underChief = false;
  return nukoBotTreeOf(bots).map(({ bot, depth }) => {
    if (depth === 0) underChief = bot.botConfig?.chief === true;
    return { bot, depth: underChief && depth > 0 ? depth - 1 : depth };
  });
}
