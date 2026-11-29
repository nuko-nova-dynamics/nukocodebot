import { useGT } from "gt-react";
import { useState } from "react";

import type { TimelineRow } from "~/components/chat/timelineRowContext";
import { nukoChatDayKey, nukoOpensTimeGroup } from "./botChatTimes.logic";
import "./botChat.css";

function TimeAbove(props: { createdAt: string }) {
  const gt = useGT();
  const [now] = useState(() => new Date());
  const at = new Date(props.createdAt);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const dayKey = nukoChatDayKey(at, now);
  const label =
    dayKey === "today"
      ? gt("Today {time}", { time })
      : dayKey === "yesterday"
        ? gt("Yesterday {time}", { time })
        : `${at.toLocaleDateString(
            undefined,
            dayKey === "week" ? { weekday: "long" } : { month: "short", day: "numeric" },
          )} ${time}`;
  return (
    <div className="flex justify-center pt-4 pb-2 text-xs text-muted-foreground select-none">
      <time dateTime={props.createdAt}>{label}</time>
    </div>
  );
}

/**
 * The time above a message that opens a group in a Bot's chat. A plain call, so rows of other
 * chats mount nothing.
 */
export function nukoBotTimeAbove(row: TimelineRow) {
  return row.kind === "message" && nukoOpensTimeGroup(row) ? (
    <TimeAbove createdAt={row.createdAt} />
  ) : null;
}

/**
 * Marks a Bot's reply so `botChat.css` sets it in a bubble; the chat header already names the Bot.
 */
export function NukoBotReplyMark() {
  return <span hidden data-nuko-bot-reply="" />;
}
