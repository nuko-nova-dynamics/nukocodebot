import type { NukoQuestionsWaiting } from "@t3tools/contracts/nuko/botChat";
import {
  type NukoBotNotifications,
  nukoNotifyDecision,
} from "@t3tools/contracts/nuko/notifications";

interface ApprovalRow {
  readonly key: string;
  readonly since: string;
  readonly surfacedAt?: number;
  readonly bot: {
    readonly botConfig?: { readonly notifications?: NukoBotNotifications | undefined } | null;
  };
}

// Plenty for the approvals of one session; the oldest are forgotten first.
const ANNOUNCED_LIMIT = 1_000;

/**
 * The worker approval rows to notify about now. Each request is announced at most once, even if
 * its row goes and comes back; a row that became the owner's before this app started is not news; a
 * routine's run never alerts on its own, since its Bot tells the owner.
 */
export function nukoApprovalRowsToAnnounce<Row extends ApprovalRow>(
  rows: ReadonlyArray<Row>,
  input: {
    readonly announced: Set<string>;
    readonly startedAt: number;
    readonly now: number;
    readonly isRoutineRun: (row: Row) => boolean;
  },
): ReadonlyArray<Row> {
  const due: Array<Row> = [];
  for (const row of rows) {
    if (input.announced.has(row.key)) continue;
    input.announced.add(row.key);
    if (input.announced.size > ANNOUNCED_LIMIT) {
      const oldest = input.announced.values().next().value;
      if (oldest !== undefined) input.announced.delete(oldest);
    }
    if ((row.surfacedAt ?? Date.parse(row.since)) < input.startedAt) continue;
    if (input.isRoutineRun(row)) continue;
    const level = nukoNotifyDecision({
      settings: row.bot.botConfig?.notifications,
      kind: "approval",
      now: input.now,
    });
    if (level === "notify") due.push(row);
  }
  return due;
}

/**
 * The question cards that are news: per Bot, a newest open card created after the newest one
 * seen. Answering the newest card makes an older one the newest, which is not news, and cards
 * open when the list first arrives (`seen` empty) predate this app. Updates `seen`.
 */
export function nukoNewQuestionCards(
  waiting: ReadonlyArray<NukoQuestionsWaiting>,
  seen: Map<string, string>,
  first: boolean,
): ReadonlyArray<{
  readonly botThreadId: string;
  readonly card: NonNullable<NukoQuestionsWaiting["newest"]>;
}> {
  const news = [];
  for (const bot of waiting) {
    const card = bot.newest;
    if (card === null) continue;
    const before = seen.get(bot.threadId);
    if (before !== undefined && card.createdAt <= before) continue;
    seen.set(bot.threadId, card.createdAt);
    if (!first) news.push({ botThreadId: bot.threadId, card });
  }
  return news;
}

/** How a new question card is announced: as the Bot's Questions setting says, unless it is list-only. */
export const nukoQuestionCardNotifyLevel = (
  settings: NukoBotNotifications | null | undefined,
  card: NonNullable<NukoQuestionsWaiting["newest"]>,
  now: number,
) => nukoNotifyDecision({ settings, kind: "question", now, listOnly: card.listOnly === true });

/**
 * What a worker's approval is for, in its Bot's notification: the Bot's question when it asked
 * one, else the request's own detail (the command, the file, the tool), its reason, or the
 * worker's title.
 */
export function nukoApprovalReason(input: {
  readonly question?: string | undefined;
  readonly approval?: { readonly detail?: string; readonly reason?: string } | undefined;
  readonly workerTitle?: string | undefined;
}): string {
  const candidates = [
    input.question,
    input.approval?.detail,
    input.approval?.reason,
    input.workerTitle,
  ];
  return candidates.find((candidate) => candidate !== undefined && candidate.trim() !== "") ?? "";
}

/**
 * The tag an OS notification carries: a hash of the item's tag, since Windows drops a toast whose
 * tag is longer than 64 characters and an approval's tag holds two UUIDs.
 */
export function nukoNotificationOsTag(tag: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < tag.length; index += 1) {
    hash ^= BigInt(tag.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `nuko-${hash.toString(16).padStart(16, "0")}`;
}

interface ThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
}

/**
 * Whether one of these threads (a Bot, or the worker its approval waits on) is on screen in a
 * focused window: the main window shows it, not as a pop-out placeholder, or its own pop-out
 * window is focused. A notification for it would only repeat what the owner is looking at.
 */
export function nukoShownOnScreen<Ref extends ThreadRef>(
  refs: ReadonlyArray<Ref>,
  view: {
    readonly mainFocused: boolean;
    readonly active: { readonly environmentId?: string; readonly threadId?: string };
    readonly isPoppedOut: (ref: Ref) => boolean;
    readonly isPopoutFocused: (ref: Ref) => boolean;
  },
): boolean {
  return refs.some(
    (ref) =>
      view.isPopoutFocused(ref) ||
      (view.mainFocused &&
        view.active.environmentId === ref.environmentId &&
        view.active.threadId === ref.threadId &&
        !view.isPoppedOut(ref)),
  );
}

