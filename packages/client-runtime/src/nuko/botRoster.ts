import {
  compareNukoSidebarLayouts,
  NUKO_SIDEBAR_SECTION_NAME_MAX,
  type NukoSidebarLayout,
  type NukoSidebarSection,
} from "@t3tools/contracts/nuko/botChat";

export interface NukoRosterEntry<T> {
  readonly bot: T;
  readonly key: string;
  /** Steps in from the Bot it reports to; only in the reporting-order list. */
  readonly depth: number;
}

export interface NukoRosterSection<T> {
  readonly id: string;
  readonly name: string;
  readonly collapsed: boolean;
  readonly entries: ReadonlyArray<NukoRosterEntry<T>>;
}

/** The Bot roster as the owner arranged it. Each Bot shows in exactly one place. */
export interface NukoRoster<T> {
  readonly pinned: ReadonlyArray<NukoRosterEntry<T>>;
  readonly sections: ReadonlyArray<NukoRosterSection<T>>;
  readonly unassigned: ReadonlyArray<NukoRosterEntry<T>>;
  readonly hidden: ReadonlyArray<NukoRosterEntry<T>>;
}

/** Where a Bot can be dropped outside the pinned row. */
export type NukoRosterGroup =
  | { readonly kind: "unassigned" }
  | { readonly kind: "section"; readonly id: string };

export function nukoEmptySidebarLayout(updatedAt: string): NukoSidebarLayout {
  return { updatedAt, sections: [], unassigned: [], hidden: [] };
}

/** The copy to show of those the servers keep: the latest edit. */
export function nukoNewestSidebarLayout(
  layouts: ReadonlyArray<NukoSidebarLayout | null | undefined>,
): NukoSidebarLayout | null {
  let newest: NukoSidebarLayout | null = null;
  for (const layout of layouts) {
    if (layout == null || Number.isNaN(Date.parse(layout.updatedAt))) continue;
    if (newest === null || compareNukoSidebarLayouts(layout, newest) > 0) newest = layout;
  }
  return newest;
}

/**
 * Splits Bots in reporting order into the pinned row, the owner's sections, the rest and the hidden
 * ones. Pinned and hidden Bots keep their section, so unpinning or showing one puts it back.
 * Without an order of his own, the rest keep the reporting tree's indent.
 */
export function nukoArrangeRoster<T>(input: {
  readonly tree: ReadonlyArray<{ readonly bot: T; readonly depth: number }>;
  readonly layout: NukoSidebarLayout | null;
  readonly keyOf: (bot: T) => string;
  readonly isPinned: (bot: T) => boolean;
  /** The pinned Bots in their pinned order. */
  readonly sortPinned: (bots: ReadonlyArray<T>) => ReadonlyArray<T>;
}): NukoRoster<T> {
  const { tree, layout, keyOf } = input;
  const hiddenKeys = new Set(layout?.hidden ?? []);
  const byKey = new Map(tree.map((entry) => [keyOf(entry.bot), entry]));
  const placed = new Set<string>();
  const flat = (bot: T): NukoRosterEntry<T> => ({ bot, key: keyOf(bot), depth: 0 });

  const hidden = tree.filter((entry) => hiddenKeys.has(keyOf(entry.bot))).map((e) => flat(e.bot));
  for (const entry of hidden) placed.add(entry.key);

  const pinned = input
    .sortPinned(tree.map((entry) => entry.bot).filter((bot) => input.isPinned(bot)))
    .filter((bot) => !placed.has(keyOf(bot)))
    .map(flat);
  for (const entry of pinned) placed.add(entry.key);

  const sections = (layout?.sections ?? []).map((section) => {
    const entries: NukoRosterEntry<T>[] = [];
    for (const key of section.bots) {
      const entry = byKey.get(key);
      if (entry === undefined || placed.has(key)) continue;
      placed.add(key);
      entries.push(flat(entry.bot));
    }
    return { id: section.id, name: section.name, collapsed: section.collapsed === true, entries };
  });

  const ordered: NukoRosterEntry<T>[] = [];
  for (const key of layout?.unassigned ?? []) {
    const entry = byKey.get(key);
    if (entry === undefined || placed.has(key)) continue;
    placed.add(key);
    ordered.push(flat(entry.bot));
  }
  // Each Bot's manager is the nearest earlier Bot one level up in the reporting tree.
  const managerOf = new Map<string, string>();
  const chain: string[] = [];
  for (const entry of tree) {
    chain.length = Math.min(chain.length, entry.depth);
    const manager = chain[entry.depth - 1];
    if (manager !== undefined) managerOf.set(keyOf(entry.bot), manager);
    chain[entry.depth] = keyOf(entry.bot);
  }
  // A Bot whose manager sits elsewhere starts flush, so it never hangs under a stranger. It and
  // its reports wait until the tree they came from ends, so no row splits a manager from its
  // later reports.
  const shownDepth = new Map<string, number>();
  const treeEntries: NukoRosterEntry<T>[] = [];
  let deferred: NukoRosterEntry<T>[] = [];
  const deferredKeys = new Set<string>();
  for (const entry of tree) {
    if (entry.depth === 0) {
      treeEntries.push(...deferred);
      deferred = [];
    }
    const key = keyOf(entry.bot);
    if (placed.has(key)) continue;
    const manager = managerOf.get(key);
    const managerDepth = shownDepth.get(manager ?? "");
    const depth = ordered.length > 0 || managerDepth === undefined ? 0 : managerDepth + 1;
    shownDepth.set(key, depth);
    const row = { bot: entry.bot, key, depth };
    const orphan = manager !== undefined && managerDepth === undefined;
    if (ordered.length === 0 && (orphan || deferredKeys.has(manager ?? ""))) {
      deferredKeys.add(key);
      deferred.push(row);
    } else {
      treeEntries.push(row);
    }
  }
  treeEntries.push(...deferred);
  return { pinned, sections, unassigned: [...ordered, ...treeEntries], hidden };
}

