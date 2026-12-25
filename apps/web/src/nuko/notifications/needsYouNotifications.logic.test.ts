import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  nukoApprovalAnswered,
  nukoApprovalReason,
  nukoAlertAbility,
  nukoApprovalRowsToAnnounce,
  nukoConfirmAlertShown,
  nukoDeliverAlert,
  nukoMarkAlertDone,
  nukoNewQuestionCards,
  nukoNotificationOsTag,
  nukoQuestionCardAnswered,
  nukoQuestionCardNotifyLevel,
  nukoReleaseAlertPart,
  nukoSetOnScreen,
  nukoShownOnScreen,
} from "./needsYouNotifications.logic";

const startedAt = Date.parse("2026-11-28T17:00:00.000Z");
const row = (key: string, surfacedAt: number, extra: { routine?: boolean } = {}) => ({
  key,
  since: new Date(surfacedAt).toISOString(),
  surfacedAt,
  bot: { botConfig: {} },
  routine: extra.routine === true,
});
const announce = (rows: ReadonlyArray<ReturnType<typeof row>>, announced = new Set<string>()) =>
  nukoApprovalRowsToAnnounce(rows, {
    announced,
    startedAt,
    now: startedAt + 60_000,
    isRoutineRun: (candidate) => candidate.routine,
  }).map((candidate) => candidate.key);

describe("nukoApprovalRowsToAnnounce", () => {
  it("never alerts for a routine's run: its Bot tells Alex", () => {
    expect(announce([row("routine-run:req-1", startedAt + 1, { routine: true })])).toEqual([]);
  });

  it("alerts once per request, and not for one that surfaced before the app started", () => {
    const announced = new Set<string>();
    // An app's approval surfaced the moment it came, before this reload.
    expect(announce([row("worker:app-req", startedAt - 30_000)], announced)).toEqual([]);
    expect(announce([row("worker:req-2", startedAt + 1)], announced)).toEqual(["worker:req-2"]);
    // The row goes and comes back: no second alert.
    expect(announce([], announced)).toEqual([]);
    expect(announce([row("worker:req-2", startedAt + 1)], announced)).toEqual([]);
  });
});

describe("new question cards", () => {
  const card = (questionId: string, createdAt: string) => ({
    threadId: ThreadId.make("bot"),
    count: 1,
    failed: 0,
    since: createdAt,
    newest: { questionId, question: `Card ${questionId}?`, createdAt },
  });

  // Codex round 1 on the rework: answering the newest card announced an older one as new.
  it("announces only a card newer than the newest seen", () => {
    const seen = new Map<string, string>();
    expect(nukoNewQuestionCards([card("b", "2026-12-03T11:00:00.000Z")], seen, true)).toEqual([]);
    // B answered: A, older, becomes the newest open card.
    expect(nukoNewQuestionCards([card("a", "2026-12-03T10:00:00.000Z")], seen, false)).toEqual([]);
    expect(
      nukoNewQuestionCards([card("c", "2026-12-03T12:00:00.000Z")], seen, false).map(
        (news) => news.card.questionId,
      ),
    ).toEqual(["c"]);
  });

  // Codex round 21: a card a nightly dream's wake asked was announced like any other.
  it("lists a card asked in a list-only turn instead of announcing it", () => {
    const newest = { questionId: "q", question: "Save it?", createdAt: "2026-12-03T12:00:00.000Z" };
    const now = Date.parse("2026-12-03T12:00:01.000Z");
    expect(nukoQuestionCardNotifyLevel(undefined, newest, now)).toBe("notify");
    expect(nukoQuestionCardNotifyLevel(undefined, { ...newest, listOnly: true }, now)).toBe("list");
  });
});

describe("what a Bot's notification says", () => {
  it("gives the Bot's question, else exactly what the request is for", () => {
    const approval = { detail: "git push origin main", reason: "Publishes the fix" };
    expect(nukoApprovalReason({ question: "Push the fix?", approval, workerTitle: "Fix" })).toBe(
      "Push the fix?",
    );
    expect(nukoApprovalReason({ approval, workerTitle: "Fix" })).toBe("git push origin main");
    expect(nukoApprovalReason({ approval: { detail: "  " }, workerTitle: "Fix login" })).toBe(
      "Fix login",
    );
    // Codex round 1: the reason was cut and its spacing collapsed.
    const command = `printf 'a  b'\n${"x".repeat(400)}`;
    expect(nukoApprovalReason({ approval: { detail: command } })).toBe(command);
  });

  // Codex round 1: Windows drops a toast whose tag passes 64 characters.
  it("gives the OS a short, stable tag for each item", () => {
    const tag = `nuko-approval:${"e".repeat(36)}:${"t".repeat(36)}:req-1`;
    expect(nukoNotificationOsTag(tag).length).toBeLessThanOrEqual(64);
    expect(nukoNotificationOsTag(tag)).toBe(nukoNotificationOsTag(tag));
    expect(nukoNotificationOsTag(tag)).not.toBe(nukoNotificationOsTag(`${tag}2`));
  });
});