/**
 * Names the IndexedDB database where every window of this app records which parts of each alert it
 * delivered, the Web Lock that makes reading and writing it one step, and the channel that tells
 * the other windows a part was released or an item handled.
 */
export const NUKO_ALERT_CLAIMS_KEY = "nuko:needs-you-alert-claims";
// A tag names one request, so a day covers any reconnect; older claims are dropped.
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const CLAIM_LIMIT = 1_500;

/**
 * An alert has two parts, and each window delivers whichever it can: something to see (a toast in
 * a focused window, else an OS notification) and the chime. One window delivers each part. `done`
 * means no window should deliver anything more: the owner has the Bot on screen, or handled the item.
 */
export type NukoAlertPart = "visual" | "sound";
export type NukoVisual = "toast" | "os";

/** What this window can deliver for one alert at this moment. */
export interface NukoAlertAbility {
  /** The item was handled, or this window stopped watching it. */
  readonly closed: boolean;
  /** A focused window shows the Bot, or the worker its approval waits on. */
  readonly onScreen: boolean;
  readonly visual: NukoVisual | null;
  readonly sound: boolean;
}

/**
 * What this window can deliver now, by the same rules one window alone follows: a toast while it
 * is focused and in-app toasts are on, an OS notification while it is in the background and they
 * are on and permitted, and the chime while sound is on and this window's audio can play.
 */
export function nukoAlertAbility(state: {
  readonly closed: boolean;
  readonly onScreen: boolean;
  readonly focused: boolean;
  readonly inAppToasts: boolean;
  readonly osNotifications: boolean;
  readonly sound: boolean;
  readonly soundReady: boolean;
}): NukoAlertAbility {
  return {
    closed: state.closed,
    onScreen: state.onScreen,
    visual: state.focused
      ? state.inAppToasts
        ? "toast"
        : null
      : state.osNotifications
        ? "os"
        : null,
    sound: state.sound && state.soundReady,
  };
}

export interface NukoClaimStore {
  readonly read: () => string | null;
  readonly write: (value: string) => void;
}

/**
 * `pending`: an OS notification its window made but the browser has not shown yet. `threads`: on a
 * window's view record, the threads it shows in a focused window.
 */
type Claim = {
  readonly at: number;
  readonly by: string;
  readonly pending?: true;
  readonly threads?: ReadonlyArray<string>;
};
type Claims = Record<string, Claim>;

const claimKey = (tag: string, part: NukoAlertPart | "done") => `${tag}#${part}`;
const viewKey = (by: string) => `view#${by}`;