const withoutKey = (keys: ReadonlyArray<string>, key: string) => keys.filter((k) => k !== key);

const touch = (
  layout: NukoSidebarLayout,
  now: string,
  change: Partial<Omit<NukoSidebarLayout, "updatedAt">>,
): NukoSidebarLayout => ({ ...layout, ...change, updatedAt: now });

/** Trims a name the owner typed to what a section can hold. Null when nothing is left. */
export function nukoSectionName(name: string): string | null {
  const trimmed = name.replace(/\s+/g, " ").trim().slice(0, NUKO_SIDEBAR_SECTION_NAME_MAX).trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function nukoCreateSection(
  layout: NukoSidebarLayout,
  section: { readonly id: string; readonly name: string },
  now: string,
): NukoSidebarLayout {
  const created: NukoSidebarSection = { id: section.id, name: section.name, bots: [] };
  return touch(layout, now, { sections: [...layout.sections, created] });
}

const editSection = (
  layout: NukoSidebarLayout,
  id: string,
  now: string,
  edit: (section: NukoSidebarSection) => NukoSidebarSection,
) =>
  touch(layout, now, {
    sections: layout.sections.map((section) => (section.id === id ? edit(section) : section)),
  });

export function nukoRenameSection(
  layout: NukoSidebarLayout,
  id: string,
  name: string,
  now: string,
): NukoSidebarLayout {
  return editSection(layout, id, now, (section) => ({ ...section, name }));
}

export function nukoSetSectionCollapsed(
  layout: NukoSidebarLayout,
  id: string,
  collapsed: boolean,
  now: string,
): NukoSidebarLayout {
  return editSection(layout, id, now, ({ collapsed: _old, ...section }) =>
    collapsed ? { ...section, collapsed: true } : section,
  );
}

/** Moves a section `offset` places up (negative) or down; unchanged at either end. */
export function nukoMoveSection(
  layout: NukoSidebarLayout,
  id: string,
  offset: number,
  now: string,
): NukoSidebarLayout {
  const from = layout.sections.findIndex((section) => section.id === id);
  const to = from + offset;
  if (from === -1 || to < 0 || to >= layout.sections.length || to === from) return layout;
  const sections = [...layout.sections];
  const [moved] = sections.splice(from, 1);
  sections.splice(to, 0, moved!);
  return touch(layout, now, { sections });
}

/** Its Bots go back to the list outside any section. */
export function nukoDeleteSection(
  layout: NukoSidebarLayout,
  id: string,
  now: string,
): NukoSidebarLayout {
  return touch(layout, now, { sections: layout.sections.filter((section) => section.id !== id) });
}

export function nukoSetBotHidden(
  layout: NukoSidebarLayout,
  key: string,
  hidden: boolean,
  now: string,
): NukoSidebarLayout {
  const rest = withoutKey(layout.hidden, key);
  return touch(layout, now, { hidden: hidden ? [...rest, key] : rest });
}

/**
 * Puts a Bot at `index` among the Bots `group` shows now, and takes it out of every other
 * section. `shown` is that group's Bots as displayed, so Bots a section lists but this client
 * does not see keep their places.
 */
export function nukoMoveBot(
  layout: NukoSidebarLayout,
  move: {
    readonly key: string;
    readonly to: NukoRosterGroup;
    readonly index: number;
    readonly shown: ReadonlyArray<string>;
  },
  now: string,
): NukoSidebarLayout {
  const { key, to } = move;
  const shown = withoutKey(move.shown, key);
  const before = shown[Math.max(0, move.index)];
  const insert = (keys: ReadonlyArray<string>) => {
    const rest = withoutKey(keys, key);
    const at = before === undefined ? -1 : rest.indexOf(before);
    return at === -1 ? [...rest, key] : [...rest.slice(0, at), key, ...rest.slice(at)];
  };
  const sections = layout.sections.map((section) =>
    to.kind === "section" && section.id === to.id
      ? { ...section, bots: insert(section.bots) }
      : { ...section, bots: withoutKey(section.bots, key) },
  );
  // The list outside sections keeps every shown Bot once the owner orders it, so the order holds;
  // Bots only other clients see stay listed after them.
  const unassigned =
    to.kind === "unassigned"
      ? [...insert(shown), ...layout.unassigned.filter((k) => k !== key && !shown.includes(k))]
      : withoutKey(layout.unassigned, key);
  return touch(layout, now, { sections, unassigned });
}
