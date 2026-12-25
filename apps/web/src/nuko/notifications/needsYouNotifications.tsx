import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoBotChatState, NukoQuestionsWaiting } from "@t3tools/contracts/nuko/botChat";
import { nukoNotifyDecision } from "@t3tools/contracts/nuko/notifications";
import type { RoutineListResult } from "@t3tools/contracts/nuko/routines";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createNukoBotsWorkerRequestsAtom,
  nukoWorkerApprovalItems,
} from "@t3tools/client-runtime/nuko/bot-chain";
import { type NukoRoutineApproval, routineApprovals } from "@t3tools/client-runtime/nuko/routines";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { toastManager } from "~/components/ui/toast";
import { getClientSettings, subscribeClientSettings } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { environmentSummaries } from "~/state/presentation";
import { environmentShell } from "~/state/shell";
import { botWorkerRequestsAtom, environmentThreadShells } from "~/state/threads";
import { hasDesktopNotifications, hasNotificationSound } from "~/threadNotifications";
import {
  isThreadPoppedOut,
  isThreadPopoutFocused,
  useThreadPopoutStore,
} from "~/threadPopoutStore";
import { botChatEnvironment } from "../botUi/state";
import { isQuietRoutineRun } from "../routines/routineNotifications";
import { routineEnvironment } from "../routines/state";
import { nukoAlertSoundReady, playNukoAlertSound, unlockNukoAlertSound } from "./alertSound";
import { nukoBotNotificationIcon } from "./botNotificationIcon";
import { createNukoAlertPresenter, nukoTrackOsNotification } from "./needsYouAlerts";
import {
  NUKO_ALERT_CLAIMS_KEY,
  nukoApprovalAnswered,
  nukoApprovalReason,
  nukoApprovalRowsToAnnounce,
  nukoNewQuestionCards,
  nukoNotificationOsTag,
  nukoQuestionCardAnswered,
  nukoQuestionCardNotifyLevel,
  nukoShownOnScreen,
} from "./needsYouNotifications.logic";

const approvalKey = (approval: NukoRoutineApproval) => `${approval.taskId}:${approval.requestedAt}`;

type Ref = ScopedThreadRef;

interface NotifyingBot {
  readonly id: ThreadId;
  readonly title: string;
  readonly botConfig?: { readonly avatar?: BotAvatarChoice | undefined } | null | undefined;
}

/**
 * Notifies about needs-you rows no thread status announces: a routine change, a Bot's new question
 * card, and a worker's approval once it is the owner's. Each names its Bot, alerts once across windows
 * (`createNukoAlertPresenter`), stays quiet while the Bot is on screen, and closes once handled
 * anywhere. App-lifetime.
 */
export function startNukoNeedsYouNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  m: MessageResolver,
): () => void {
  const stopSound = startAlertSound();
  const presenter = createPresenter(router, m);
  const stopApprovals = watchWorkerApprovals(registry, presenter);
  const watched = new Map<EnvironmentId, () => void>();
  const sync = () => {
    const ids = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    for (const [environmentId, stop] of watched) {
      if (ids.has(environmentId)) continue;
      stop();
      watched.delete(environmentId);
    }
    for (const environmentId of ids) {
      if (!watched.has(environmentId))
        watched.set(environmentId, watchEnvironment(registry, presenter, environmentId));
    }
  };
  const unsubscribe = registry.subscribe(environmentSummaries.environmentIdsAtom, sync, {
    immediate: true,
  });
  return () => {
    unsubscribe();
    stopApprovals();
    for (const stop of watched.values()) stop();
    watched.clear();
    presenter.closeAll();
    stopSound();
  };
}

const botsWorkerRequestsAtom = createNukoBotsWorkerRequestsAtom(botWorkerRequestsAtom);

const isLive = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
  registry.get(environmentShell.stateValueAtom(environmentId)).status === "live";

