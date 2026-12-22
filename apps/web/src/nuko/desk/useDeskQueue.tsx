import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { type ReactElement, useEffect, useState } from "react";

import { useSidebar } from "~/components/ui/sidebar";
import { returnToBot } from "~/nuko/layout/navReturn";
import { useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";
import { useNukoQuestionsWaiting } from "~/nuko/NukoSidebar";
import { useQuietThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";

import { DeskCard, type DeskOpenThread } from "./DeskCard";
import {
  buildDeskQueue,
  deskConfirmationPhase,
  deskBotsToLoad,
  deskConfirmationsNextChange,
  deskDecisionKey,
  deskQueueOrder,
  deskQuestionThreads,
  deskThreadTarget,
  mergeBotCards,
  pruneDeskConfirmations,
  withDeskQuestionRequests,
} from "@t3tools/client-runtime/nuko/desk";
import { recordDeskConfirmation, useDeskConfirmations } from "./deskDecisions";
import { useDeskQuestionRequestsByThread } from "./DeskQuestion";
import type { DeskCardItem } from "./deskParts";
import { useDeskBotCards } from "./useDeskBotCards";

const NO_ITEMS: NonNullable<ReturnType<typeof useSharedNeedsYou>>["items"] = [];

/** The current time, moved on when the next confirmation starts to fade or goes. */
function useNow(nextChangeAt: number | null) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the clock is outside React: a confirmation that outlived its card ends on a timer
  useEffect(() => {
    if (nextChangeAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, nextChangeAt - Date.now()) + 20);
    return () => clearTimeout(timer);
  }, [nextChangeAt]);
  return now;
}

/**
 * Opens a thread from a card, a Running row or the feed, through the Bot's machine when this
 * client is not connected. The thread's back pill returns to that Bot's chat. On a phone the
 * list's sheet closes first, so the thread shows.
 */
export function useOpenDeskThread(): DeskOpenThread {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const connected = new Set(useConnectedEnvironmentIds());
  return (thread: ScopedThreadRef, bot: EnvironmentThreadShell) => {
    if (isMobile) setOpenMobile(false);
    const target = deskThreadTarget(thread, bot.environmentId, connected);
    const state = returnToBot(bot);
    if (target.kind === "local") {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(thread),
        state,
      });
      return;
    }
    void navigate({
      to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
      params: {
        viaEnvironmentId: target.viaEnvironmentId,
        linkedEnvironmentId: thread.environmentId,
        linkedThreadId: thread.threadId,
      },
      state,
    });
  };
}

/** Each machine's name, by environment. */
export function useMachineById(): ReadonlyMap<EnvironmentId, string> {
  const identities = useEnvironmentIdentities();
  return new Map(
    identities.map((environment) => [environment.environmentId, environment.label] as const),
  );
}

export interface DeskQueue {
  /** What needs the user now, in the queue's order. */
  readonly queue: ReadonlyArray<DeskCardItem>;
  /** The queue with the confirmations of decisions taken here, in place. */
  readonly shown: ReadonlyArray<DeskCardItem>;
  readonly card: (item: DeskCardItem) => ReactElement;
  readonly confirmationOf: (
    item: DeskCardItem,
  ) => { readonly label: string; readonly decidedAt: number } | null;
  readonly resolve: (item: DeskCardItem, label: string) => void;
}

/**
 * The queue of everything that needs the user, as cards that answer in place. A decision taken on
 * a card folds it into its confirmation, which stays while the decision is listed and a few
 * seconds after it leaves, and goes when it asks again. Every surface that lists the queue shares
 * the decisions (deskDecisions.ts): one taken in the sidebar shows on Bot home too.
 */
export function useDeskQueue(): DeskQueue {
  const threads = useQuietThreadShells();
  const botGroups = groupBots(threads);
  const items = useSharedNeedsYou()?.items ?? NO_ITEMS;
  // Only Bots with something waiting have their chats opened for their cards.
  const botCards = useDeskBotCards(deskBotsToLoad(botGroups.bots, items));
  const questionsWaiting = useNukoQuestionsWaiting(botGroups);
  const machineById = useMachineById();
  const openThread = useOpenDeskThread();
  const confirmations = useDeskConfirmations();
  const [nextChangeAt, setNextChangeAt] = useState<number | null>(null);
  const now = useNow(nextChangeAt);

  const shellByKey = new Map(
    threads.map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );
  const listed = buildDeskQueue({
    items: mergeBotCards(items, botGroups.bots, botCards, questionsWaiting),
    groups: botGroups,
    shellByKey,
  });
  // A question answered here is tied to the request its card shows, so the next one gets its own.
  const questionRequests = useDeskQuestionRequestsByThread(deskQuestionThreads(listed));
  const queue = withDeskQuestionRequests(listed, questionRequests);
  const shownConfirmations = pruneDeskConfirmations(confirmations, queue, now);
  const nextChange = deskConfirmationsNextChange(shownConfirmations, queue, now);
  if (nextChange !== nextChangeAt) setNextChangeAt(nextChange);
  // A confirmation whose item already left the queue keeps its place until it goes.
  const listedKeys = new Set(queue.map((item) => deskDecisionKey(item)));
  const shown = [
    ...queue,
    ...[...shownConfirmations.values()]
      .map((confirmation) => confirmation.item)
      .filter((item) => !listedKeys.has(deskDecisionKey(item))),
  ].toSorted(deskQueueOrder);
  const card = (item: DeskCardItem) => {
    const decision = deskDecisionKey(item);
    const confirmation = shownConfirmations.get(decision);
    return (
      <DeskCard
        key={decision}
        decision={decision}
        item={item}
        machine={item.machine ?? machineById.get((item.worker ?? item.bot).environmentId)}
        resolvedLabel={confirmation?.label ?? null}
        fading={
          confirmation !== undefined && deskConfirmationPhase(confirmation, queue, now) === "fading"
        }
        onResolved={(label) => recordDeskConfirmation(item, label, queue)}
        onOpen={openThread}
      />
    );
  };
  return {
    queue,
    shown,
    card,
    confirmationOf: (item) => shownConfirmations.get(deskDecisionKey(item)) ?? null,
    resolve: (item, label) => recordDeskConfirmation(item, label, queue),
  };
}
