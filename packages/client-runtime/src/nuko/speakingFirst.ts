import type { NukoRoster, NukoRosterEntry, NukoRosterSection } from "./botRoster.ts";

export interface NukoSpeakingFirstRoster<T> {
  readonly top: ReadonlyArray<NukoRosterEntry<T>>;
  readonly sections: ReadonlyArray<NukoRosterSection<T>>;
  readonly unassigned: ReadonlyArray<NukoRosterEntry<T>>;
  readonly hidden: ReadonlyArray<NukoRosterEntry<T>>;
}

export function nukoSpeakingFirst<T>(
  roster: NukoRoster<T>,
  leading: ReadonlyArray<string>,
): NukoSpeakingFirstRoster<T> {
  const everyone = [
    ...roster.pinned,
    ...roster.sections.flatMap((section) => section.entries),
    ...roster.unassigned,
    ...roster.hidden,
  ];
  const byKey = new Map(everyone.map((entry) => [entry.key, entry]));
  const lead = new Set(leading.filter((key) => byKey.has(key)));
  const others = (entries: ReadonlyArray<NukoRosterEntry<T>>) =>
    entries.filter((entry) => !lead.has(entry.key));
  return {
    top: [...[...lead].map((key) => byKey.get(key)!), ...others(roster.pinned)].map((entry) => ({
      ...entry,
      depth: 0,
    })),
    sections: roster.sections.map((section) => ({ ...section, entries: others(section.entries) })),
    unassigned: others(roster.unassigned),
    hidden: others(roster.hidden),
  };
}
