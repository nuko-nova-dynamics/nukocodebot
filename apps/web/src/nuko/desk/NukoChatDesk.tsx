import { deskChatShowsItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import { nukoBotActionOf } from "@t3tools/shared/nuko/chatEvent";
import { useGT } from "gt-react";

import { nukoShowRoutine } from "~/nuko/botUi/botPanelFocus";
import { useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";
import { RoutineApprovalCard } from "~/nuko/routines/RoutineApprovalCard";
import {
  useQuietThreadShellSelector,
  type useQuietThreadVisibleTurnItems,
  useQuietThreadVisibleTurnItemsValue,
} from "~/state/entities";

import { useDeskConfirmations } from "./deskDecisions";
import type { DeskCardItem } from "./deskParts";
import { useDeskQueue } from "./useDeskQueue";

type RoutineEvent = Extract<NukoBotChatEvent, { kind: "routine" }>;

const EMPTY_ITEMS: ReadonlyArray<DeskCardItem> = [];
const EMPTY_TIMELINE_KEYS: ReadonlySet<string> = new Set();

const selectIsOrdinaryThread = (shell: EnvironmentThreadShell | null): boolean =>
  shell !== null && !nukoIsBot(shell);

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

const timelineCardKey = (item: DeskCardItem): string | null => {
  const routine = routineEvent(item);
  return (
    item.proposalId ?? item.proposal?.proposalId ?? (routine === null ? null : routineKey(routine))
  );
};

const matchesChatDesk = (
  environmentId: ScopedThreadRef["environmentId"],
  threadId: ScopedThreadRef["threadId"],
  item: DeskCardItem,
): boolean =>
  item.bot.id === threadId && item.bot.environmentId === environmentId && !deskChatShowsItem(item);

const selectCardsInTimeline = (
  rows: ReturnType<typeof useQuietThreadVisibleTurnItems>,
): ReadonlyArray<string> =>
  rows.flatMap(({ item }) => {
    if (item.type !== "dynamic_tool") return [];
    const action = nukoBotActionOf(item);
    if (action?.kind === "instructions") return [action.proposalId];
    return action?.kind === "routine" && action.action === "waiting" ? [routineKey(action)] : [];
  });

function useChatDeskTimelineKeys(
  chat: ScopedThreadRef | null,
  enabled: boolean,
): ReadonlySet<string> {
  const inTimelineKeys = useQuietThreadVisibleTurnItemsValue(
    enabled ? chat : null,
    selectCardsInTimeline,
  );
  if (!enabled || inTimelineKeys.length === 0) return EMPTY_TIMELINE_KEYS;
  return new Set(inTimelineKeys);
}

function useChatDeskState(chat: ScopedThreadRef | null) {
  const isOrdinaryThread = useQuietThreadShellSelector(chat, selectIsOrdinaryThread);
  const activeChat = isOrdinaryThread ? null : chat;
  const waiting = useSharedNeedsYou()?.items;
  const confirmations = useDeskConfirmations();
  const environmentId = activeChat?.environmentId ?? null;
  const threadId = activeChat?.threadId ?? null;

  const candidates = (() => {
    if (environmentId === null || threadId === null || waiting === undefined) return EMPTY_ITEMS;
    let matched: DeskCardItem[] | null = null;
    for (const item of waiting) {
      if (matchesChatDesk(environmentId, threadId, item)) {
        if (matched === null) matched = [];
        matched.push(item);
      }
    }
    return matched ?? EMPTY_ITEMS;
  })();

  const confirmationItems = (() => {
    if (
      environmentId === null ||
      threadId === null ||
      waiting === undefined ||
      confirmations.size === 0
    ) {
      return EMPTY_ITEMS;
    }
    let matched: DeskCardItem[] | null = null;
    for (const confirmation of confirmations.values()) {
      if (matchesChatDesk(environmentId, threadId, confirmation.item)) {
        if (matched === null) matched = [];
        matched.push(confirmation.item);
      }
    }
    return matched ?? EMPTY_ITEMS;
  })();

  const needsTimelineCheck =
    candidates.some((item) => timelineCardKey(item) !== null) ||
    confirmationItems.some((item) => timelineCardKey(item) !== null);
  const inTimeline = useChatDeskTimelineKeys(activeChat, needsTimelineCheck);

  let count = 0;
  for (const item of candidates) {
    const card = timelineCardKey(item);
    if (card === null || !inTimeline.has(card)) count += 1;
  }
  for (const item of confirmationItems) {
    const card = timelineCardKey(item);
    if (card === null || !inTimeline.has(card)) count += 1;
  }

  return { inTimeline, count };
}

export function useNukoChatDeskCount(chat: ScopedThreadRef | null): number {
  return useChatDeskState(chat).count;
}

export function NukoChatDesk(props: { readonly chat: ScopedThreadRef | null }) {
  return props.chat === null ? null : <ActiveNukoChatDesk chat={props.chat} />;
}

function ActiveNukoChatDesk(props: { readonly chat: ScopedThreadRef }) {
  const { count, inTimeline } = useChatDeskState(props.chat);
  return count === 0 ? null : <ChatDeskCards chat={props.chat} inTimeline={inTimeline} />;
}

function ChatDeskCards(props: {
  readonly chat: ScopedThreadRef;
  readonly inTimeline: ReadonlySet<string>;
}) {
  const gt = useGT();
  const isHiddenInTimeline = (item: DeskCardItem) => {
    const card = timelineCardKey(item);
    return card !== null && props.inTimeline.has(card);
  };
  const { shown, card } = useDeskQueue(props.chat, isHiddenInTimeline);
  if (shown.length === 0) return null;
  return (
    <ul
      aria-label={gt`Needs you`}
      data-nuko-chat-desk=""
      className="chat-content-lane flex flex-col gap-2 pb-2"
    >
      {shown.map((item) => {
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
