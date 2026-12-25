import type { ReactNode } from "react";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { View } from "react-native";

import { cn } from "../../../lib/cn";
import type { BotIdentity } from "../../bots/useBotSenders";
import { nukoReplyKind } from "./bubbleMenu";
import { NukoBubbleMenu } from "./NukoBubbleMenu";
import type { NukoReadAloud } from "./useReadAloudAction";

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
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly readAloud: NukoReadAloud | undefined;
  readonly children: ReactNode;
}) {
  if (props.bot === null) return props.children;
  return (
    <NukoBubbleMenu
      bot={props.bot}
      text={props.text}
      environmentId={props.environmentId}
      quote={{
        kind: nukoReplyKind({ role: "assistant", id: props.messageId, fromBot: false }) ?? "plain",
        markdown: props.text,
        source: {
          environmentId: props.environmentId,
          threadId: props.threadId,
          messageId: props.messageId,
        },
      }}
      selectable
      readAloud={props.readAloud}
      {...(props.reply === undefined
        ? {}
        : { reply: { item: props.reply, threadTitle: props.threadTitle } })}
    >
      <View
        className={cn(
          "rounded-[20px] bg-user-bubble px-3.5 py-2.5",
          props.wide ? "w-full" : "max-w-[88%] self-start",
        )}
      >
        {props.children}
      </View>
    </NukoBubbleMenu>
  );
}
