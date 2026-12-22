import {
  type NukoRoster,
  type NukoRosterGroup,
  nukoEmptySidebarLayout,
  nukoMoveBot,
} from "@t3tools/client-runtime/nuko/bot-roster";
import { compareNukoSidebarLayouts, type NukoSidebarLayout } from "@t3tools/contracts";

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

export function nukoChiefFirst<T>(
  roster: NukoRoster<T>,
  isChief: (bot: T) => boolean,
): NukoRoster<T> {
  const shown = [
    ...roster.pinned,
    ...roster.sections.flatMap((section) => section.entries),
    ...roster.unassigned,
  ];
  const chief = shown.find((entry) => isChief(entry.bot));
  if (chief === undefined) return roster;
  const others = (entries: NukoRoster<T>["pinned"]) =>
    entries.filter((entry) => entry.key !== chief.key);
  return {
    pinned: [chief, ...others(roster.pinned)],
    sections: roster.sections.map((section) => ({ ...section, entries: others(section.entries) })),
    unassigned: others(roster.unassigned),
    hidden: roster.hidden,
  };
}