function readClaims(store: NukoClaimStore, now: number): Claims {
  let parsed: unknown;
  try {
    parsed = JSON.parse(store.read() ?? "{}");
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object") return {};
  const kept: Claims = {};
  for (const [key, claim] of Object.entries(parsed as Record<string, unknown>)) {
    if (claim === null || typeof claim !== "object") continue;
    const { at, by, pending, threads } = claim as Record<string, unknown>;
    if (typeof at !== "number" || typeof by !== "string" || now - at >= CLAIM_TTL_MS) continue;
    kept[key] = {
      at,
      by,
      ...(pending === true ? { pending } : {}),
      ...(Array.isArray(threads)
        ? { threads: threads.filter((thread) => typeof thread === "string") }
        : {}),
    };
  }
  return kept;
}

function writeClaims(store: NukoClaimStore, claims: Claims) {
  const newest = Object.entries(claims)
    .sort(([, left], [, right]) => left.at - right.at)
    .slice(-CLAIM_LIMIT);
  store.write(JSON.stringify(Object.fromEntries(newest)));
}

export interface NukoAlertDelivery {
  /** This window marked the alert done, because the owner has the Bot on screen. */
  readonly done: boolean;
  readonly visual: NukoVisual | null;
  readonly sound: boolean;
  /** The window whose not-yet-shown OS notification kept this window from showing one. */
  readonly blockedBy: string | null;
}

/**
 * The step a window runs while it holds the claims lock: each part no window has delivered, it
 * delivers if it can right now and claims only once delivered, with no wait in between. A pending
 * claim of a window that is gone counts as unclaimed. `skip`: parts that failed here.
 */
export function nukoDeliverAlert(
  store: NukoClaimStore,
  input: {
    readonly tag: string;
    readonly by: string;
    readonly now: number;
    readonly ability: NukoAlertAbility;
    /** The alert's threads (its Bot, and the worker its approval waits on), as view keys. */
    readonly threads: ReadonlyArray<string>;
    readonly skip: ReadonlySet<NukoAlertPart>;
    /** Whether the window with this id is still open. */
    readonly ownerAlive: (by: string) => boolean;
    readonly deliver: {
      readonly visual: (visual: NukoVisual) => boolean;
      readonly sound: () => boolean;
    };
  },
): NukoAlertDelivery {
  const { tag, by, now, ability } = input;
  const delivered = {
    done: false,
    visual: null as NukoVisual | null,
    sound: false,
    blockedBy: null as string | null,
  };
  const claims = readClaims(store, now);
  if (ability.closed || claims[claimKey(tag, "done")] !== undefined) return delivered;
  // Another open window that shows one of these threads counts as on screen too, even if it never
  // announced this item (it was already waiting when that window loaded).
  const shownElsewhere = Object.entries(claims).some(
    ([key, claim]) =>
      key === viewKey(claim.by) &&
      input.ownerAlive(claim.by) &&
      claim.threads?.some((thread) => input.threads.includes(thread)) === true,
  );
  if (ability.onScreen || shownElsewhere) {
    claims[claimKey(tag, "done")] = { at: now, by };
    writeClaims(store, claims);
    return { ...delivered, done: true };
  }
  const visualClaim = claims[claimKey(tag, "visual")];
  const visualTaken =
    visualClaim !== undefined && (visualClaim.pending !== true || input.ownerAlive(visualClaim.by));
  const canShow = ability.visual !== null && !input.skip.has("visual");
  if (!visualTaken && ability.visual !== null && canShow && input.deliver.visual(ability.visual)) {
    claims[claimKey(tag, "visual")] =
      ability.visual === "os" ? { at: now, by, pending: true } : { at: now, by };
    delivered.visual = ability.visual;
  } else if (visualTaken && canShow && visualClaim.pending === true && visualClaim.by !== by) {
    delivered.blockedBy = visualClaim.by;
  }
  if (
    claims[claimKey(tag, "sound")] === undefined &&
    ability.sound &&
    !input.skip.has("sound") &&
    input.deliver.sound()
  ) {
    claims[claimKey(tag, "sound")] = { at: now, by };
    delivered.sound = true;
  }
  if (delivered.visual !== null || delivered.sound) writeClaims(store, claims);
  return delivered;
}

/**
 * Releases a part this window claimed but could not deliver after all (its OS notification
 * failed), so another window can deliver it. False when the claim is not this window's.
 */
export function nukoReleaseAlertPart(
  store: NukoClaimStore,
  input: {
    readonly tag: string;
    readonly part: NukoAlertPart;
    readonly by: string;
    readonly now: number;
  },
): boolean {
  const claims = readClaims(store, input.now);
  const key = claimKey(input.tag, input.part);
  if (claims[key]?.by !== input.by) return false;
  delete claims[key];
  writeClaims(store, claims);
  return true;
}

/**
 * Records the threads this window shows in a focused window (none when it is in the background).
 * False when nothing changed.
 */
export function nukoSetOnScreen(
  store: NukoClaimStore,
  input: { readonly by: string; readonly now: number; readonly threads: ReadonlyArray<string> },
): boolean {
  const claims = readClaims(store, input.now);
  const key = viewKey(input.by);
  if (input.threads.length === 0) {
    if (claims[key] === undefined) return false;
    delete claims[key];
  } else {
    claims[key] = { at: input.now, by: input.by, threads: input.threads };
  }
  writeClaims(store, claims);
  return true;
}

/** Records that this window's OS notification for the alert is on screen. */
export function nukoConfirmAlertShown(
  store: NukoClaimStore,
  input: { readonly tag: string; readonly by: string; readonly now: number },
): void {
  const claims = readClaims(store, input.now);
  const key = claimKey(input.tag, "visual");
  const claim = claims[key];
  if (claim?.by !== input.by || claim.pending !== true) return;
  claims[key] = { at: claim.at, by: claim.by };
  writeClaims(store, claims);
}

/** Marks an alert done once its item is handled, so a window that has not heard yet stays quiet. */
export function nukoMarkAlertDone(
  store: NukoClaimStore,
  input: { readonly tag: string; readonly by: string; readonly now: number },
): void {
  const claims = readClaims(store, input.now);
  const key = claimKey(input.tag, "done");
  if (claims[key] !== undefined) return;
  claims[key] = { at: input.now, by: input.by };
  writeClaims(store, claims);
}

/**
 * Whether a worker's announced approval was answered, here or on another device. Only a live
 * environment can tell. The worker's shell says whether anything still waits; while it waits on
 * something but no request has loaded yet, the answer is unknown, so the notification stays.
 */
export function nukoApprovalAnswered(input: {
  readonly live: boolean;
  readonly workerWaits: boolean;
  readonly openRequestIds: ReadonlyArray<string>;
  readonly requestId: string;
}): boolean {
  if (!input.live) return false;
  if (!input.workerWaits) return true;
  return input.openRequestIds.length > 0 && !input.openRequestIds.includes(input.requestId);
}

/**
 * Whether an announced question card was answered, here or on another device, from its Bot's
 * synced chat state, which lists every open card then the newest answered ones. A card it marks
 * answered is closed; a missing card is closed only once that state has shown it open, since a
 * cached state can predate the card. Updates `seenOpen`.
 */
export function nukoQuestionCardAnswered(
  card: { readonly questionId: string; seenOpen: boolean },
  questions:
    | ReadonlyArray<{ readonly questionId: string; readonly status: "open" | "answered" }>
    | undefined,
): boolean {
  if (questions === undefined) return false;
  const listed = questions.find((candidate) => candidate.questionId === card.questionId);
  if (listed?.status === "open") card.seenOpen = true;
  if (listed !== undefined) return listed.status === "answered";
  return card.seenOpen;
}