function watchWorkerApprovals(registry: AtomRegistry.AtomRegistry, presenter: Presenter) {
  const startedAt = Date.now();
  const announced = new Set<string>();
  // Shown approvals by tag, to close each once its request is answered.
  const open = new Map<string, { readonly worker: Ref; readonly requestId: string }>();
  let botsKey = "";
  let stopRequests: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const evaluate = () => {
    const shells = registry.get(environmentThreadShells.quietThreadShellsAtom);
    const groups = groupBots(shells);
    const requestsAtom = botsWorkerRequestsAtom(groups.bots);
    const key = JSON.stringify(groups.bots.map((bot) => [bot.environmentId, bot.id]));
    if (key !== botsKey) {
      botsKey = key;
      stopRequests?.();
      stopRequests = registry.subscribe(requestsAtom, evaluate);
    }
    const requests = registry.get(requestsAtom);
    const now = Date.now();
    for (const [tag, shown] of open) {
      if (!presenter.isOpen(tag)) {
        open.delete(tag);
        continue;
      }
      const worker = shells.find(
        (shell) =>
          shell.environmentId === shown.worker.environmentId && shell.id === shown.worker.threadId,
      );
      const answered = nukoApprovalAnswered({
        live: isLive(registry, shown.worker.environmentId),
        workerWaits:
          worker !== undefined && worker.archivedAt === null && worker.hasPendingApprovals,
        openRequestIds: requests.flatMap(({ request }) =>
          request.thread.environmentId === shown.worker.environmentId &&
          request.thread.threadId === shown.worker.threadId
            ? [request.approval.requestId]
            : [],
        ),
        requestId: shown.requestId,
      });
      if (!answered) continue;
      presenter.close(tag);
      open.delete(tag);
    }
    const { items, nextChangeAt } = nukoWorkerApprovalItems(groups, requests, now);
    clearTimeout(timer);
    if (nextChangeAt !== null) timer = setTimeout(evaluate, Math.max(0, nextChangeAt - now) + 50);
    const due = nukoApprovalRowsToAnnounce(items, {
      announced,
      startedAt,
      now,
      isRoutineRun: (item) =>
        item.worker !== null && isQuietRoutineRun(registry, item.worker.environmentId, item.worker),
    });
    for (const item of due) {
      const request = requests.find(
        ({ request: candidate }) =>
          `${scopedThreadKey(candidate.thread)}:${candidate.approval.requestId}` === item.key,
      )?.request;
      const tag = `nuko-approval:${item.key}`;
      const worker: Ref | null =
        item.worker === null
          ? null
          : { environmentId: item.worker.environmentId, threadId: item.worker.id };
      if (worker !== null && request !== undefined)
        open.set(tag, { worker, requestId: request.approval.requestId });
      presenter.present({
        environmentId: item.bot.environmentId,
        bot: item.bot,
        also: worker,
        tag,
        reason: nukoApprovalReason({
          question: item.question,
          approval: request?.approval,
          workerTitle: item.worker?.title,
        }),
      });
    }
  };
  const unsubscribe = registry.subscribe(environmentThreadShells.quietThreadShellsAtom, evaluate, {
    immediate: true,
  });
  return () => {
    unsubscribe();
    stopRequests?.();
    clearTimeout(timer);
  };
}

