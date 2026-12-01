import { T, Var } from "gt-react";
import { use } from "react";

import {
  TimelineRowActivityCtx,
  TimelineRowCtx,
  type TimelineRow,
} from "../chat/timelineRowContext";
import { BotAvatar } from "./BotAvatar";
import { NukoBotReplyMark } from "~/nuko/botUi/NukoBotChat"; // nuko:
import { NukoBotWorkingLine } from "~/nuko/botUi/NukoBotSteps"; // nuko:

/** Marks the Bot's reply, which Nuko sets in a bubble; the chat header names the Bot. */
export function BotReplyHeader() {
  return <NukoBotReplyMark />;
}

export function BotTypingTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "bot-typing" }>;
}) {
  const { bot } = use(TimelineRowCtx);
  // A Bot waiting on your answer is not typing.
  const { awaitingUser } = use(TimelineRowActivityCtx);
  if (bot === null || awaitingUser) return null;
  return (
    // nuko: the working line folds the turn's steps under a toggle
    <NukoBotWorkingLine
      avatar={<BotAvatar threadId={bot.threadId} choice={bot.avatar} state="working" size={20} />}
      line={
        row.detail === undefined ? (
          <T>
            <Var>{bot.name}</Var> is typing…
          </T>
        ) : (
          row.detail
        )
      }
      steps={row.steps}
    />
  );
}
