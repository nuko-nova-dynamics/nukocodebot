import {
  type NukoRoster,
  type NukoRosterGroup,
  nukoEmptySidebarLayout,
  nukoMoveBot,
} from "@t3tools/client-runtime/nuko/bot-roster";
import {
  nukoArrangeTeams,
  nukoLiftChiefReports,
  nukoMoveTeam,
  type NukoTeam,
  type NukoTeamRoster,
} from "@t3tools/client-runtime/nuko/bot-teams";
import { compareNukoSidebarLayouts, type NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";

const at = (layout: NukoSidebarLayout | null) =>
  layout === null ? Number.NEGATIVE_INFINITY : Date.parse(layout.updatedAt);

/**
 * The layout to draw: this phone's unconfirmed edit until a server holds one as new or newer,
 * then the servers' newest.
 */
export function nukoShownLayout(
  servers: NukoSidebarLayout | null,
  local: NukoSidebarLayout | null,
): NukoSidebarLayout | null {
  if (local === null) return servers;
  if (servers === null) return local;
  return compareNukoSidebarLayouts(servers, local) >= 0 ? servers : local;
}

/**
 * When an edit made at `now` is stamped. Servers keep the newer layout, so an edit made on top of
 * one stamped ahead of this phone's clock is stamped just after it instead of being dropped.
 */
export function nukoLayoutStamp(now: Date, base: NukoSidebarLayout | null): string {
  return new Date(Math.max(now.getTime(), at(base) + 1)).toISOString();
}

/** The section a Bot belongs to, pinned or not; null outside every section. */
export function nukoSectionOf(layout: NukoSidebarLayout | null, key: string): string | null {
  return layout?.sections.find((section) => section.bots.includes(key))?.id ?? null;
}

/** Moves a Bot to the end of a group as this phone shows it. */
export function nukoMoveBotToGroup<T>(input: {
  readonly layout: NukoSidebarLayout | null;
  readonly roster: NukoRoster<T>;
  readonly key: string;
  readonly to: NukoRosterGroup;
  readonly now: Date;
}): NukoSidebarLayout {
  const { roster, to } = input;
  const stamp = nukoLayoutStamp(input.now, input.layout);
  const entries =
    to.kind === "unassigned"
      ? roster.unassigned
      : (roster.sections.find((section) => section.id === to.id)?.entries ?? []);
  const shown = entries.map((entry) => entry.key);
  return nukoMoveBot(
    input.layout ?? nukoEmptySidebarLayout(stamp),
    { key: input.key, to, index: shown.length, shown },
    stamp,
  );
}

export function nukoPhoneTeams<T>(input: {
  readonly tree: ReadonlyArray<{ readonly bot: T; readonly depth: number }>;
  readonly layout: NukoSidebarLayout | null;
  readonly keyOf: (bot: T) => string;
  readonly isChief: (bot: T) => boolean;
  readonly isPinned: (bot: T) => boolean;
  readonly sortPinned: (bots: ReadonlyArray<T>) => ReadonlyArray<T>;
}): { readonly lead: T | null; readonly teams: NukoTeamRoster<T> } {
  const { tree, layout, keyOf, isChief, isPinned, sortPinned } = input;
  const lead =
    tree.find(
      ({ bot }) => isChief(bot) && !isPinned(bot) && layout?.hidden.includes(keyOf(bot)) !== true,
    )?.bot ?? null;
  return {
    lead,
    teams: nukoArrangeTeams({
      ...input,
      sortPinned: (bots) => [
        ...bots.filter(isChief),
        ...sortPinned(bots.filter((bot) => !isChief(bot))),
      ],
      tree: nukoLiftChiefReports(tree, isChief).filter(({ bot }) => bot !== lead),
    }),
  };
}

export interface NukoTeamLine<T> {
  readonly team: NukoTeam<T>;
  readonly depth: number;
  readonly passing: ReadonlyArray<number>;
  readonly last: boolean;
}

export function nukoTeamLines<T>(
  teams: ReadonlyArray<NukoTeam<T>>,
  depth = 0,
  passing: ReadonlyArray<number> = [],
): ReadonlyArray<NukoTeamLine<T>> {
  return teams.flatMap((team, index) => {
    const last = index === teams.length - 1;
    const below = depth === 0 || last ? passing : [...passing, depth - 1];
    return [{ team, depth, passing, last }, ...nukoTeamLines(team.reports, depth + 1, below)];
  });
}

export function nukoMoveTeamToGroup<T>(input: {
  readonly layout: NukoSidebarLayout | null;
  readonly teams: NukoTeamRoster<T>;
  readonly key: string;
  readonly to: NukoRosterGroup;
  readonly now: Date;
}): NukoSidebarLayout {
  const stamp = nukoLayoutStamp(input.now, input.layout);
  return nukoMoveTeam(
    input.layout ?? nukoEmptySidebarLayout(stamp),
    input.teams,
    { key: input.key, to: input.to, beside: null },
    stamp,
  );
}
