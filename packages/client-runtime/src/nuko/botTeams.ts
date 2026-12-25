import type { NukoSidebarLayout } from "@t3tools/contracts/nuko/botChat";

import type { NukoRoster, NukoRosterEntry, NukoRosterGroup } from "./botRoster.ts";

export interface NukoTeamEntry<T> extends NukoRosterEntry<T> {
  readonly manager: { readonly key: string; readonly bot: T } | null;
  readonly home: string | null;
}

export interface NukoTeamRoster<T> extends NukoRoster<T> {
  readonly pinned: ReadonlyArray<NukoTeamEntry<T>>;
  readonly sections: ReadonlyArray<
    Omit<NukoRoster<T>["sections"][number], "entries"> & {
      readonly entries: ReadonlyArray<NukoTeamEntry<T>>;
    }
  >;
  readonly unassigned: ReadonlyArray<NukoTeamEntry<T>>;
  readonly hidden: ReadonlyArray<NukoTeamEntry<T>>;
}

export interface NukoTeam<T> {
  readonly entry: NukoTeamEntry<T>;
  readonly awayFrom: T | null;
  readonly reports: ReadonlyArray<NukoTeam<T>>;
  readonly managesTeam: boolean;
  readonly folded: boolean;
  readonly tucked: ReadonlyArray<T>;
}

export function nukoLiftChiefReports<T>(
  tree: ReadonlyArray<{ readonly bot: T; readonly depth: number }>,
  isChief: (bot: T) => boolean,
): ReadonlyArray<{ readonly bot: T; readonly depth: number }> {
  let underChief = false;
  return tree.map(({ bot, depth }) => {
    if (depth === 0) underChief = isChief(bot);
    return { bot, depth: underChief && depth > 0 ? depth - 1 : depth };
  });
}

export function nukoArrangeTeams<T>(input: {
  readonly tree: ReadonlyArray<{ readonly bot: T; readonly depth: number }>;
  readonly layout: NukoSidebarLayout | null;
  readonly keyOf: (bot: T) => string;
  readonly isPinned: (bot: T) => boolean;
  readonly sortPinned: (bots: ReadonlyArray<T>) => ReadonlyArray<T>;
}): NukoTeamRoster<T> {
  const { tree, layout, keyOf } = input;
  const bots = new Map(tree.map(({ bot }) => [keyOf(bot), bot] as const));
  const hiddenKeys = new Set(layout?.hidden ?? []);
  const sections = layout?.sections ?? [];

  const managerOf = new Map<string, string>();
  const chain: string[] = [];
  for (const { bot, depth } of tree) {
    chain.length = Math.min(chain.length, depth);
    const manager = chain[depth - 1];
    if (manager !== undefined) managerOf.set(keyOf(bot), manager);
    chain[depth] = keyOf(bot);
  }

  const listed = new Map<string, { readonly home: string | null; readonly rank: number }>();
  const list = (keys: ReadonlyArray<string>, home: string | null) =>
    keys.forEach((key, rank) => {
      if (!listed.has(key)) listed.set(key, { home, rank });
    });
  for (const section of sections) list(section.bots, section.id);
  list(layout?.unassigned ?? [], null);

  const homeOf = (key: string): string | null => {
    const own = listed.get(key);
    if (own !== undefined) return own.home;
    const manager = managerOf.get(key);
    return manager === undefined ? null : homeOf(manager);
  };
  const isPinned = (key: string) => input.isPinned(bots.get(key)!);
  const parentOf = (key: string): string | undefined => {
    const manager = managerOf.get(key);
    if (manager === undefined || hiddenKeys.has(manager)) return undefined;
    if (homeOf(manager) !== homeOf(key)) return undefined;
    return isPinned(key) && !showsPinned(manager) ? undefined : manager;
  };
  const showsPinned = (key: string): boolean => {
    if (isPinned(key)) return true;
    const parent = parentOf(key);
    return parent !== undefined && showsPinned(parent);
  };

  const shown = [...bots.keys()].filter((key) => !hiddenKeys.has(key));
  const rankOf = (key: string) => listed.get(key)?.rank ?? Number.MAX_SAFE_INTEGER;
  const inOrder = (keys: ReadonlyArray<string>) => [...keys].sort((a, b) => rankOf(a) - rankOf(b));
  const top: string[] = [];
  const reports = new Map<string, string[]>();
  for (const key of shown) {
    const parent = parentOf(key);
    if (parent === undefined) top.push(key);
    else reports.set(parent, [...(reports.get(parent) ?? []), key]);
  }
  const entryOf = (key: string, depth: number): NukoTeamEntry<T> => {
    const manager = managerOf.get(key);
    return {
      bot: bots.get(key)!,
      key,
      depth,
      home: homeOf(key),
      manager: manager === undefined ? null : { key: manager, bot: bots.get(manager)! },
    };
  };
  const rows = (keys: ReadonlyArray<string>, depth = 0): ReadonlyArray<NukoTeamEntry<T>> =>
    keys.flatMap((key) => [
      entryOf(key, depth),
      ...rows(inOrder(reports.get(key) ?? []), depth + 1),
    ]);

  const unpinned = inOrder(top.filter((key) => !isPinned(key)));
  return {
    pinned: rows(
      input.sortPinned(top.filter(isPinned).map((key) => bots.get(key)!)).map((bot) => keyOf(bot)),
    ),
    sections: sections.map((section) => ({
      id: section.id,
      name: section.name,
      collapsed: section.collapsed === true,
      entries: rows(unpinned.filter((key) => homeOf(key) === section.id)),
    })),
    unassigned: rows(unpinned.filter((key) => homeOf(key) === null)),
    hidden: [...bots.keys()].filter((key) => hiddenKeys.has(key)).map((key) => entryOf(key, 0)),
  };
}