describe("nukoShownOnScreen", () => {
  const bot = { environmentId: "env", threadId: "bot" };
  const view = (extra: Partial<Parameters<typeof nukoShownOnScreen>[1]> = {}) => ({
    mainFocused: true,
    active: { environmentId: "env", threadId: "bot" },
    isPoppedOut: () => false,
    isPopoutFocused: () => false,
    ...extra,
  });

  it("is on screen when a focused window shows the Bot", () => {
    expect(nukoShownOnScreen([bot], view())).toBe(true);
    expect(nukoShownOnScreen([bot], view({ mainFocused: false }))).toBe(false);
    expect(
      nukoShownOnScreen([bot], view({ active: { environmentId: "env", threadId: "other" } })),
    ).toBe(false);
  });

  it("counts the Bot's own focused window, not the placeholder the main window keeps", () => {
    expect(nukoShownOnScreen([bot], view({ isPoppedOut: () => true }))).toBe(false);
    expect(
      nukoShownOnScreen([bot], view({ mainFocused: false, isPopoutFocused: () => true })),
    ).toBe(true);
  });

  it("counts the worker an approval waits on", () => {
    const worker = { environmentId: "env", threadId: "worker" };
    const active = { environmentId: "env", threadId: "worker" };
    expect(nukoShownOnScreen([bot, worker], view({ active }))).toBe(true);
  });
});

