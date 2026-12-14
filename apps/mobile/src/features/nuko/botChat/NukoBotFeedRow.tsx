import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { nukoBotFeedAction, nukoBotRowIsMeasured } from "../../bots/botFeed.logic";
import { NukoBotActionRow } from "./NukoBotActionRow";

export { nukoBotFeedAction, nukoBotRowIsMeasured };

/** A row of a Bot's chat that stands for something the Bot did; null for any other row. */
export function NukoBotFeedRow(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: { readonly threadId: ThreadId; readonly name: string };
  readonly entry: ThreadFeedEntry;
}) {
  const action = nukoBotFeedAction(props.entry);
  return action === null ? null : (
    <NukoBotActionRow environmentId={props.environmentId} bot={props.bot} action={action} />
  );
}
