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

export interface NukoTreeGuide {
  /** Per level above the row, whether that level's line runs on below it; the last is its own branch. */
  readonly continues: ReadonlyArray<boolean>;
  /** The next row reports to this one, so a line leaves its avatar downward. */
  readonly hasReports: boolean;
}

/** The tree lines each row draws, from the depths of the rows as listed. */
export function nukoTreeGuides(depths: ReadonlyArray<number>): ReadonlyArray<NukoTreeGuide> {
  return depths.map((depth, index) => {
    const continues = Array.from({ length: depth }, (_, level) => {
      for (let next = index + 1; next < depths.length; next++) {
        const nextDepth = depths[next]!;
        if (nextDepth <= level + 1) return nextDepth === level + 1;
      }
      return false;
    });
    return { continues, hasReports: (depths[index + 1] ?? 0) > depth };
  });
}
