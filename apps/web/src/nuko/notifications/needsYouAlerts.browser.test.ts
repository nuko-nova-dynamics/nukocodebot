import { describe, expect, it, vi } from "vite-plus/test";

import {
  createNukoAlertPresenter,
  NUKO_ALERT_BACKGROUND_DELAY_MS,
  type NukoAlertPresenter,
  nukoTrackOsNotification,
} from "./needsYouAlerts";
import { NUKO_ALERT_CLAIMS_KEY } from "./needsYouNotifications.logic";

// Each window is a same-origin iframe: its own document and lock requests, sharing this origin's
// Web Locks, IndexedDB and BroadcastChannel with the others, as browser tabs do. Removing an
// iframe ends its document as closing a tab does. Time is a test clock that every window shares.

const TAG = "nuko-question:q1";
const AVATAR = "data:image/png;base64,avatar";

interface WindowState {
  focused: boolean;
  onScreen: boolean;
  inAppToasts: boolean;
  osNotifications: boolean;
  sound: boolean;
  soundReady: boolean;
  /** The threads this window shows in a focused window. */
  viewing: string[];
  /** False for a page served over plain HTTP, where browsers offer no Web Locks. */
  webLocks: boolean;
}

interface TestWindow {
  readonly state: WindowState;
  /** What this window delivered, in order: "toast", "os:<icon>", "chime". */
  readonly shown: string[];
  /** The visuals this window closed: "toast", "os". */
  readonly closed: string[];
  readonly osEvents: Array<{ readonly gone: () => void; readonly failed: () => void }>;
  readonly presenter: NukoAlertPresenter<string>;
  readonly claimed: Promise<void>;
  /** Presents the question alert for the Bot "bot", or another one. */
  readonly present: (alert?: { readonly tag: string; readonly refs: string[] }) => Promise<void>;
  /** Ends the window's document, its timers and its lock requests, as closing its tab does. */
  readonly closeTab: () => void;
}

function testClock() {
  let now = 0;
  const timers: Array<{ at: number; owner: object; resolve: () => void }> = [];
  return {
    now: () => now,
    wait: (owner: object, ms: number) =>
      new Promise<void>((resolve) => timers.push({ at: now + ms, owner, resolve })),
    advance: (ms: number) => {
      now += ms;
      for (const timer of timers.filter((candidate) => candidate.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.resolve();
      }
    },
    drop: (owner: object) => {
      for (const timer of timers.filter((candidate) => candidate.owner === owner))
        timers.splice(timers.indexOf(timer), 1);
    },
  };
}

let scenes = 0;

function openScene() {
  const clock = testClock();
  const windows: TestWindow[] = [];
  // A database per test, so no claim outlives its test.
  const database = `nuko-alert-claims-test-${(scenes += 1)}`;
  const open = (
    state: Partial<WindowState> = {},
    icon: () => Promise<string | undefined> = () => Promise.resolve(AVATAR),
  ): TestWindow => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const view = frame.contentWindow as (Window & typeof globalThis) | null;
    if (view === null) throw new Error("The iframe has no window.");
    const shown: string[] = [];
    const closed: string[] = [];
    const osEvents: TestWindow["osEvents"] = [];
    const windowState: WindowState = {
      focused: false,
      onScreen: false,
      inAppToasts: true,
      osNotifications: true,
      sound: true,
      soundReady: true,
      viewing: [],
      webLocks: true,
      ...state,
    };
    const firstClaim = Promise.withResolvers<void>();
    const locks = {
      query: () => view.navigator.locks.query(),
      request: async (...args: Parameters<LockManager["request"]>) => {
        try {
          return await view.navigator.locks.request(...args);
        } finally {
          if (args[0] === NUKO_ALERT_CLAIMS_KEY) firstClaim.resolve();
        }
      },
    } as LockManager;
    const presenter = createNukoAlertPresenter<string>({
      id: `window-${windows.length}`,
      locks: windowState.webLocks ? locks : undefined,
      claims: { indexedDB: () => view.indexedDB, name: database },
      channel: new view.BroadcastChannel(NUKO_ALERT_CLAIMS_KEY),
      focused: () => windowState.focused,
      settings: () => ({
        inAppToasts: windowState.inAppToasts,
        osNotifications: windowState.osNotifications,
        sound: windowState.sound,
      }),
      onScreen: () => windowState.onScreen,
      onScreenThreads: () => windowState.viewing,
      threadKey: (ref) => ref,
      sound: {
        ready: () => windowState.soundReady,
        play: () => {
          shown.push("chime");
          return true;
        },
      },
      wait: (ms) => clock.wait(frame, ms),
      now: clock.now,
    });
    const testWindow: TestWindow = {
      state: windowState,
      shown,
      closed,
      osEvents,
      presenter,
      claimed: firstClaim.promise,
      present: (alert = { tag: TAG, refs: ["bot"] }) =>
        presenter.present({
          ...alert,
          icon,
          toast: () => {
            shown.push("toast");
            return () => closed.push("toast");
          },
          os: (avatar, events) => {
            shown.push(`os:${avatar ?? "no avatar"}`);
            osEvents.push(events);
            return () => closed.push("os");
          },
        }),
      closeTab: () => {
        clock.drop(frame);
        frame.remove();
      },
    };
    windows.push(testWindow);
    return testWindow;
  };
  return {
    open,
    /** Lets every background window's wait run out. */
    passBackgroundDelay: () => clock.advance(NUKO_ALERT_BACKGROUND_DELAY_MS),
    shown: () => windows.flatMap((testWindow) => testWindow.shown).sort(),
    /** The claims every window shares, read from this page. */
    claims: () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const opening = indexedDB.open(database, 1);
        opening.onupgradeneeded = () => opening.result.createObjectStore("claims");
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const read = db.transaction("claims").objectStore("claims").get("claims");
          read.onerror = () => reject(read.error);
          read.onsuccess = () => {
            db.close();
            resolve(JSON.parse(typeof read.result === "string" ? read.result : "{}"));
          };
        };
      }),
    [Symbol.dispose]: () => {
      for (const testWindow of windows) {
        testWindow.presenter.stop();
        testWindow.closeTab();
      }
      indexedDB.deleteDatabase(database);
    },
  };
}