describe("delivering an alert's parts once across windows", () => {
  const store = () => {
    let value: string | null = null;
    return { read: () => value, write: (next: string) => void (value = next) };
  };
  const able = (extra: Partial<Parameters<typeof nukoAlertAbility>[0]> = {}) =>
    nukoAlertAbility({
      closed: false,
      onScreen: false,
      focused: false,
      inAppToasts: true,
      osNotifications: true,
      sound: true,
      soundReady: true,
      ...extra,
    });
  const windowAt = (shared: ReturnType<typeof store>, by: string) => {
    const shown: string[] = [];
    const deliver = (
      ability: ReturnType<typeof able>,
      options: {
        now?: number;
        visualWorks?: boolean;
        skip?: Set<"visual" | "sound">;
        ownerAlive?: (owner: string) => boolean;
      } = {},
    ) =>
      nukoDeliverAlert(shared, {
        tag: "nuko-question:q1",
        by,
        now: options.now ?? startedAt,
        ability,
        threads: ["env:bot"],
        skip: options.skip ?? new Set(),
        ownerAlive: options.ownerAlive ?? (() => true),
        deliver: {
          visual: (visual) => {
            if (options.visualWorks === false) return false;
            shown.push(visual);
            return true;
          },
          sound: () => {
            shown.push("chime");
            return true;
          },
        },
      });
    return { shown, deliver };
  };

  it("follows one window's rules: toast when focused, OS notification in the background", () => {
    expect(able({ focused: true })).toMatchObject({ visual: "toast", sound: true });
    expect(able({ focused: true, inAppToasts: false }).visual).toBeNull();
    expect(able().visual).toBe("os");
    expect(able({ osNotifications: false }).visual).toBeNull();
    expect(able({ soundReady: false }).sound).toBe(false);
  });

  it("delivers each part once: a second window that can deliver both delivers neither", () => {
    const shared = store();
    const first = windowAt(shared, "a");
    const second = windowAt(shared, "b");
    expect(first.deliver(able())).toEqual({
      done: false,
      visual: "os",
      sound: true,
      blockedBy: null,
    });
    expect(second.deliver(able())).toEqual({
      done: false,
      visual: null,
      sound: false,
      blockedBy: "a",
    });
    expect([first.shown, second.shown]).toEqual([["os", "chime"], []]);
  });

  // Codex rounds 4 and 5 (S1): an item handled while its window waited for the lock kept the
  // claim, so the other window stayed quiet with nothing shown.
  it("a window whose item closed while it waited claims nothing, so another window alerts", () => {
    const shared = store();
    const closed = windowAt(shared, "a");
    const other = windowAt(shared, "b");
    expect(closed.deliver(able({ closed: true }))).toEqual({
      done: false,
      visual: null,
      sound: false,
      blockedBy: null,
    });
    expect(other.deliver(able()).visual).toBe("os");
    expect([closed.shown, other.shown]).toEqual([[], ["os", "chime"]]);
  });

  // Codex round 6 (R5-2): in Sound only mode an untouched tab, whose audio cannot play, claimed
  // the alert and kept the tab that could chime quiet.
  it("Sound only: a tab whose audio cannot play leaves the chime to one that can", () => {
    const shared = store();
    const soundOnly = { inAppToasts: false, osNotifications: false };
    const untouched = windowAt(shared, "a");
    const unlocked = windowAt(shared, "b");
    expect(untouched.deliver(able({ ...soundOnly, focused: true, soundReady: false }))).toEqual({
      done: false,
      visual: null,
      sound: false,
      blockedBy: null,
    });
    expect(unlocked.deliver(able(soundOnly)).sound).toBe(true);
    expect([untouched.shown, unlocked.shown]).toEqual([[], ["chime"]]);
  });

  // Codex round 6 (R6-1): with toasts off, the focused window claimed the whole alert for its
  // chime, so the background window never showed the OS notification.
  it("toasts off: the focused window chimes and the background window still shows the OS notification", () => {
    const shared = store();
    const focused = windowAt(shared, "a");
    const background = windowAt(shared, "b");
    expect(focused.deliver(able({ focused: true, inAppToasts: false }))).toEqual({
      done: false,
      visual: null,
      sound: true,
      blockedBy: null,
    });
    expect(background.deliver(able())).toEqual({
      done: false,
      visual: "os",
      sound: false,
      blockedBy: null,
    });
  });

  it("a focused window's toast keeps the background windows from an OS notification", () => {
    const shared = store();
    expect(windowAt(shared, "a").deliver(able({ focused: true })).visual).toBe("toast");
    const background = windowAt(shared, "b");
    expect(background.deliver(able()).visual).toBeNull();
    expect(background.shown).toEqual([]);
  });

  it("on screen marks the alert done, so no window shows or chimes", () => {
    const shared = store();
    const looking = windowAt(shared, "a");
    expect(looking.deliver(able({ focused: true, onScreen: true }))).toEqual({
      done: true,
      visual: null,
      sound: false,
      blockedBy: null,
    });
    const other = windowAt(shared, "b");
    expect(other.deliver(able()).visual).toBeNull();
    expect([looking.shown, other.shown]).toEqual([[], []]);
  });

  it("a part the browser refused is not claimed; a part this window failed is skipped", () => {
    const shared = store();
    const refused = windowAt(shared, "a");
    expect(refused.deliver(able(), { visualWorks: false })).toEqual({
      done: false,
      visual: null,
      sound: true,
      blockedBy: null,
    });
    const other = windowAt(shared, "b");
    expect(other.deliver(able()).visual).toBe("os");
    const failedHere = windowAt(store(), "c");
    expect(failedHere.deliver(able(), { skip: new Set(["visual"]) }).visual).toBeNull();
  });

  // Codex round 7 (S2): a tab that closed before the browser showed its OS notification kept the
  // claim for a day, so no window showed one.
  it("an OS notification not shown yet holds its claim only while its window is open", () => {
    const shared = store();
    expect(windowAt(shared, "a").deliver(able()).visual).toBe("os");
    const waiting = windowAt(shared, "b");
    expect(waiting.deliver(able()).blockedBy).toBe("a");
    const closed = (owner: string) => owner !== "a";
    expect(waiting.deliver(able(), { ownerAlive: closed }).visual).toBe("os");
    // Shown before its window closed: it stays claimed.
    const confirmed = store();
    windowAt(confirmed, "a").deliver(able());
    nukoConfirmAlertShown(confirmed, { tag: "nuko-question:q1", by: "a", now: startedAt });
    expect(windowAt(confirmed, "b").deliver(able(), { ownerAlive: closed })).toEqual({
      done: false,
      visual: null,
      sound: false,
      blockedBy: null,
    });
  });

  // Codex rounds 10 and 11 (S12).
  it("a thread another open window shows counts as on screen; a closed window's view does not", () => {
    const shared = store();
    expect(nukoSetOnScreen(shared, { by: "a", now: startedAt, threads: ["env:bot"] })).toBe(true);
    expect(
      windowAt(shared, "b").deliver(able(), { ownerAlive: (owner) => owner !== "a" }).visual,
    ).toBe("os");
    const viewed = store();
    nukoSetOnScreen(viewed, { by: "a", now: startedAt, threads: ["env:bot"] });
    expect(windowAt(viewed, "b").deliver(able())).toEqual({
      done: true,
      visual: null,
      sound: false,
      blockedBy: null,
    });
    const elsewhere = store();
    nukoSetOnScreen(elsewhere, { by: "a", now: startedAt, threads: ["env:other"] });
    expect(windowAt(elsewhere, "b").deliver(able()).visual).toBe("os");
    expect(nukoSetOnScreen(elsewhere, { by: "a", now: startedAt, threads: [] })).toBe(true);
    expect(nukoSetOnScreen(elsewhere, { by: "a", now: startedAt, threads: [] })).toBe(false);
  });

  it("releases a failed part for another window, but only the window that claimed it", () => {
    const shared = store();
    const tag = "nuko-question:q1";
    windowAt(shared, "a").deliver(able());
    expect(nukoReleaseAlertPart(shared, { tag, part: "visual", by: "b", now: startedAt })).toBe(
      false,
    );
    expect(nukoReleaseAlertPart(shared, { tag, part: "visual", by: "a", now: startedAt })).toBe(
      true,
    );
    expect(windowAt(shared, "b").deliver(able())).toEqual({
      done: false,
      visual: "os",
      sound: false,
      blockedBy: null,
    });
  });

  it("a handled item is done everywhere; claims last a day; an unreadable store counts as empty", () => {
    const shared = store();
    nukoMarkAlertDone(shared, { tag: "nuko-question:q1", by: "a", now: startedAt });
    expect(windowAt(shared, "b").deliver(able()).visual).toBeNull();
    const later = startedAt + 25 * 60 * 60 * 1000;
    expect(windowAt(shared, "b").deliver(able(), { now: later }).visual).toBe("os");
    const broken = { read: () => "{not json", write: () => undefined };
    expect(windowAt(broken as ReturnType<typeof store>, "c").deliver(able()).visual).toBe("os");
  });
});

