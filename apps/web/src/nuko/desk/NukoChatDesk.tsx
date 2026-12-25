import { deskChatShowsItem } from "@t3tools/client-runtime/nuko/desk";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import { nukoBotActionOf } from "@t3tools/shared/nuko/chatEvent";
import { useGT } from "gt-react";

import { nukoShowRoutine } from "~/nuko/botUi/botPanelFocus";
import { useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";
import { RoutineApprovalCard } from "~/nuko/routines/RoutineApprovalCard";
import {
  type useQuietThreadVisibleTurnItems,
  useQuietThreadVisibleTurnItemsValue,
} from "~/state/entities";

import { useDeskConfirmations } from "./deskDecisions";
import type { DeskCardItem } from "./deskParts";
import { useDeskQueue } from "./useDeskQueue";

type RoutineEvent = Extract<NukoBotChatEvent, { kind: "routine" }>;

const routineEvent = (item: DeskCardItem): RoutineEvent | null =>
  item.kind !== "routine" || item.routine?.id === undefined
    ? null
    : {
        kind: "routine",
        action: "waiting",
        routineId: item.routine.id,
        title: item.routine.title,
        ...(item.routine.requestId === undefined
          ? { requestedAt: item.since }
          : { requestId: item.routine.requestId }),
      };

const routineKey = (event: RoutineEvent) =>
  `${event.routineId}:${event.requestId ?? event.requestedAt ?? ""}`;

const selectCardsInTimeline = (
  rows: ReturnType<typeof useQuietThreadVisibleTurnItems>,
): ReadonlyArray<string> =>
  rows.flatMap(({ item }) => {
    if (item.type !== "dynamic_tool") return [];
    const action = nukoBotActionOf(item);
    if (action?.kind === "instructions") return [action.proposalId];
    return action?.kind === "routine" && action.action === "waiting" ? [routineKey(action)] : [];
  });

function useNeedsCard(chat: ScopedThreadRef | null): (item: DeskCardItem) => boolean {
  const inTimeline = useQuietThreadVisibleTurnItemsValue(chat, selectCardsInTimeline);
  return (item) => {
    const routine = routineEvent(item);
    const card = item.proposalId ?? item.proposal?.proposalId ?? (routine && routineKey(routine));
    return (
      item.bot.id === chat?.threadId &&
      item.bot.environmentId === chat.environmentId &&
      !deskChatShowsItem(item) &&
      (card == null || !inTimeline.includes(card))
    );
  };
}

export function useNukoChatDeskCount(chat: ScopedThreadRef | null): number {
  const waiting = useSharedNeedsYou()?.items;
  const confirmations = useDeskConfirmations();
  const needsCard = useNeedsCard(chat);
  if (chat === null || waiting === undefined) return 0;
  return [...waiting, ...[...confirmations.values()].map(({ item }) => item)].filter(needsCard)
    .length;
}

export function NukoChatDesk(props: { readonly chat: ScopedThreadRef | null }) {
  const count = useNukoChatDeskCount(props.chat);
  return props.chat === null || count === 0 ? null : <ChatDeskCards chat={props.chat} />;
}

function ChatDeskCards(props: { readonly chat: ScopedThreadRef }) {
  const gt = useGT();
  const { shown, card } = useDeskQueue();
  const needsCard = useNeedsCard(props.chat);
  return (
    <ul
      aria-label={gt`Needs you`}
      data-nuko-chat-desk=""
      className="chat-content-lane flex flex-col gap-2 pb-2"
    >
      {shown.filter(needsCard).map((item) => {
        const routine = routineEvent(item);
        if (routine === null) return card(item);
        return (
          <li key={item.key}>
            <RoutineApprovalCard
              environmentId={props.chat.environmentId}
              botName={item.bot.title}
              event={routine}
              onOpen={() => nukoShowRoutine(props.chat, routine.routineId)}
            />
          </li>
        );
      })}
    </ul>
  );
}
