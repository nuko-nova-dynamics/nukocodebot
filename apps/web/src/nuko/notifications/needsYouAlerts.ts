import {
  NUKO_ALERT_CLAIMS_KEY,
  type NukoAlertDelivery,
  type NukoAlertPart,
  type NukoClaimStore,
  type NukoVisual,
  nukoAlertAbility,
  nukoConfirmAlertShown,
  nukoDeliverAlert,
  nukoMarkAlertDone,
  nukoReleaseAlertPart,
  nukoSetOnScreen,
} from "./needsYouNotifications.logic";

/** What one window of this app gives its alerts: the stores all windows share, its state, its chime. */
export interface NukoAlertWindow<Ref> {
  /** Unique per window, so a window releases only its own claims. */
  readonly id: string;
  /** The Web Locks every window of this app shares; undefined where the browser has none. */
  readonly locks: LockManager | undefined;
  /**
   * The IndexedDB every window of this app shares, and the database name. Its transactions read
   * what other windows committed; localStorage can serve another process's stale copy.
   */
  readonly claims: { readonly indexedDB: () => IDBFactory; readonly name: string };
  /** Tells the other windows a part was released or an alert is over; undefined where unsupported. */
  readonly channel: BroadcastChannel | undefined;
  readonly focused: () => boolean;
  readonly settings: () => {
    readonly inAppToasts: boolean;
    /** OS notifications are on and the browser permits them. */
    readonly osNotifications: boolean;
    readonly sound: boolean;
  };
  /** Whether one of these threads is on screen in a focused window. */
  readonly onScreen: (refs: ReadonlyArray<Ref>) => boolean;
  /** The threads on screen in a focused window of this one right now, as `threadKey` gives them. */
  readonly onScreenThreads: () => ReadonlyArray<string>;
  readonly threadKey: (ref: Ref) => string;
  readonly sound: { readonly ready: () => boolean; readonly play: () => boolean };
  readonly wait: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export interface NukoOsEvents {
  readonly shown: () => void;
  readonly gone: () => void;
  readonly failed: () => void;
}

export interface NukoAlertRequest<Ref> {
  readonly tag: string;
  /** The Bot, and the worker its approval waits on. */
  readonly refs: ReadonlyArray<Ref>;
  /** The Bot's avatar for an OS notification; undefined when it cannot be drawn. */
  readonly icon: () => Promise<string | undefined>;
  /** Shows the toast and returns how to close it. `gone` runs once it leaves the screen. */
  readonly toast: (gone: () => void) => () => void;
  /**
   * Shows the OS notification and returns how to close it, or null when the browser refused it.
   * `shown` runs once it is on screen; `failed` if it could not be shown after all.
   */
  readonly os: (icon: string | undefined, events: NukoOsEvents) => (() => void) | null;
}

export interface NukoAlertPresenter<Ref> {
  /** Resolves once this window has tried to deliver the alert. */
  readonly present: (request: NukoAlertRequest<Ref>) => Promise<void>;
  /** Whether this window still tracks the alert: until it is handled, or its visual here is gone. */
  readonly isOpen: (tag: string) => boolean;
  /** The item was handled: closes the alert in every window and keeps them all quiet. */
  readonly close: (tag: string) => Promise<void>;
  /**
   * This window stops watching the item, which may still be open: it closes what it shows and
   * leaves the alert to the other windows.
   */
  readonly dismiss: (tag: string) => void;
  /**
   * Focus or the visible thread changed: records the threads this window shows, for the other
   * windows to check, and marks done each open alert whose Bot is now on screen.
   */
  readonly recheck: () => void;
  /** Closes what this window shows, as the app stops. */
  readonly closeAll: () => void;
  readonly stop: () => void;
}

/**
 * Wires an OS notification to its alert. Chromium ignores `close()` while it is still preparing a
 * notification and shows it anyway, so a close asked for before `show` closes it on `show`.
 */
export function nukoTrackOsNotification(
  notification: Pick<Notification, "close" | "addEventListener">,
  events: NukoOsEvents,
): () => void {
  let dismissed = false;
  notification.addEventListener("show", () => {
    if (dismissed) notification.close();
    else events.shown();
  });
  notification.addEventListener("close", events.gone);
  notification.addEventListener("error", events.failed);
  return () => {
    dismissed = true;
    notification.close();
  };
}

/**
 * A background window waits this long before it delivers, so a focused window of this app goes
 * first: it shows its toast, or marks the alert done because Julio has the Bot on screen.
 */
export const NUKO_ALERT_BACKGROUND_DELAY_MS = 400;
/** How long a window stays ready to take a part another window released or left. */
export const NUKO_ALERT_RETRY_MS = 60_000;
/** Drawing the avatar never holds an alert back longer than this. */
const ICON_TIMEOUT_MS = 2_000;
const CLAIMS_STORE = "claims";

const windowLock = (id: string) => `${NUKO_ALERT_CLAIMS_KEY}:window:${id}`;

interface Entry<Ref> {
  readonly request: NukoAlertRequest<Ref>;
  readonly presentedAt: number;
  readonly failed: Set<NukoAlertPart>;
  closed: boolean;
  /** The avatar is drawn (or could not be): an OS notification can show now. */
  iconSettled: boolean;
  icon: string | undefined;
  closeVisual: (() => void) | null;
  /** Waits for a window whose pending OS notification blocks this one. */
  waitingFor: string | null;
}

/**
 * Delivers each Bot alert once across the windows of this app. A window claims each part (something
 * to see, the chime) under one Web Lock only in the step that delivered it. An OS notification that
 * fails, or whose window closes before it shows, is left to the other windows that know the alert.
 */
export function createNukoAlertPresenter<Ref>(win: NukoAlertWindow<Ref>): NukoAlertPresenter<Ref> {
  const entries = new Map<string, Entry<Ref>>();
  const alone: NukoClaimStore = { read: () => null, write: () => undefined };

  // Held while this window lives, so the others can tell it is gone.
  let endLife = () => {};
  const alive =
    win.locks === undefined
      ? Promise.resolve()
      : new Promise<void>((granted) => {
          void win
            .locks!.request(windowLock(win.id), () => {
              granted();
              return new Promise<void>((end) => (endLife = end));
            })
            .catch(() => granted());
        });

  let database: Promise<IDBDatabase | null> | undefined;
  const openDatabase = () =>
    (database ??= new Promise<IDBDatabase | null>((resolve) => {
      try {
        const request = win.claims.indexedDB().open(win.claims.name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(CLAIMS_STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }));

  /** Runs one step on the claims, committed before the lock passes to the next window. */
  const transact = async <T>(step: (store: NukoClaimStore) => T): Promise<T> => {
    const db = await openDatabase();
    // No IndexedDB: this window decides alone.
    if (db === null) return step(alone);
    return new Promise<T>((resolve) => {
      let result: T | undefined;
      let ran = false;
      const finish = () => resolve(ran ? (result as T) : step(alone));
      try {
        const transaction = db.transaction(CLAIMS_STORE, "readwrite");
        const objects = transaction.objectStore(CLAIMS_STORE);
        const read = objects.get(CLAIMS_STORE);
        read.onsuccess = () => {
          let next: string | undefined;
          ran = true;
          result = step({
            read: () => (typeof read.result === "string" ? read.result : null),
            write: (value) => (next = value),
          });
          if (next !== undefined) objects.put(next, CLAIMS_STORE);
        };
        // A failed commit loses the claim, never the delivery: at worst another window repeats it.
        transaction.oncomplete = finish;
        transaction.onabort = finish;
      } catch {
        finish();
      }
    });
  };

  const withClaims = async <T>(
    step: (store: NukoClaimStore, ownerAlive: (by: string) => boolean) => T,
  ): Promise<T | undefined> => {
    await alive;
    if (win.locks === undefined) return transact((store) => step(store, () => true));
    const locks = win.locks;
    let ran = false;
    try {
      return await locks.request(NUKO_ALERT_CLAIMS_KEY, async () => {
        ran = true;
        const { held = [] } = await locks.query();
        const open = new Set(held.map((lock) => lock.name));
        return transact((store) => step(store, (by) => by === win.id || open.has(windowLock(by))));
      });
    } catch (error) {
      // Never run a step twice. A document that is going away (not fully active, or its request
      // aborted) takes no part; a browser that refuses the lock otherwise lets this window decide alone.
      const name = (error as { readonly name?: unknown } | null)?.name;
      if (ran || name === "InvalidStateError" || name === "AbortError") return undefined;
      return transact((store) => step(store, () => true));
    }
  };

  const retryOpen = (tag: string, entry: Entry<Ref>) =>
    entries.get(tag) === entry &&
    !entry.closed &&
    win.now() - entry.presentedAt <= NUKO_ALERT_RETRY_MS;

  const closeHere = (tag: string) => {
    const entry = entries.get(tag);
    if (entry === undefined) return;
    entries.delete(tag);
    entry.closed = true;
    entry.closeVisual?.();
  };

  /**
   * The alert is over (handled, or its Bot on screen): every window closes what it shows for it,
   * including an OS notification the browser is still preparing.
   */
  const endEverywhere = (tag: string) => {
    closeHere(tag);
    win.channel?.postMessage({ over: tag });
  };

  /** Gives up this window's claim on an alert's visual, so the other windows try again. */
  const release = (tag: string) =>
    void withClaims((store) =>
      nukoReleaseAlertPart(store, { tag, part: "visual", by: win.id, now: win.now() }),
    ).then((released) => {
      if (released === true) win.channel?.postMessage({ released: tag });
    });

  const show = (tag: string, entry: Entry<Ref>, visual: NukoVisual): boolean => {
    let settled = false;
    const gone = () => {
      if (settled) return;
      settled = true;
      entry.closeVisual = null;
      if (entries.get(tag) === entry) entries.delete(tag);
    };
    const failed = () => {
      if (settled) return;
      settled = true;
      entry.closeVisual = null;
      entry.failed.add("visual");
      release(tag);
    };
    const shown = () => {
      if (settled) return;
      // One IndexedDB transaction is atomic on its own; skipping the lock confirms sooner.
      void transact((store) => nukoConfirmAlertShown(store, { tag, by: win.id, now: win.now() }));
    };
    try {
      const close =
        visual === "toast"
          ? entry.request.toast(gone)
          : entry.request.os(entry.icon, { shown, gone, failed });
      if (close === null) return false;
      entry.closeVisual = close;
      return true;
    } catch {
      return false;
    }
  };

  /** While a window's pending OS notification blocks this one, waits for that window to close. */
  const waitForOwner = (tag: string, entry: Entry<Ref>, owner: string) => {
    if (win.locks === undefined || entry.waitingFor === owner) return;
    entry.waitingFor = owner;
    const left = entry.presentedAt + NUKO_ALERT_RETRY_MS - win.now();
    void win.locks
      .request(windowLock(owner), { signal: AbortSignal.timeout(Math.max(1, left)) }, () => {})
      .then(
        () => {
          entry.waitingFor = null;
          if (retryOpen(tag, entry)) void attempt(tag, entry);
        },
        () => {
          entry.waitingFor = null;
        },
      );
  };

  const attempt = async (
    tag: string,
    entry: Entry<Ref>,
  ): Promise<NukoAlertDelivery | undefined> => {
    const delivered = await withClaims((store, ownerAlive) => {
      const settings = win.settings();
      return nukoDeliverAlert(store, {
        tag,
        by: win.id,
        now: win.now(),
        // Read at this moment, inside the lock: nothing can change between it and the claim.
        ability: nukoAlertAbility({
          closed: entry.closed || entries.get(tag) !== entry,
          onScreen: win.onScreen(entry.request.refs),
          focused: win.focused(),
          inAppToasts: settings.inAppToasts,
          // An OS notification waits for the avatar, so it always carries it.
          osNotifications: settings.osNotifications && entry.iconSettled,
          sound: settings.sound,
          soundReady: win.sound.ready(),
        }),
        threads: entry.request.refs.map((ref) => win.threadKey(ref)),
        skip: entry.failed,
        ownerAlive,
        deliver: {
          visual: (visual) => show(tag, entry, visual),
          sound: () => {
            try {
              return win.sound.play();
            } catch {
              return false;
            }
          },
        },
      });
    });
    if (delivered?.blockedBy != null) waitForOwner(tag, entry, delivered.blockedBy);
    return delivered;
  };

  const present = async (request: NukoAlertRequest<Ref>) => {
    const { tag } = request;
    if (entries.has(tag)) return;
    const entry: Entry<Ref> = {
      request,
      presentedAt: win.now(),
      failed: new Set(),
      closed: false,
      iconSettled: false,
      icon: undefined,
      closeVisual: null,
      waitingFor: null,
    };
    entries.set(tag, entry);
    const first = win.focused() || win.onScreen(request.refs);
    // A focused window goes first and at once: it marks the alert done while the Bot is on
    // screen, or shows its toast. Only an OS notification waits for the avatar.
    if (first && (await attempt(tag, entry))?.done === true) return endEverywhere(tag);
    const [icon] = await Promise.all([
      Promise.race([
        request.icon().catch(() => undefined),
        win.wait(ICON_TIMEOUT_MS).then(() => undefined),
      ]),
      first ? undefined : win.wait(NUKO_ALERT_BACKGROUND_DELAY_MS),
    ]);
    entry.icon = icon;
    entry.iconSettled = true;
    if (entries.get(tag) !== entry) return;
    if ((await attempt(tag, entry))?.done === true) endEverywhere(tag);
  };

  const markDoneIfOnScreen = (tag: string, entry: Entry<Ref>) =>
    withClaims((store, ownerAlive) =>
      nukoDeliverAlert(store, {
        tag,
        by: win.id,
        now: win.now(),
        // Delivers nothing: an alert coming back late would only surprise.
        ability: {
          closed: entry.closed || entries.get(tag) !== entry,
          onScreen: win.onScreen(entry.request.refs),
          visual: null,
          sound: false,
        },
        threads: entry.request.refs.map((ref) => win.threadKey(ref)),
        skip: entry.failed,
        ownerAlive,
        deliver: { visual: () => false, sound: () => false },
      }),
    ).then((delivered) => {
      if (delivered?.done === true) endEverywhere(tag);
    });

  /** What this window last recorded as on screen, so focus events that change nothing write nothing. */
  let lastView = "";

  const onMessage = (event: MessageEvent) => {
    const data = event.data as { readonly released?: unknown; readonly over?: unknown } | null;
    if (typeof data?.over === "string") return closeHere(data.over);
    const tag = data?.released;
    if (typeof tag !== "string") return;
    const entry = entries.get(tag);
    if (entry !== undefined && entry.iconSettled && retryOpen(tag, entry)) void attempt(tag, entry);
  };
  win.channel?.addEventListener("message", onMessage);

  return {
    present,
    isOpen: (tag) => entries.has(tag),
    close: async (tag) => {
      if (!entries.has(tag)) return;
      // The window showing it may not have heard yet.
      endEverywhere(tag);
      await withClaims((store) => nukoMarkAlertDone(store, { tag, by: win.id, now: win.now() }));
    },
    dismiss: (tag) => {
      const shownHere = entries.get(tag)?.closeVisual != null;
      closeHere(tag);
      if (shownHere) release(tag);
    },
    recheck: () => {
      const threads = win.onScreenThreads();
      const view = threads.join("\n");
      // Without Web Locks (plain HTTP) no window can tell whether another is still open, so a
      // record a closed tab left would keep the others quiet; views are shared only with them.
      if (win.locks !== undefined && view !== lastView) {
        lastView = view;
        void withClaims((store) => nukoSetOnScreen(store, { by: win.id, now: win.now(), threads }));
      }
      for (const [tag, entry] of entries)
        if (!entry.closed && win.onScreen(entry.request.refs)) void markDoneIfOnScreen(tag, entry);
    },
    closeAll: () => {
      for (const tag of entries.keys()) closeHere(tag);
    },
    stop: () => {
      win.channel?.removeEventListener("message", onMessage);
      win.channel?.close();
      endLife();
    },
  };
}