describe("closing a notification once its item is handled", () => {
  it("closes an approval once its worker stops waiting on it, here or elsewhere", () => {
    const base = { live: true, workerWaits: true, openRequestIds: ["req-1"], requestId: "req-1" };
    expect(nukoApprovalAnswered(base)).toBe(false);
    expect(nukoApprovalAnswered({ ...base, workerWaits: false, openRequestIds: [] })).toBe(true);
    expect(nukoApprovalAnswered({ ...base, openRequestIds: ["req-2"] })).toBe(true);
    // A saved rule's auto-approval and a lapse both resolve the request, so it leaves the list too.
    expect(nukoApprovalAnswered({ ...base, workerWaits: true, openRequestIds: ["req-3"] })).toBe(
      true,
    );
    // Reconnecting, or the request's detail still loading: unknown, so it stays.
    expect(nukoApprovalAnswered({ ...base, live: false, workerWaits: false })).toBe(false);
    expect(nukoApprovalAnswered({ ...base, openRequestIds: [] })).toBe(false);
  });

  // Codex round 1: answering an older card elsewhere left its alert up while a newer one waited.
  // Codex round 3: a cached chat state from before the card made it look answered.
  it("closes a question card once its Bot's chat no longer lists it open", () => {
    const listed = (questionId: string, status: "open" | "answered") => ({ questionId, status });
    const card = { questionId: "a", seenOpen: false };
    // A cached state from before the card: not news either way.
    expect(nukoQuestionCardAnswered(card, [listed("b", "open")])).toBe(false);
    expect(nukoQuestionCardAnswered(card, [listed("a", "open"), listed("b", "open")])).toBe(false);
    // Answered on another device: gone from the open cards.
    expect(nukoQuestionCardAnswered(card, [listed("b", "open")])).toBe(true);
    const marked = { questionId: "a", seenOpen: false };
    expect(nukoQuestionCardAnswered(marked, [listed("a", "answered")])).toBe(true);
    // An older server sends no cards: unknown, so it stays.
    expect(nukoQuestionCardAnswered({ questionId: "a", seenOpen: true }, undefined)).toBe(false);
  });
});