function watchEnvironment(
  registry: AtomRegistry.AtomRegistry,
  presenter: Presenter,
  environmentId: EnvironmentId,
): () => void {
  const shellAtom = environmentShell.stateValueAtom(environmentId);
  const botOf = (threadId: string) => {
    const shell = registry.get(shellAtom);
    return Option.isSome(shell.snapshot)
      ? shell.snapshot.value.threads.find((thread) => thread.id === threadId && nukoIsBot(thread))
      : undefined;
  };
  // Changes already waiting when the list first arrives were there before this app started.
  let known: Set<string> | null = null;
  // Shown routine changes by tag, to close each once it is allowed or turned down.
  const openRoutines = new Map<string, string>();
  const onRoutines = (result: AsyncResult.AsyncResult<RoutineListResult, unknown>) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return;
    const approvals = routineApprovals(environmentId, data);
    const waiting = new Set(approvals.map(approvalKey));
    for (const [tag, key] of openRoutines) {
      if (waiting.has(key) && presenter.isOpen(tag)) continue;
      presenter.close(tag);
      openRoutines.delete(tag);
    }
    if (known === null) {
      known = waiting;
      return;
    }
    for (const approval of approvals) {
      const key = approvalKey(approval);
      if (known.has(key)) continue;
      known.add(key);
      const bot = botOf(approval.botThreadId);
      if (!nukoIsBot(bot)) continue;
      const level = nukoNotifyDecision({
        settings: bot.botConfig.notifications,
        kind: "routine",
        now: Date.now(),
      });
      if (level !== "notify") continue;
      // A later change to the same routine is a new request, so the tag carries its time.
      const tag = `nuko-routine:${key}`;
      openRoutines.set(tag, key);
      presenter.present({
        environmentId,
        bot,
        also: null,
        tag,
        reason: approval.title,
      });
    }
  };
  let seenCards: Map<string, string> | null = null;
  // Shown question cards by tag, to close each once it is answered.
  const openQuestions = new Map<
    string,
    { readonly botThreadId: ThreadId; readonly questionId: string; seenOpen: boolean }
  >();
  // While a Bot has a shown card, its chat state, which lists each open card, says when one closes.
  const chatWatches = new Map<ThreadId, () => void>();
  const onChat = (botThreadId: ThreadId, questions: NukoBotChatState["questions"]) => {
    for (const [tag, card] of openQuestions) {
      if (card.botThreadId !== botThreadId) continue;
      if (presenter.isOpen(tag) && !nukoQuestionCardAnswered(card, questions)) continue;
      presenter.close(tag);
      openQuestions.delete(tag);
    }
    if ([...openQuestions.values()].some((card) => card.botThreadId === botThreadId)) return;
    chatWatches.get(botThreadId)?.();
    chatWatches.delete(botThreadId);
  };
  const watchChat = (botThreadId: ThreadId) => {
    if (chatWatches.has(botThreadId)) return;
    // Set first: the immediate callback may already end the watch.
    chatWatches.set(botThreadId, () => undefined);
    const stop = registry.subscribe(
      botChatEnvironment.live({ environmentId, input: { threadId: botThreadId } }),
      (result) => {
        const state = AsyncResult.getOrElse(result, () => null);
        if (state !== null) onChat(botThreadId, state.questions);
      },
      { immediate: true },
    );
    if (chatWatches.has(botThreadId)) chatWatches.set(botThreadId, stop);
    else stop();
  };
  const onQuestions = (
    result: AsyncResult.AsyncResult<ReadonlyArray<NukoQuestionsWaiting>, unknown>,
  ) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return;
    const first = seenCards === null;
    seenCards ??= new Map();
    for (const { botThreadId, card } of nukoNewQuestionCards(data, seenCards, first)) {
      const bot = botOf(botThreadId);
      if (!nukoIsBot(bot)) continue;
      const level = nukoQuestionCardNotifyLevel(bot.botConfig.notifications, card, Date.now());
      if (level !== "notify") continue;
      const tag = `nuko-question:${card.questionId}`;
      presenter.present({
        environmentId,
        bot,
        also: null,
        tag,
        reason: card.question,
      });
      // After present(): a chat state that already loaded is read at once, and closes only shown cards.
      openQuestions.set(tag, { botThreadId: bot.id, questionId: card.questionId, seenOpen: false });
      watchChat(bot.id);
    }
  };
  let stopRoutines: (() => void) | null = null;
  let stopQuestions: (() => void) | null = null;
  // Routines and question cards belong to Bots, so an environment is asked once it has a Bot.
  const unsubscribeShell = registry.subscribe(
    shellAtom,
    (shell) => {
      if (stopRoutines !== null || Option.isNone(shell.snapshot)) return;
      if (!shell.snapshot.value.threads.some((thread) => nukoIsBot(thread))) return;
      stopRoutines = registry.subscribe(
        routineEnvironment.live({ environmentId, input: {} }),
        onRoutines,
        { immediate: true },
      );
      stopQuestions = registry.subscribe(
        botChatEnvironment.questionsWaiting({ environmentId, input: {} }),
        onQuestions,
        { immediate: true },
      );
    },
    { immediate: true },
  );
  return () => {
    unsubscribeShell();
    stopRoutines?.();
    stopQuestions?.();
    // Stopping watching is not handling: another window may still alert for these.
    for (const tag of [...openRoutines.keys(), ...openQuestions.keys()]) presenter.dismiss(tag);
    for (const stop of chatWatches.values()) stop();
    chatWatches.clear();
  };
}

