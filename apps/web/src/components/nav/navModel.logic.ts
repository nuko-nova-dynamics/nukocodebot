/** What the list column shows: the Bots as chats, or the threads by project. */
export type NavListMode = "chats" | "threads";

/** The rail's and the tab bar's items. */
export type NavItemId = "desk" | "chats" | "threads" | "more";

export const NAV_LIST_MODE_STORAGE_KEY = "nuko:nav-list-mode:v1";
export const DEFAULT_NAV_LIST_MODE: NavListMode = "chats";

/** How many pinned Bots the rail shows while the list column is collapsed. */
export const RAIL_PINNED_BOT_LIMIT = 5;

export const DESK_PATH = "/desk";

export function parseNavListMode(value: unknown): NavListMode {
  return value === "chats" || value === "threads" ? value : DEFAULT_NAV_LIST_MODE;
}

/** Pages that open from More: the utility pages and the Settings and Usage modals. */
export function isMoreDestination(pathname: string): boolean {
  return (
    pathname === "/pull-requests" ||
    pathname === "/issues" ||
    pathname === "/workflows" ||
    pathname === "/usage" ||
    pathname === "/settings" ||
    pathname.startsWith("/settings/")
  );
}

/**
 * The Desk is a main-pane page; beside it on desktop the list always shows the Bots. On a phone
 * the list is its own full-screen page, so it shows the mode the tab bar picked.
 */
export function resolveShownListMode(
  pathname: string,
  stored: NavListMode,
  isPhone = false,
): NavListMode {
  return pathname === DESK_PATH && !isPhone ? "chats" : stored;
}

/**
 * The item marked current. On a phone with the list open, the list is the page; otherwise the
 * page decides, and a chat or thread falls back to the list it belongs to.
 */
export function resolveActiveNavItem(input: {
  readonly pathname: string;
  readonly listMode: NavListMode;
  readonly phoneListOpen?: boolean;
}): NavItemId {
  if (input.phoneListOpen === true) return input.listMode;
  if (input.pathname === DESK_PATH) return "desk";
  if (isMoreDestination(input.pathname)) return "more";
  return input.listMode;
}

/**
 * Whether the phone tab bar shows: on the Desk, on the home page and over the list. Inside a
 * chat, a thread or a utility page the page's own header leads back.
 */
export function shouldShowTabBar(input: {
  readonly pathname: string;
  readonly listOpen: boolean;
}): boolean {
  return input.listOpen || input.pathname === DESK_PATH || input.pathname === "/";
}

interface ChatsBot {
  readonly pinnedAt: string | null;
  readonly botConfig?: { readonly chief?: boolean | undefined } | null | undefined;
}

const isChief = (bot: ChatsBot) => bot.botConfig?.chief === true;

export const isPinnedBot = (bot: ChatsBot): boolean => bot.pinnedAt !== null;

/**
 * The chief when it heads the Chats strip without a pin of its own: shown first as a still tile,
 * never part of pin reordering or the rail's pinned slots. Null when it is pinned (it leads the
 * pinned Bots then), hidden, or missing.
 */
export function chatsLeadBot<T extends ChatsBot>(
  bots: ReadonlyArray<T>,
  isHidden: (bot: T) => boolean,
): T | null {
  return bots.find((bot) => isChief(bot) && !isPinnedBot(bot) && !isHidden(bot)) ?? null;
}

/** The pinned strip's order: a pinned chief first, then the pinned Bots in their pinned order. */
export function sortChatsPinned<T extends ChatsBot>(
  bots: ReadonlyArray<T>,
  sortPinned: (bots: ReadonlyArray<T>) => ReadonlyArray<T>,
): ReadonlyArray<T> {
  return [...bots.filter(isChief), ...sortPinned(bots.filter((bot) => !isChief(bot)))];
}

/** How many things need the user, per Bot key. */
export function countNeedsYouByBot<T>(
  items: ReadonlyArray<{ readonly bot: T }>,
  keyOf: (bot: T) => string,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item.bot);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** A count as a badge shows it: nothing at zero, and 99+ past two digits. */
export function formatNavCount(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? "99+" : String(count);
}
