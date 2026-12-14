/** The two places of the Bots-first layout: the Bots and their chats, or the thread workspace. */
export type NavMode = "bots" | "threads";

/** The phone tab bar's items. */
export type NavTabId = "bots" | "threads" | "more";

/** Bot home: the overview the layout opens on. */
export const BOTS_HOME_PATH = "/bots";

/** Take 4's Desk, kept as a path that leads to Bot home. */
export const DESK_PATH = "/desk";

/** How many Needs you cards the sidebar shows before "See all". */
export const SIDEBAR_NEEDS_YOU_LIMIT = 3;

// v2 keeps typed targets; v1's raw paths are not read back.
export const NAV_MODE_LAST_ROUTES_STORAGE_KEY = "nuko:nav-mode-last-routes:v2";

/**
 * A page the layout can return to, named by the router's own params: Bot home, a thread on this
 * client, a draft, or a thread read through another machine. The params are decoded, so an id
 * with a reserved character (an imported thread's colon) is kept as the thread's own id.
 */
export type NavTarget =
  | { readonly kind: "home" }
  | { readonly kind: "thread"; readonly environmentId: string; readonly threadId: string }
  | { readonly kind: "draft"; readonly draftId: string }
  | {
      readonly kind: "linked";
      readonly viaEnvironmentId: string;
      readonly environmentId: string;
      readonly threadId: string;
    };

/** Where a thread's back pill returns: Bot home or a Bot's chat. */
export type NavReturnTarget = Extract<NavTarget, { readonly kind: "home" | "thread" }>;

export const NAV_HOME: NavReturnTarget = { kind: "home" };

/** Where each mode was last, so the switch returns there. */
export interface NavLastRoutes {
  /** Bot home or a Bot's chat. */
  readonly bots: NavReturnTarget | null;
  /** A thread, a draft or a linked thread. */
  readonly threads: NavTarget | null;
}

const NO_LAST_ROUTES: NavLastRoutes = { bots: null, threads: null };

/** Any route's params; each route fills in only its own. */
export interface NavRouteParams {
  readonly environmentId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly draftId?: string | undefined;
  readonly viaEnvironmentId?: string | undefined;
  readonly linkedEnvironmentId?: string | undefined;
  readonly linkedThreadId?: string | undefined;
}

/** The page a route shows, from its path and its decoded params; null for other pages. */
export function navTargetOfRoute(pathname: string, params: NavRouteParams): NavTarget | null {
  if (pathname === BOTS_HOME_PATH || pathname === DESK_PATH) return NAV_HOME;
  const { viaEnvironmentId, linkedEnvironmentId, linkedThreadId } = params;
  if (viaEnvironmentId && linkedEnvironmentId && linkedThreadId) {
    return {
      kind: "linked",
      viaEnvironmentId,
      environmentId: linkedEnvironmentId,
      threadId: linkedThreadId,
    };
  }
  if (params.draftId) return { kind: "draft", draftId: params.draftId };
  if (params.environmentId && params.threadId) {
    return { kind: "thread", environmentId: params.environmentId, threadId: params.threadId };
  }
  return null;
}

/** The thread a target shows: a local thread, or the one a linked route reads. */
export function navTargetThread(
  target: NavTarget | null,
): { readonly environmentId: string; readonly threadId: string } | null {
  if (target?.kind !== "thread" && target?.kind !== "linked") return null;
  return { environmentId: target.environmentId, threadId: target.threadId };
}

export function sameNavTarget(left: NavTarget | null, right: NavTarget | null): boolean {
  if (left === null || right === null) return left === right;
  switch (left.kind) {
    case "home":
      return right.kind === "home";
    case "draft":
      return right.kind === "draft" && right.draftId === left.draftId;
    case "thread":
      return (
        right.kind === "thread" &&
        right.environmentId === left.environmentId &&
        right.threadId === left.threadId
      );
    case "linked":
      return (
        right.kind === "linked" &&
        right.viaEnvironmentId === left.viaEnvironmentId &&
        right.environmentId === left.environmentId &&
        right.threadId === left.threadId
      );
  }
}

/**
 * Which mode a page belongs to. Bot home and a Bot's chat are Bots; any other thread, a draft and
 * a new-thread link are Threads. Every other page (settings, pull requests, usage) belongs to
 * neither, and the mode stays as it was.
 */
export function classifyNavRoute(
  pathname: string,
  target: NavTarget | null,
  isBot: (ids: { readonly environmentId: string; readonly threadId: string }) => boolean,
): NavMode | null {
  if (target === null) return pathname === "/new" ? "threads" : null;
  if (target.kind === "home") return "bots";
  if (target.kind === "draft") return "threads";
  return isBot(target) ? "bots" : "threads";
}

