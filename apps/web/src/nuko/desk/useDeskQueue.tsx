import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { type ReactElement, useEffect, useState } from "react";

import { useSidebar } from "~/components/ui/sidebar";
import { returnToBot } from "~/nuko/layout/navReturn";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { buildThreadRouteParams } from "~/threadRoutes";

import { DeskCard, type DeskOpenThread } from "./DeskCard";
import {
  type DeskConfirmation,
  deskConfirmationPhase,
  deskConfirmationsNextChange,
  deskDecisionKey,
  deskQueueOrder,
  deskQuestionThreads,
  deskThreadTarget,
  mergeBotCards,
  pruneDeskConfirmations,
  withDeskQuestionRequests,
} from "@t3tools/client-runtime/nuko/desk";
import { recordDeskConfirmation } from "./deskDecisions";
import { useDeskQuestionRequestsByThread } from "./DeskQuestion";
import type { DeskCardItem } from "./deskParts";
import { useDeskBotCards } from "./useDeskBotCards";

const EMPTY_BOTS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_QUESTIONS_WAITING = [] as const;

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
}

export interface ChatDeskQueueInput {
  readonly chat: ScopedThreadRef;
  readonly waiting: ReadonlyArray<DeskCardItem>;
  readonly candidates: ReadonlyArray<DeskCardItem>;
  readonly confirmations: ReadonlyMap<string, DeskConfirmation<EnvironmentThreadShell>>;
  readonly exclude?: (item: DeskCardItem) => boolean;
}

/**
 * The queue of everything that needs the user, as cards that answer in place. A decision taken on
 * a card folds it into its confirmation, which stays while the decision is listed and a few
 * seconds after it leaves, and goes when it asks again. Every surface that lists the queue shares
 * the decisions (deskDecisions.ts): one taken in the sidebar shows on Bot home too.
 */
export function useDeskQueue(input: ChatDeskQueueInput): DeskQueue {
  const { chat, waiting, candidates, confirmations, exclude } = input;
  const proposalBot = candidates.find((item) => item.kind === "proposal")?.bot ?? null;
  // Only Bots with something waiting have their chats opened for their cards.
  const botCards = useDeskBotCards(proposalBot === null ? EMPTY_BOTS : [proposalBot]);
  const machineById = useMachineById();
  const openThread = useOpenDeskThread();
  const [nextChangeAt, setNextChangeAt] = useState<number | null>(null);
  const now = useNow(nextChangeAt);

  const listed =
    proposalBot === null
      ? candidates
      : mergeBotCards(candidates, [proposalBot], botCards, EMPTY_QUESTIONS_WAITING).filter(
          (item) => exclude === undefined || !exclude(item),
        );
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
        onResolved={(label) =>
          recordDeskConfirmation(item, label, [
            ...queue,
            ...waiting.filter(
              (entry) =>
                entry.bot.id !== chat.threadId || entry.bot.environmentId !== chat.environmentId,
            ),
          ])
        }
        onOpen={openThread}
      />
    );
  };
  return { queue, shown, card };
}