/** Holds the claims lock from this page until released. */
async function holdClaimsLock() {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await new Promise<void>((granted) => {
    void navigator.locks.request(NUKO_ALERT_CLAIMS_KEY, () => {
      granted();
      return held;
    });
  });
  return { release, [Symbol.dispose]: release };
}

async function pendingClaims(): Promise<number> {
  const { pending = [] } = await navigator.locks.query();
  return pending.filter((request) => request.name === NUKO_ALERT_CLAIMS_KEY).length;
}

const waitForPendingClaims = (count: number) =>
  vi.waitFor(async () => expect(await pendingClaims()).toBe(count));

describe("one alert across windows, with real cross-tab locks", () => {
  it("two background windows that can both deliver show one OS notification and one chime", async () => {
    using scene = openScene();
    const presenting = Promise.all([scene.open().present(), scene.open().present()]);
    scene.passBackgroundDelay();
    await presenting;
    expect(scene.shown()).toEqual(["chime", `os:${AVATAR}`]);
  });

  it("a window closed while its claim waits for the lock claims nothing; the other window alerts", async () => {
    using scene = openScene();
    using lock = await holdClaimsLock();
    const closing = scene.open({ focused: true });
    void closing.present();
    await waitForPendingClaims(1);
    closing.closeTab();
    // The browser drops the request of a document that ended.
    await waitForPendingClaims(0);
    const other = scene.open();
    const presenting = other.present();
    scene.passBackgroundDelay();
    await waitForPendingClaims(1);
    lock.release();
    await presenting;
    expect(closing.shown).toEqual([]);
    expect(other.shown).toEqual([`os:${AVATAR}`, "chime"]);
  });

  // Codex rounds 4 and 5 (S1), and round 7 (S6): stopping watching is not handling.
  it("a window that stops watching while it waits for the lock leaves the alert to another", async () => {
    using scene = openScene();
    using lock = await holdClaimsLock();
    const stopping = scene.open({ focused: true });
    const other = scene.open();
    const presenting = Promise.all([stopping.present(), other.present()]);
    await waitForPendingClaims(1);
    stopping.presenter.dismiss(TAG);
    scene.passBackgroundDelay();
    await waitForPendingClaims(2);
    lock.release();
    await presenting;
    expect(stopping.shown).toEqual([]);
    expect(other.shown).toEqual([`os:${AVATAR}`, "chime"]);
  });

  // Codex round 5 (R5-1).
  it("a window that loses focus while it waits for the lock shows the OS notification, not a toast", async () => {
    using scene = openScene();
    using lock = await holdClaimsLock();
    const blurring = scene.open({ focused: true });
    const presenting = blurring.present();
    await waitForPendingClaims(1);
    blurring.state.focused = false;
    lock.release();
    await presenting;
    // The chime goes at once; the OS notification once its avatar is drawn.
    expect(blurring.shown).toEqual(["chime", `os:${AVATAR}`]);
  });

  // Codex round 6 (R5-2).
  it("Sound only: an untouched focused tab leaves the chime to a tab whose audio can play", async () => {
    using scene = openScene();
    const soundOnly = { inAppToasts: false, osNotifications: false };
    const untouched = scene.open({ ...soundOnly, focused: true, soundReady: false });
    const unlocked = scene.open(soundOnly);
    const presenting = Promise.all([untouched.present(), unlocked.present()]);
    scene.passBackgroundDelay();
    await presenting;
    expect(untouched.shown).toEqual([]);
    expect(unlocked.shown).toEqual(["chime"]);
  });

  // Codex round 6 (R6-1).
  it("toasts off: the focused window chimes and a background window shows the OS notification", async () => {
    using scene = openScene();
    const focused = scene.open({ focused: true, inAppToasts: false });
    const background = scene.open();
    const presenting = Promise.all([focused.present(), background.present()]);
    await focused.claimed;
    scene.passBackgroundDelay();
    await presenting;
    expect(focused.shown).toEqual(["chime"]);
    expect(background.shown).toEqual([`os:${AVATAR}`]);
  });

  // Codex round 6 (R6-2).
  it("an OS notification allowed while the window waits for the lock still carries the avatar", async () => {
    using scene = openScene();
    using lock = await holdClaimsLock();
    const background = scene.open({ osNotifications: false });
    const presenting = background.present();
    scene.passBackgroundDelay();
    await waitForPendingClaims(1);
    background.state.osNotifications = true;
    lock.release();
    await presenting;
    expect(background.shown).toEqual([`os:${AVATAR}`, "chime"]);
  });

  it("a focused window's toast keeps a background window from a second, OS alert", async () => {
    using scene = openScene();
    const focused = scene.open({ focused: true });
    const background = scene.open({ soundReady: false });
    const presenting = Promise.all([focused.present(), background.present()]);
    await focused.claimed;
    scene.passBackgroundDelay();
    await presenting;
    expect(focused.shown).toEqual(["toast", "chime"]);
    expect(background.shown).toEqual([]);
  });

  it("no alert anywhere while a focused window shows the Bot", async () => {
    using scene = openScene();
    const looking = scene.open({ focused: true, onScreen: true });
    const presenting = Promise.all([looking.present(), scene.open().present()]);
    await looking.claimed;
    scene.passBackgroundDelay();
    await presenting;
    expect(scene.shown()).toEqual([]);
  });

  it("an OS notification that fails after its claim is released and shown by another window", async () => {
    using scene = openScene();
    const first = scene.open();
    const firstPresenting = first.present();
    scene.passBackgroundDelay();
    await firstPresenting;
    const second = scene.open();
    const secondPresenting = second.present();
    scene.passBackgroundDelay();
    await secondPresenting;
    expect([first.shown, second.shown]).toEqual([[`os:${AVATAR}`, "chime"], []]);
    first.osEvents[0]?.failed();
    await vi.waitFor(() => expect(second.shown).toEqual([`os:${AVATAR}`]));
    // The chime already played, so only the failed part moved.
    expect(first.shown).toEqual([`os:${AVATAR}`, "chime"]);
  });

  it("an item handled in one window keeps a window that has not heard yet quiet", async () => {
    using scene = openScene();
    const first = scene.open();
    const presenting = first.present();
    scene.passBackgroundDelay();
    await presenting;
    await first.presenter.close(TAG);
    expect([first.presenter.isOpen(TAG), first.closed]).toEqual([false, ["os"]]);
    const late = scene.open({ focused: true });
    await late.present();
    expect(late.shown).toEqual([]);
  });

  // Codex round 7 (S5).
  it("an item handled in a window that showed nothing closes the OS notification another window shows", async () => {
    using scene = openScene();
    const showing = scene.open();
    const showingPresents = showing.present();
    scene.passBackgroundDelay();
    await showingPresents;
    const other = scene.open();
    const otherPresents = other.present();
    scene.passBackgroundDelay();
    await otherPresents;
    await other.presenter.close(TAG);
    await vi.waitFor(() => expect(showing.closed).toEqual(["os"]));
    expect(showing.presenter.isOpen(TAG)).toBe(false);
  });

  // Codex round 7 (S2).
  it("a window that closes before the browser shows its OS notification leaves it to another", async () => {
    using scene = openScene();
    const closing = scene.open();
    const closingPresents = closing.present();
    scene.passBackgroundDelay();
    await closingPresents;
    const other = scene.open();
    const otherPresents = other.present();
    scene.passBackgroundDelay();
    await otherPresents;
    expect([closing.shown, other.shown]).toEqual([[`os:${AVATAR}`, "chime"], []]);
    // The browser had not shown it yet (no `show` event) when the tab closed.
    closing.closeTab();
    await vi.waitFor(() => expect(other.shown).toEqual([`os:${AVATAR}`]));
  });

  // Codex round 7 (S3).
  it("a focused window showing the Bot keeps every window quiet while its avatar is still drawing", async () => {
    using scene = openScene();
    const drawing = new Promise<string | undefined>(() => {});
    const looking = scene.open({ focused: true, onScreen: true }, () => drawing);
    const background = scene.open();
    const presenting = Promise.all([looking.present(), background.present()]);
    await looking.claimed;
    scene.passBackgroundDelay();
    await presenting;
    expect(scene.shown()).toEqual([]);
  });

  // Codex round 8 (S3): Alex opened the Bot's tab while it waited its turn.
  it("a tab that brings the Bot on screen while it waits keeps the other tabs quiet", async () => {
    using scene = openScene();
    const opening = scene.open({}, () => new Promise<string | undefined>(() => {}));
    const background = scene.open();
    void opening.present();
    const presenting = background.present();
    opening.state.focused = true;
    opening.state.onScreen = true;
    opening.presenter.recheck();
    await vi.waitFor(async () => expect((await scene.claims())[`${TAG}#done`]).toBeDefined());
    scene.passBackgroundDelay();
    await presenting;
    expect(scene.shown()).toEqual([]);
  });

  // Codex round 9 (S10).
  it("an OS notification another tab made closes once the Bot comes on screen", async () => {
    using scene = openScene();
    const showing = scene.open();
    const showingPresents = showing.present();
    scene.passBackgroundDelay();
    await showingPresents;
    const opening = scene.open();
    const openingPresents = opening.present();
    scene.passBackgroundDelay();
    await openingPresents;
    expect([showing.shown, opening.shown]).toEqual([[`os:${AVATAR}`, "chime"], []]);
    opening.state.focused = true;
    opening.state.onScreen = true;
    opening.presenter.recheck();
    await vi.waitFor(() => expect(showing.closed).toEqual(["os"]));
    expect(showing.presenter.isOpen(TAG)).toBe(false);
  });

  // Codex rounds 10 and 11 (S12): a tab opened on the Bot after the question arrived never
  // announced it, so a lagging tab alerted while the Bot was on screen.
  it("a tab showing the Bot keeps other tabs from alerting for items it never announced", async () => {
    using scene = openScene();
    const viewing = scene.open({ focused: true, onScreen: true, viewing: ["bot"] });
    viewing.presenter.recheck();
    await vi.waitFor(async () => expect((await scene.claims())["view#window-0"]).toBeDefined());
    const lagging = scene.open();
    const presenting = lagging.present();
    scene.passBackgroundDelay();
    await presenting;
    expect(scene.shown()).toEqual([]);
  });

  it("a tab that stops showing the Bot, or closes, no longer keeps the others quiet", async () => {
    using scene = openScene();
    const viewing = scene.open({ focused: true, viewing: ["bot"] });
    viewing.presenter.recheck();
    await vi.waitFor(async () => expect((await scene.claims())["view#window-0"]).toBeDefined());
    viewing.state.viewing = [];
    viewing.presenter.recheck();
    await vi.waitFor(async () => expect((await scene.claims())["view#window-0"]).toBeUndefined());
    const first = scene.open();
    const firstPresents = first.present();
    scene.passBackgroundDelay();
    await firstPresents;
    expect(first.shown).toEqual([`os:${AVATAR}`, "chime"]);
    // A closed tab's record no longer counts, even if it was never cleared.
    const closing = scene.open({ focused: true, viewing: ["other-bot"] });
    closing.presenter.recheck();
    await vi.waitFor(async () => expect((await scene.claims())["view#window-2"]).toBeDefined());
    closing.closeTab();
    const second = scene.open();
    const secondPresents = second.present({ tag: "nuko-question:q2", refs: ["other-bot"] });
    scene.passBackgroundDelay();
    await secondPresents;
    expect(second.shown).toEqual([`os:${AVATAR}`, "chime"]);
  });

  // Codex round 11 (R6-2).
  it("without Web Locks a tab shares no view, so a tab that closed cannot keep the others quiet", async () => {
    using scene = openScene();
    const viewing = scene.open({ focused: true, viewing: ["bot"], webLocks: false });
    // Delivering another alert first opens the window's database, so the recheck below starts its
    // write at once and the read after it waits for that write.
    await viewing.present({ tag: "nuko-question:q0", refs: ["other-bot"] });
    viewing.presenter.recheck();
    expect((await scene.claims())["view#window-0"]).toBeUndefined();
    viewing.closeTab();
    const other = scene.open({ webLocks: false });
    const presenting = other.present();
    scene.passBackgroundDelay();
    await presenting;
    expect(other.shown).toEqual([`os:${AVATAR}`, "chime"]);
  });

  // Codex round 8 (S8).
  it("a tab that stops watching an alert it shows leaves it to another tab", async () => {
    using scene = openScene();
    const stopping = scene.open();
    const stoppingPresents = stopping.present();
    scene.passBackgroundDelay();
    await stoppingPresents;
    const other = scene.open();
    const otherPresents = other.present();
    scene.passBackgroundDelay();
    await otherPresents;
    expect(other.shown).toEqual([]);
    stopping.presenter.dismiss(TAG);
    await vi.waitFor(() => expect(other.shown).toEqual([`os:${AVATAR}`]));
    expect(stopping.closed).toEqual(["os"]);
  });
});

describe("nukoTrackOsNotification", () => {
  const fakeNotification = () => {
    const target = new EventTarget();
    const calls: string[] = [];
    const notification = Object.assign(target, { close: () => void calls.push("close") });
    return { notification, calls };
  };
  const events = (calls: string[]) => ({
    shown: () => void calls.push("shown"),
    gone: () => void calls.push("gone"),
    failed: () => void calls.push("failed"),
  });

  // Codex round 7 (S4): Chromium ignores close() while it prepares a notification.
  it("closes a notification on show when it was closed while the browser prepared it", () => {
    const { notification, calls } = fakeNotification();
    const close = nukoTrackOsNotification(notification, events(calls));
    close();
    notification.dispatchEvent(new Event("show"));
    expect(calls).toEqual(["close", "close"]);
  });

  it("reports a notification on screen, gone, or failed", () => {
    const { notification, calls } = fakeNotification();
    nukoTrackOsNotification(notification, events(calls));
    for (const type of ["show", "close", "error"]) notification.dispatchEvent(new Event(type));
    expect(calls).toEqual(["shown", "gone", "failed"]);
  });
});
