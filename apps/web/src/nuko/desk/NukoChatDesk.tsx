import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";

import { useDeskConfirmations } from "./deskDecisions";
import type { DeskCardItem } from "./deskParts";
import { useDeskQueue } from "./useDeskQueue";

const chatShowsIt = (item: DeskCardItem) =>
  item.kind === "approval" ||
  item.kind === "proposal" ||
  item.kind === "message" ||
  item.questionId !== undefined ||
  item.answerFailed === true ||
  (item.worker === null &&
    (item.kind === "question" || item.kind === "action" || item.kind === "guest"));

const needsCard = (item: DeskCardItem, chat: ScopedThreadRef) =>
  item.bot.id === chat.threadId &&
  item.bot.environmentId === chat.environmentId &&
  !chatShowsIt(item);

export function useNukoChatDeskCount(chat: ScopedThreadRef | null): number {
  const waiting = useSharedNeedsYou()?.items;
  const confirmations = useDeskConfirmations();
  if (chat === null || waiting === undefined) return 0;
  return [...waiting, ...[...confirmations.values()].map(({ item }) => item)].filter((item) =>
    needsCard(item, chat),
  ).length;
}

export function NukoChatDesk(props: { readonly chat: ScopedThreadRef | null }) {
  const count = useNukoChatDeskCount(props.chat);
  return props.chat === null || count === 0 ? null : <ChatDeskCards chat={props.chat} />;
}

function ChatDeskCards(props: { readonly chat: ScopedThreadRef }) {
  const gt = useGT();
  const { shown, card } = useDeskQueue();
  return (
    <ul
      aria-label={gt`Needs you`}
      data-nuko-chat-desk=""
      className="chat-content-lane flex flex-col gap-2 pb-2"
    >
      {shown.filter((item) => needsCard(item, props.chat)).map(card)}
    </ul>
  );
}
