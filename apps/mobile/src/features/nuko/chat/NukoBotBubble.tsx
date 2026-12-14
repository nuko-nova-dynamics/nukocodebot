import type { ReactNode } from "react";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { View } from "react-native";

import { cn } from "../../../lib/cn";
import type { BotIdentity } from "../../bots/useBotSenders";
import { NukoBubbleMenu, type NukoMessageQuote } from "./NukoBubbleMenu";

/**
 * A Bot's reply in its own chat sits in a gray bubble on the left, as in a messaging app. Replies
 * with a table or code block keep the full width. Outside a Bot's chat it changes nothing.
 */
export function NukoBotBubble(props: {
  readonly bot: BotIdentity | null;
  readonly wide: boolean;
  /** The reply's text and item, for its long-press menu (reply, copy, select, share, fork). */
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly reply: OrchestrationV2ProjectedTurnItem | undefined;
  readonly threadTitle: string;
  readonly quote: NukoMessageQuote | undefined;
  readonly children: ReactNode;
}) {
  if (props.bot === null) return props.children;
  return (
    <NukoBubbleMenu
      bot={props.bot}
      text={props.text}
      environmentId={props.environmentId}
      quote={props.quote}
      selectable
      {...(props.reply === undefined
        ? {}
        : { reply: { item: props.reply, threadTitle: props.threadTitle } })}
    >
      <View
        className={cn(
          "rounded-[20px] bg-user-bubble px-3.5 pt-2.5 pb-1.5",
          props.wide ? "w-full" : "max-w-[88%] self-start",
        )}
      >
        {props.children}
      </View>
    </NukoBubbleMenu>
  );
}