interface Presenter {
  readonly present: (shown: {
    readonly environmentId: EnvironmentId;
    readonly bot: NotifyingBot;
    /** Another thread whose view shows the item too: the worker an approval waits on. */
    readonly also: Ref | null;
    readonly tag: string;
    readonly reason: string;
  }) => void;
  /** Whether this window still tracks the alert: its toast or OS notification, or a retry. */
  readonly isOpen: (tag: string) => boolean;
  /** The item was handled: closes the alert in every window and keeps them all quiet. */
  readonly close: (tag: string) => void;
  /** This window stops watching an item that may still be open. */
  readonly dismiss: (tag: string) => void;
  readonly closeAll: () => void;
}

/** This window's side of `createNukoAlertPresenter`: its stores, focus, settings and outputs. */
function createPresenter(router: AnyRouter, m: MessageResolver): Presenter {
  const focused = () => document.visibilityState === "visible" && document.hasFocus();
  const active = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const alerts = createNukoAlertPresenter<Ref>({
    id: randomUUID(),
    locks: typeof navigator === "undefined" ? undefined : navigator.locks,
    claims: { indexedDB: () => indexedDB, name: NUKO_ALERT_CLAIMS_KEY },
    channel:
      typeof BroadcastChannel === "undefined"
        ? undefined
        : new BroadcastChannel(NUKO_ALERT_CLAIMS_KEY),
    focused,
    settings: () => {
      const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
      return {
        inAppToasts: inAppNotificationsEnabled,
        osNotifications:
          hasDesktopNotifications(notificationMode) &&
          typeof Notification !== "undefined" &&
          Notification.permission === "granted",
        sound: hasNotificationSound(notificationMode),
      };
    },
    onScreen: (refs) =>
      nukoShownOnScreen(refs, {
        mainFocused: focused(),
        active: active(),
        isPoppedOut: isThreadPoppedOut,
        isPopoutFocused: isThreadPopoutFocused,
      }),
    onScreenThreads: () => {
      const { environmentId, threadId } = active();
      const shown =
        focused() && environmentId !== undefined && threadId !== undefined
          ? [{ environmentId, threadId }].filter((ref) => !isThreadPoppedOut(ref))
          : [];
      return [
        ...shown.map((ref) => scopedThreadKey(ref)),
        ...useThreadPopoutStore
          .getState()
          .popouts.filter((popout) => popout.window.document.hasFocus())
          .map((popout) => popout.key),
      ];
    },
    threadKey: scopedThreadKey,
    sound: { ready: nukoAlertSoundReady, play: playNukoAlertSound },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
  });
  // Whenever what the owner sees may change, this window records it for the others and marks done
  // the alerts whose Bot it now shows, even while one waits its turn.
  const recheck = () => alerts.recheck();
  const windowEvents = ["focus", "blur"] as const;
  for (const event of windowEvents) window.addEventListener(event, recheck);
  document.addEventListener("visibilitychange", recheck);
  const unsubscribeRoute = router.subscribe("onResolved", recheck);
  // A thread's pop-out is its own window: its focus counts too, from the moment it opens until it
  // closes (when a thread comes back, the main window shows it).
  const popoutWindows = new Set<Window>();
  const syncPopouts = () => {
    const open = new Set(useThreadPopoutStore.getState().popouts.map((popout) => popout.window));
    let changed = false;
    for (const popout of popoutWindows) {
      if (open.has(popout)) continue;
      for (const event of windowEvents) popout.removeEventListener(event, recheck);
      popoutWindows.delete(popout);
      changed = true;
    }
    for (const popout of open) {
      if (popoutWindows.has(popout)) continue;
      for (const event of windowEvents) popout.addEventListener(event, recheck);
      popoutWindows.add(popout);
      changed = true;
    }
    if (changed) recheck();
  };
  syncPopouts();
  const unsubscribePopouts = useThreadPopoutStore.subscribe(syncPopouts);
  const present: Presenter["present"] = ({ environmentId, bot, also, tag, reason }) => {
    const title = m(
      msg({ context: "notification title; bot is a Bot's name" })`${{ bot: bot.title }} needs you`,
    );
    const open = () =>
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: bot.id },
      });
    void alerts.present({
      tag,
      refs: [{ environmentId, threadId: bot.id }, ...(also === null ? [] : [also])],
      icon: () => nukoBotNotificationIcon(bot.id, bot.botConfig?.avatar),
      toast: (gone) => {
        const toastId = toastManager.add({
          type: "warning",
          title,
          description: reason,
          onRemove: gone,
          data: {
            hideCopyButton: true,
            leadingIcon: (
              <BotAvatar threadId={bot.id} choice={bot.botConfig?.avatar} state="idle" size={16} />
            ),
          },
          actionProps: {
            children: m(msg("Open Bot")),
            onClick: () => {
              toastManager.close(toastId);
              open();
            },
          },
        });
        return () => toastManager.close(toastId);
      },
      os: (icon, events) => {
        try {
          const notification = new Notification(title, {
            body: reason,
            tag: nukoNotificationOsTag(tag),
            ...(icon === undefined ? {} : { icon }),
            silent: true,
          });
          notification.addEventListener("click", () => {
            notification.close();
            window.focus();
            void window.desktopBridge?.revealWindow().catch(() => undefined);
            open();
          });
          return nukoTrackOsNotification(notification, events);
        } catch {
          // Some browsers expose Notification but reject desktop presentation.
          return null;
        }
      },
    });
  };
  return {
    present,
    isOpen: alerts.isOpen,
    close: (tag) => void alerts.close(tag),
    dismiss: alerts.dismiss,
    closeAll: () => {
      for (const event of windowEvents) window.removeEventListener(event, recheck);
      document.removeEventListener("visibilitychange", recheck);
      unsubscribeRoute();
      unsubscribePopouts();
      for (const popout of popoutWindows)
        for (const event of windowEvents) popout.removeEventListener(event, recheck);
      alerts.closeAll();
      alerts.stop();
    },
  };
}

/**
 * Unlocks the alert chime on each press while sound is on (a touch counts on release), and as soon
 * as sound turns on where audio may start: always in the desktop app, and in a browser once the
 * page has had a gesture (the click that turned sound on came before the setting changed).
 */
function startAlertSound(): () => void {
  const unlock = () => {
    if (hasNotificationSound(getClientSettings().notificationMode)) unlockNukoAlertSound();
  };
  const unlockIfAllowed = () => {
    if (window.desktopBridge || navigator.userActivation?.hasBeenActive === true) unlock();
  };
  unlockIfAllowed();
  const unsubscribe = subscribeClientSettings(unlockIfAllowed);
  const events = ["pointerdown", "pointerup", "keydown"] as const;
  for (const event of events) document.addEventListener(event, unlock);
  return () => {
    unsubscribe();
    for (const event of events) document.removeEventListener(event, unlock);
  };
}
