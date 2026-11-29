import { nukoBotTreeOf } from "@t3tools/client-runtime/nuko/bot-chain";

type Bot = Parameters<typeof nukoBotTreeOf>[0][number];

/**
 * The sidebar's Bots in reporting order. A chief shows as a tile, so only the Bots under that
 * chief move up a level: its direct reports line up with other machines' top Bots.
 */
export function nukoSidebarBotTree<T extends Bot>(
  bots: ReadonlyArray<T>,
): ReadonlyArray<{ bot: T; depth: number; tile: boolean }> {
  let underTile = false;
  return nukoBotTreeOf(bots).map(({ bot, depth }) => {
    if (depth === 0) underTile = bot.botConfig?.chief === true;
    const tile = depth === 0 && underTile;
    return { bot, depth: underTile && depth > 0 ? depth - 1 : depth, tile };
  });
}
