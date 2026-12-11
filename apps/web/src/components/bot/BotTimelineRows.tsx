import { use } from "react";

import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRow,
} from "../chat/timelineRowContext";
import { NukoBotReplyMark } from "~/nuko/botUi/NukoBotChat"; // nuko:
import { NukoBotPresenceRow } from "~/nuko/botUi/NukoBotPresence"; // nuko:

/** Marks the Bot's reply, which Nuko sets in a bubble; the chat header names the Bot. */
export function BotReplyHeader() {
  return <NukoBotReplyMark />;
}

const WAITING = { kind: "waiting" } as const;

export function BotPresenceTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "bot-presence" }>;
}) {
  const { bot } = use(TimelineRowCtx);
  // A Bot asking you a question waits on your answer.
  const { awaitingUser } = use(TimelineRowActivityCtx);
  if (bot === null) return null;
  return (
    // Keyed by Bot, so a reused row starts with the other Bot's step list closed.
    <NukoBotPresenceRow
      key={bot.threadId}
      threadId={bot.threadId}
      avatar={bot.avatar}
      presence={awaitingUser ? WAITING : row.presence}
      steps={row.steps}
    />
  );
}