/** What the stores say about a remembered page, read when the switch would open it. */
export interface NavTargetChecks {
  /** This client's shell of a thread; undefined when it holds none. */
  readonly shell: (ids: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => { readonly archivedAt: string | null } | undefined;
  /** Whether the draft is still in the composer's draft store. */
  readonly draftLive: (draftId: string) => boolean;
  /** Whether this client is connected to the machine now. */
  readonly connected: (environmentId: string) => boolean;
}

/**
 * Whether a remembered page still opens: a thread this client holds and has not archived, a draft
 * not yet discarded, or a linked thread read through a machine this client still reaches (or,
 * once it connects to the thread's own machine, a thread it holds there).
 */
export function navTargetOpens(target: NavTarget, checks: NavTargetChecks): boolean {
  switch (target.kind) {
    case "home":
      return true;
    case "draft":
      return checks.draftLive(target.draftId);
    case "thread":
      return checks.shell(target)?.archivedAt === null;
    case "linked":
      return checks.connected(target.environmentId)
        ? checks.shell(target)?.archivedAt === null
        : checks.connected(target.viaEnvironmentId);
  }
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** A saved target read back; null for anything it cannot read. */
export function parseNavTarget(value: unknown): NavTarget | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  switch (record.kind) {
    case "home":
      return NAV_HOME;
    case "draft":
      return isText(record.draftId) ? { kind: "draft", draftId: record.draftId } : null;
    case "thread":
      return isText(record.environmentId) && isText(record.threadId)
        ? { kind: "thread", environmentId: record.environmentId, threadId: record.threadId }
        : null;
    case "linked":
      return isText(record.viaEnvironmentId) &&
        isText(record.environmentId) &&
        isText(record.threadId)
        ? {
            kind: "linked",
            viaEnvironmentId: record.viaEnvironmentId,
            environmentId: record.environmentId,
            threadId: record.threadId,
          }
        : null;
    default:
      return null;
  }
}

/** A back pill's target read back; null for anything that is not Bot home or a thread. */
export function parseNavReturnTarget(value: unknown): NavReturnTarget | null {
  const target = parseNavTarget(value);
  return target?.kind === "home" || target?.kind === "thread" ? target : null;
}

export function parseNavLastRoutes(value: string | null): NavLastRoutes {
  if (value === null) return NO_LAST_ROUTES;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return NO_LAST_ROUTES;
    const record = parsed as Record<string, unknown>;
    const threads = parseNavTarget(record.threads);
    return {
      bots: parseNavReturnTarget(record.bots),
      threads: threads?.kind === "home" ? null : threads,
    };
  } catch {
    return NO_LAST_ROUTES;
  }
}

/**
 * The tab marked current on a phone. An open list sheet is the page; otherwise More's pages are
 * More's, and the rest follow the mode.
 */
export function resolveActiveTab(input: {
  readonly pathname: string;
  readonly mode: NavMode;
  /** The list sheet is open, in this mode. */
  readonly sheetOpen?: boolean;
}): NavTabId {
  if (input.sheetOpen === true) return input.mode;
  if (isMoreDestination(input.pathname)) return "more";
  // A Threads list closed without a pick leaves Bot home showing: that is Bots.
  if (input.pathname === BOTS_HOME_PATH || input.pathname === DESK_PATH) return "bots";
  return input.mode;
}

/** Pages that open from More: the utility pages and the Settings and Usage modals. */
function isMoreDestination(pathname: string): boolean {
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
 * Whether the phone tab bar shows: on Bot home, at home and over the list. Inside a chat, a
 * thread or a utility page the page's own header leads back.
 */
export function shouldShowTabBar(input: {
  readonly pathname: string;
  readonly listOpen: boolean;
}): boolean {
  return (
    input.listOpen ||
    input.pathname === BOTS_HOME_PATH ||
    input.pathname === DESK_PATH ||
    input.pathname === "/"
  );
}

interface ChatsBot {
  readonly pinnedAt: string | null;
  readonly botConfig?: { readonly chief?: boolean | undefined } | null | undefined;
}

const isChief = (bot: ChatsBot) => bot.botConfig?.chief === true;

export const isPinnedBot = (bot: ChatsBot): boolean => bot.pinnedAt !== null;

/**
 * The chief when it heads the Bots list without a pin of its own: shown first as a still tile,
 * never part of pin reordering. Null when it is pinned (it leads the pinned Bots then), hidden,
 * or missing.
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

/**
 * The Bot Bot home addresses: the chief, else the first pinned Bot, else the oldest. Null without
 * a Bot.
 */
export function homeBot<T extends ChatsBot>(bots: ReadonlyArray<T>): T | null {
  return bots.find(isChief) ?? bots.find(isPinnedBot) ?? bots[0] ?? null;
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

/** ⌘1 and ⌘2 (Ctrl off the Mac) pick a mode; every other key is left alone. */
export function navModeForShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  isMac: boolean,
): NavMode | null {
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod || event.altKey || event.shiftKey) return null;
  const digit = event.code === "Digit1" || event.code === "Digit2" ? event.code.at(-1) : event.key;
  if (digit === "1") return "bots";
  if (digit === "2") return "threads";
  return null;
}
