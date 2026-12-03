import { nukoIsBot } from "@t3tools/contracts";
import {
  createNukoBotsWorkerRequestsAtom,
  nukoWorkerApprovalItems,
} from "@t3tools/client-runtime/nuko/bot-chain";
import { type NukoRoutineApproval, routineApprovals } from "@t3tools/client-runtime/nuko/routines";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import {
  type EnvironmentId,
  nukoNotifyDecision,
  type NukoQuestionsWaiting,
  type RoutineListResult,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { CalendarClockIcon, MessageCircleQuestionIcon, ShieldQuestionIcon } from "lucide-react";
import type { ReactNode } from "react";

import { toastManager } from "~/components/ui/toast";
import { getClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { environmentSummaries } from "~/state/presentation";
import { environmentShell } from "~/state/shell";
import { botWorkerRequestsAtom, environmentThreadShells } from "~/state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "~/threadNotifications";
import { botChatEnvironment } from "../botUi/state";
import { isQuietRoutineRun } from "../routines/routineNotifications";
import { routineEnvironment } from "../routines/state";
import { nukoApprovalRowsToAnnounce } from "./needsYouNotifications.logic";

const approvalKey = (approval: NukoRoutineApproval) => `${approval.taskId}:${approval.requestedAt}`;

/**
 * Notifies about needs-you rows that no thread status announces: a routine change waiting for
 * Julio, a Bot's new question card, and a worker's approval once it is his (its Bot asked him, it
 * is meant for a person, or the Bot's grace period ran out). Each follows its Bot's setting.
 * App-lifetime.
 */
export function startNukoNeedsYouNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const stopApprovals = watchWorkerApprovals(registry, router);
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
        watched.set(environmentId, watchEnvironment(registry, router, environmentId));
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
  };
}

const botsWorkerRequestsAtom = createNukoBotsWorkerRequestsAtom(botWorkerRequestsAtom);

function watchWorkerApprovals(registry: AtomRegistry.AtomRegistry, router: AnyRouter): () => void {
  const startedAt = Date.now();
  const announced = new Set<string>();
  let botsKey = "";
  let stopRequests: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const evaluate = () => {
    const groups = groupBots(registry.get(environmentThreadShells.quietThreadShellsAtom));
    const requestsAtom = botsWorkerRequestsAtom(groups.bots);
    const key = JSON.stringify(groups.bots.map((bot) => [bot.environmentId, bot.id]));
    if (key !== botsKey) {
      botsKey = key;
      stopRequests?.();
      stopRequests = registry.subscribe(requestsAtom, evaluate);
    }
    const now = Date.now();
    const { items, nextChangeAt } = nukoWorkerApprovalItems(
      groups,
      registry.get(requestsAtom),
      now,
    );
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
      present(router, item.bot.environmentId, item.bot, {
        title: m(msg("Approval needed")),
        body: item.question ?? `${item.bot.title}: ${item.worker?.title ?? ""}`,
        tag: `nuko-approval:${item.key}`,
        icon: <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />,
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
  router: AnyRouter,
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
  const onRoutines = (result: AsyncResult.AsyncResult<RoutineListResult, unknown>) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return;
    const approvals = routineApprovals(environmentId, data);
    if (known === null) {
      known = new Set(approvals.map(approvalKey));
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
      if (level === "notify")
        present(router, environmentId, bot, {
          title: m(msg("Routine waits for your OK")),
          body: `${bot.title}: ${approval.title}`,
          tag: `nuko-routine:${approval.taskId}`,
          icon: <CalendarClockIcon aria-hidden className="size-4 text-warning-foreground" />,
        });
    }
  };
  // Cards already open when the list first arrives were there before this app started.
  let knownCards: Set<string> | null = null;
  const onQuestions = (
    result: AsyncResult.AsyncResult<ReadonlyArray<NukoQuestionsWaiting>, unknown>,
  ) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return;
    const newest = data.flatMap((bot) => (bot.newest === null ? [] : [{ bot, card: bot.newest }]));
    if (knownCards === null) {
      knownCards = new Set(newest.map(({ card }) => card.questionId));
      return;
    }
    for (const { bot: waiting, card } of newest) {
      if (knownCards.has(card.questionId)) continue;
      knownCards.add(card.questionId);
      const bot = botOf(waiting.threadId);
      if (!nukoIsBot(bot)) continue;
      const level = nukoNotifyDecision({
        settings: bot.botConfig.notifications,
        kind: "question",
        now: Date.now(),
      });
      if (level === "notify")
        present(router, environmentId, bot, {
          title: m(msg("Question for you")),
          body: `${bot.title}: ${card.question}`,
          tag: `nuko-question:${card.questionId}`,
          icon: (
            <MessageCircleQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
          ),
        });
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
  };
}

function present(
  router: AnyRouter,
  environmentId: EnvironmentId,
  bot: { readonly id: string },
  shown: {
    readonly title: string;
    readonly body: string;
    readonly tag: string;
    readonly icon: ReactNode;
  },
) {
  const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
  const { title, body } = shown;
  const open = () =>
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: bot.id },
    });
  if (hasNotificationSound(mode)) {
    void playNotificationSound("input", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }
  if (document.visibilityState === "visible" && document.hasFocus()) {
    if (!inAppNotificationsEnabled) return;
    const toastId = toastManager.add({
      type: "warning",
      title,
      description: body,
      data: {
        hideCopyButton: true,
        leadingIcon: shown.icon,
      },
      actionProps: {
        children: m(msg("Open Bot")),
        onClick: () => {
          toastManager.close(toastId);
          open();
        },
      },
    });
    return;
  }
  if (
    !hasDesktopNotifications(mode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;
  try {
    const notification = new Notification(title, {
      body,
      tag: shown.tag,
      silent: true,
    });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      open();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}
