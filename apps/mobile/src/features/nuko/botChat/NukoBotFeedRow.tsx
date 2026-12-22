import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { nukoBotFeedAction, nukoBotRowIsMeasured } from "../../bots/botFeed.logic";
import { NukoAskedInFeed } from "../chat/NukoAnsweredQuestion";
import { NukoBotActionRow } from "./NukoBotActionRow";

export { nukoBotFeedAction, nukoBotRowIsMeasured };

/** A row of a Bot's chat that stands for something the Bot did; null for any other row. */
export function NukoBotFeedRow(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: { readonly threadId: ThreadId; readonly name: string };
  readonly entry: ThreadFeedEntry;
}) {
  const action = nukoBotFeedAction(props.entry);
  if (action === null) return null;
  const row = (
    <NukoBotActionRow environmentId={props.environmentId} bot={props.bot} action={action} />
  );
  return action.kind === "question" ? (
    <NukoAskedInFeed
      environmentId={props.environmentId}
      botThreadId={props.bot.threadId}
      questionId={action.questionId}
    >
      {row}
    </NukoAskedInFeed>
  ) : (
    row
  );
}
