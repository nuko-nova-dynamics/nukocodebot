import { type DeskConfirmation, deskChatShowsItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import { nukoBotActionOf } from "@t3tools/shared/nuko/chatEvent";
import { useGT } from "gt-react";
import { use } from "react";

import { nukoShowRoutine } from "~/nuko/botUi/botPanelFocus";
import { NeedsYouContext } from "~/nuko/layout/useNeedsYou";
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
type ChatConfirmations = ReadonlyMap<string, DeskConfirmation<EnvironmentThreadShell>>;

const EMPTY_ITEMS: ReadonlyArray<DeskCardItem> = [];
const EMPTY_TIMELINE_KEYS: ReadonlySet<string> = new Set();
const EMPTY_CONFIRMATIONS: ChatConfirmations = new Map();

export interface NukoChatDeskState {
  readonly chat: ScopedThreadRef | null;
  readonly waiting: ReadonlyArray<DeskCardItem>;
  readonly candidates: ReadonlyArray<DeskCardItem>;
  readonly confirmations: ChatConfirmations;
  readonly inTimeline: ReadonlySet<string>;
  readonly count: number;
}

const EMPTY_DESK_STATE: NukoChatDeskState = {
  chat: null,
  waiting: EMPTY_ITEMS,
  candidates: EMPTY_ITEMS,
  confirmations: EMPTY_CONFIRMATIONS,
  inTimeline: EMPTY_TIMELINE_KEYS,
  count: 0,
};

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

export function useNukoChatDesk(chat: ScopedThreadRef | null): NukoChatDeskState {
  const isOrdinaryThread = useQuietThreadShellSelector(chat, selectIsOrdinaryThread);
  const activeChat = isOrdinaryThread ? null : chat;
  const active = activeChat !== null;
  const waiting = active ? use(NeedsYouContext)?.items : undefined;
  const confirmations = useDeskConfirmations(active);
  const environmentId = activeChat?.environmentId ?? null;
  const threadId = activeChat?.threadId ?? null;

  let rawCandidates: DeskCardItem[] | null = null;
  let needsTimelineCheck = false;
  if (environmentId !== null && threadId !== null && waiting !== undefined) {
    for (const item of waiting) {
      if (!matchesChatDesk(environmentId, threadId, item)) continue;
      if (rawCandidates === null) rawCandidates = [];
      rawCandidates.push(item);
      if (!needsTimelineCheck && timelineCardKey(item) !== null) needsTimelineCheck = true;
    }
  }

  let rawConfirmations: Map<string, DeskConfirmation<EnvironmentThreadShell>> | null = null;
  if (
    environmentId !== null &&
    threadId !== null &&
    waiting !== undefined &&
    confirmations.size > 0
  ) {
    for (const [key, confirmation] of confirmations) {
      if (!matchesChatDesk(environmentId, threadId, confirmation.item)) continue;
      if (rawConfirmations === null) rawConfirmations = new Map();
      rawConfirmations.set(key, confirmation);
      if (!needsTimelineCheck && timelineCardKey(confirmation.item) !== null) {
        needsTimelineCheck = true;
      }
    }
  }

  const inTimeline = useChatDeskTimelineKeys(activeChat, needsTimelineCheck);

  if (
    activeChat === null ||
    waiting === undefined ||
    (rawCandidates === null && rawConfirmations === null)
  ) {
    return EMPTY_DESK_STATE;
  }

  const candidates =
    rawCandidates === null
      ? EMPTY_ITEMS
      : inTimeline.size === 0
        ? rawCandidates
        : rawCandidates.filter((item) => {
            const card = timelineCardKey(item);
            return card === null || !inTimeline.has(card);
          });

  let visibleConfirmations: ChatConfirmations = EMPTY_CONFIRMATIONS;
  if (rawConfirmations !== null) {
    if (inTimeline.size === 0) {
      visibleConfirmations = rawConfirmations;
    } else {
      const kept = new Map<string, DeskConfirmation<EnvironmentThreadShell>>();
      for (const [key, confirmation] of rawConfirmations) {
        const card = timelineCardKey(confirmation.item);
        if (card === null || !inTimeline.has(card)) kept.set(key, confirmation);
      }
      visibleConfirmations = kept;
    }
  }

  const count = candidates.length + visibleConfirmations.size;
  if (count === 0) return EMPTY_DESK_STATE;

  return {
    chat: activeChat,
    waiting,
    candidates,
    confirmations: visibleConfirmations,
    inTimeline,
    count,
  };
}

export function NukoChatDesk(props: { readonly desk: NukoChatDeskState }) {
  return props.desk.chat === null || props.desk.count === 0 ? null : (
    <ChatDeskCards chat={props.desk.chat} desk={props.desk} />
  );
}

function ChatDeskCards(props: {
  readonly chat: ScopedThreadRef;
  readonly desk: NukoChatDeskState;
}) {
  const gt = useGT();
  const isHiddenInTimeline = (item: DeskCardItem) => {
    const card = timelineCardKey(item);
    return card !== null && props.desk.inTimeline.has(card);
  };
  const { shown, card } = useDeskQueue({
    chat: props.chat,
    waiting: props.desk.waiting,
    candidates: props.desk.candidates,
    confirmations: props.desk.confirmations,
    exclude: isHiddenInTimeline,
  });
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