export function nukoTeams<T>(
  entries: ReadonlyArray<NukoTeamEntry<T>>,
  view: {
    readonly folded: ReadonlySet<string>;
    readonly speaking: ReadonlySet<string>;
    readonly closed?: boolean;
  },
): ReadonlyArray<NukoTeam<T>> {
  const teamsIn = (
    rows: ReadonlyArray<NukoTeamEntry<T>>,
    open: boolean,
    parent: string | null,
  ): ReadonlyArray<NukoTeam<T>> => {
    const teams: NukoTeam<T>[] = [];
    for (let start = 0; start < rows.length;) {
      const entry = rows[start]!;
      const next = rows.findIndex((row, index) => index > start && row.depth <= entry.depth);
      const end = next === -1 ? rows.length : next;
      const members = rows.slice(start + 1, end);
      start = end;
      const managesTeam = open && members.length > 0;
      const folded = managesTeam && view.folded.has(entry.key);
      const visible = open || view.speaking.has(entry.key);
      const reports = teamsIn(members, open && !folded, visible ? entry.key : parent);
      if (!visible) {
        teams.push(...reports);
        continue;
      }
      const seen = new Set(keysOf(reports));
      teams.push({
        entry,
        awayFrom: entry.manager === null || entry.manager.key === parent ? null : entry.manager.bot,
        reports,
        managesTeam,
        folded,
        tucked: folded ? members.filter((row) => !seen.has(row.key)).map((row) => row.bot) : [],
      });
    }
    return teams;
  };
  return teamsIn(entries, view.closed !== true, null);
}

const keysOf = <T>(teams: ReadonlyArray<NukoTeam<T>>): ReadonlyArray<string> =>
  teams.flatMap((team) => [team.entry.key, ...keysOf(team.reports)]);

const everyEntry = <T>(roster: NukoTeamRoster<T>): ReadonlyArray<NukoTeamEntry<T>> => [
  ...roster.pinned,
  ...roster.sections.flatMap((section) => section.entries),
  ...roster.unassigned,
  ...roster.hidden,
];

export function nukoHomeOf<T>(roster: NukoTeamRoster<T>, key: string): string | null {
  return everyEntry(roster).find((entry) => entry.key === key)?.home ?? null;
}

export function nukoMoveTeam<T>(
  layout: NukoSidebarLayout,
  roster: NukoTeamRoster<T>,
  move: {
    readonly key: string;
    readonly to: NukoRosterGroup;
    readonly beside: { readonly key: string; readonly side: "before" | "after" } | null;
  },
  now: string,
): NukoSidebarLayout {
  const entries = everyEntry(roster);
  const byKey = new Map(entries.map((entry) => [entry.key, entry] as const));
  const savedOrder = [...layout.sections.flatMap((section) => section.bots), ...layout.unassigned];
  const worksUnder = (entry: NukoTeamEntry<T>, lead: string): boolean => {
    if (entry.key === lead) return true;
    const manager = entry.manager === null ? undefined : byKey.get(entry.manager.key);
    return manager !== undefined && manager.home === entry.home && worksUnder(manager, lead);
  };
  const teamOf = (lead: string) => {
    const members = new Set([
      lead,
      ...entries.filter((entry) => worksUnder(entry, lead)).map((entry) => entry.key),
    ]);
    return new Set([...savedOrder.filter((key) => members.has(key)), ...members]);
  };

  const team = teamOf(move.key);
  const without = (keys: ReadonlyArray<string>) => keys.filter((key) => !team.has(key));
  const home = move.to.kind === "section" ? move.to.id : null;
  const placed = (keys: ReadonlyArray<string>) => {
    const listed = new Set(keys);
    const rest = without([
      ...keys,
      ...entries
        .filter((entry) => entry.home === home && !listed.has(entry.key))
        .map((entry) => entry.key),
    ]);
    const { beside } = move;
    let at = beside === null ? -1 : rest.indexOf(beside.key);
    if (beside === null || at === -1) return [...rest, ...team];
    if (beside.side === "after") {
      const passed = teamOf(beside.key);
      while (at < rest.length && passed.has(rest[at]!)) at++;
    }
    return [...rest.slice(0, at), ...team, ...rest.slice(at)];
  };
  return {
    ...layout,
    updatedAt: now,
    sections: layout.sections.map((section) => ({
      ...section,
      bots: section.id === home ? placed(section.bots) : without(section.bots),
    })),
    unassigned: home === null ? placed(layout.unassigned) : without(layout.unassigned),
  };
}
