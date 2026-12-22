import {
  type BotSystemActivityKind,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  Children,
  cloneElement,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { View } from "react-native";
import { useMessages } from "gt-react-native";

import { nukoBotSystemActivityLabel } from "@t3tools/client-runtime/nuko/bot-transcript";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  nukoDraftChangeWords,
  nukoIsFoldedCardAnswerMessage,
  nukoQuestionAnswerQuestionId,
} from "@t3tools/shared/nuko/chatCards";
import { AppText as Text } from "../../../components/ui/AppText";
import { writeComposerContextClipboard } from "../../../lib/composerContextClipboard";
import { BotNameLine } from "../../bots/BotFeedRows";
import { ThreadModelSwitchNote } from "../../threads/thread-handoff-row";
import {
  botFeedOpensTimeGroup,
  nukoPeerChatOf,
  nukoRoutineRunOf,
  nukoSystemActivityOf,
} from "../../bots/botFeed.logic";
import { NukoRoutineRunRow } from "../botChat/NukoBotActionRow";
import { NukoPeerChatRow } from "../botChat/NukoPeerChat";
import type { BotIdentity } from "../../bots/useBotSenders";
import { nukoReplyKind } from "./bubbleMenu";
import { NukoAnsweredQuestion } from "./NukoAnsweredQuestion";
import { NukoOwnBubble } from "./NukoOwnBubble";
import { NukoBubbleMenu, type NukoMessageQuote } from "./NukoBubbleMenu";
import { NukoChatTime } from "./NukoChatTime";
import { NukoSentMessageSeen } from "./NukoMessageSeen";
import { nukoIsSentMessage } from "./sentMessageId";

type ContextRecords = Parameters<typeof writeComposerContextClipboard>[1]["records"];

// Upstream's message rows, recognized by their classes; if upstream changes them, the row is
// left as upstream draws it rather than half changed.
const USER_BUBBLE_CLASS = "min-w-0 rounded-[20px]";
const META_ROW_CLASS = "mt-1 flex-row items-center";

interface FeedRow {
  readonly type: string;
  readonly id: string;
  readonly createdAt: string;
  readonly message?: {
    readonly id: MessageId;
    readonly role: string;
    readonly text: string;
    readonly context?: { readonly records: ContextRecords } | undefined;
    readonly projectedItem?: OrchestrationV2ProjectedTurnItem | undefined;
  };
  readonly pendingMessage?: unknown;
  readonly acknowledged?: boolean;
}

interface RowProps {
  readonly bot: BotIdentity | null;
  /** The mounted feed, from `useNukoFeed`. */
  readonly nukoFeed?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly onOpenPeerChat?: ((peerKey: string, anchorMessageId?: string) => void) | undefined;
}

function quoteOf(
  props: RowProps,
  message: { readonly role: string; readonly id: MessageId },
  markdown: string,
  fromBot: boolean,
): NukoMessageQuote | undefined {
  const kind = nukoReplyKind({ role: message.role, id: message.id, fromBot });
  if (kind === null) return undefined;
  return {
    kind,
    markdown,
    source: { environmentId: props.environmentId, threadId: props.threadId, messageId: message.id },
  };
}

const className = (node: ReactNode): string | undefined =>
  isValidElement<{ className?: unknown }>(node) && typeof node.props.className === "string"
    ? node.props.className
    : undefined;
const isView = (node: ReactNode) => isValidElement(node) && node.type === View;
const isMetaRow = (node: ReactNode) =>
  isView(node) && (className(node)?.startsWith(META_ROW_CLASS) ?? false);

/** The thread that sent a message, from the "open thread" button in upstream's meta row. */
function senderOf(meta: ReactNode): { environmentId: string; threadId: string } | null {
  if (!isValidElement<{ children?: ReactNode }>(meta)) return null;
  for (const child of Children.toArray(meta.props.children)) {
    if (!isValidElement<{ environmentId?: unknown; senderThreadId?: unknown }>(child)) continue;
    const { environmentId, senderThreadId } = child.props;
    if (typeof environmentId === "string" && typeof senderThreadId === "string") {
      return { environmentId, threadId: senderThreadId };
    }
  }
  return null;
}

function withChildren(element: ReactElement, children: ReactNode[]): ReactElement {
  return cloneElement(element, undefined, ...children);
}

/**
 * A row of a Bot's chat as a messaging app draws it: the Bot's reply in its bubble with no name
 * above it, no row of buttons or time under a message (copy, share and fork open on a long press,
 * the time sits in separators), and the time above each message that opens a group.
 */
function nukoBotRow(bot: BotIdentity, row: FeedRow, rendered: ReactNode, props: RowProps) {
  if (row.type !== "message" || row.message === undefined || !isValidElement(rendered)) {
    return rendered;
  }
  const element = rendered as ReactElement<{ className?: string; children?: ReactNode }>;
  const parts = Children.toArray(element.props.children);
  const pending = row.pendingMessage !== undefined && row.acknowledged !== true;
  let shaped: ReactElement = element;
  if (row.message.role === "user") {
    const bubbleAt = parts.findIndex(
      (part) => isView(part) && className(part) === USER_BUBBLE_CLASS,
    );
    // Another Bot's message keeps its name above the bubble; its chat opens from the menu.
    const nameLine = parts.find((part) => isValidElement(part) && part.type === BotNameLine);
    const senderName = isValidElement<{ bot?: { name?: string } }>(nameLine)
      ? nameLine.props.bot?.name
      : undefined;
    const sender = senderOf(parts.find(isMetaRow));
    // Context copy keeps the stored text, whose references the clipboard records point at.
    const { context, id, text: rawText } = row.message;
    // The words the bubble shows: a guest's message is stored with its attribution in front.
    const presentation = resolveUserMessagePresentation(
      row.message as Parameters<typeof resolveUserMessagePresentation>[0],
    );
    const text = presentation.text;
    const onCopy =
      context === undefined || presentation.attribution === "guest"
        ? undefined
        : () =>
            writeComposerContextClipboard(rawText, {
              version: 1,
              source: { environmentId: props.environmentId, messageId: id },
              records: context.records,
            });
    if (bubbleAt !== -1) {
      const next = parts
        .map((part, index) =>
          index === bubbleAt ? (
            <NukoBubbleMenu
              key="nuko-bubble"
              bot={bot}
              text={text}
              environmentId={props.environmentId}
              onCopy={onCopy}
              sender={sender === null ? undefined : { ...sender, name: senderName }}
              quote={quoteOf(props, { role: "user", id }, text, nameLine !== undefined)}
            >
              {part as ReactElement}
            </NukoBubbleMenu>
          ) : (
            part
          ),
        )
        .filter((part) => pending || !isMetaRow(part));
      shaped = withChildren(element, next);
    }
  }
  if (props.nukoFeed !== undefined && nukoIsSentMessage(row.message)) {
    shaped = (
      <Fragment>
        {shaped}
        <NukoSentMessageSeen
          feed={props.nukoFeed}
          environmentId={props.environmentId}
          threadId={props.threadId}
          itemId={TurnItemId.make(row.message.id)}
        />
      </Fragment>
    );
  }
  return botFeedOpensTimeGroup(row.id) ? (
    <Fragment>
      <NukoChatTime createdAt={row.createdAt} />
      {shaped}
    </Fragment>
  ) : (
    shaped
  );
}

function SystemActivityLabel(props: { readonly kind: BotSystemActivityKind }) {
  const m = useMessages();
  return (
    <Text className="font-t3-medium text-2xs text-foreground-muted">
      {nukoBotSystemActivityLabel(props.kind, m)}
    </Text>
  );
}

/** Wraps the feed's row renderer: rows of a Bot's chat go through `nukoBotRow`, others not. */
export function nukoBotRows<
  Info extends { readonly item: { readonly type: string; readonly id: string } },
  Props extends RowProps,
>(
  render: (info: Info, props: Props) => ReactNode,
): (
  info: Info,
  props: Props & {
    readonly nukoFeed: string;
    readonly nukoAsksInChat?: boolean;
    readonly onOpenPeerChat?: ((peerKey: string, anchorMessageId?: string) => void) | undefined;
    /** Peer keys of the group chats burning tokens quickly. */
    readonly nukoPeerHighBurnKeys?: ReadonlySet<string> | undefined;
  },
) => ReactNode {
  return (info, props) => {
    const message = (info.item as unknown as FeedRow).message;
    // A folded card answer keeps only the note of a model switch it carried.
    if (props.bot !== null && nukoIsFoldedCardAnswerMessage(message)) {
      const item = message?.projectedItem?.item;
      const modelSwitch = item?.type === "user_message" ? item.modelSwitch : undefined;
      return modelSwitch ? (
        <View className="items-end">
          <ThreadModelSwitchNote environmentId={props.environmentId} modelSwitch={modelSwitch} />
        </View>
      ) : null;
    }
    // A routine's run is a line of its own; upstream's renderer never draws it.
    const run = nukoRoutineRunOf(message);
    if (props.bot !== null && run !== null) {
      return (
        <NukoRoutineRunRow
          environmentId={props.environmentId}
          botThreadId={props.bot.threadId}
          run={run}
        />
      );
    }
    // A Bot-to-Bot exchange collapses into one centered pill opening the Bot-to-Bot channel.
    const peerChat = nukoPeerChatOf(message);
    if (props.bot !== null && peerChat !== null) {
      return (
        <NukoPeerChatRow
          environmentId={props.environmentId}
          marker={peerChat}
          highBurn={props.nukoPeerHighBurnKeys?.has(peerChat.peer.key) === true}
          onOpen={(peerKey, anchorMessageId) => props.onOpenPeerChat?.(peerKey, anchorMessageId)}
        />
      );
    }
    const rendered = render(info, props);
    if (props.bot === null) return rendered;
    const answers = message === undefined ? null : nukoQuestionAnswerQuestionId(message.id);
    const change = message === undefined ? null : nukoDraftChangeWords(message);
    if (props.nukoAsksInChat === true && change !== null)
      return <NukoOwnBubble bot={props.bot} text={change} />;
    if (props.nukoAsksInChat === true && answers !== null)
      return (
        <NukoAnsweredQuestion
          environmentId={props.environmentId}
          bot={props.bot}
          questionId={answers}
          fallback={nukoBotRow(props.bot, info.item as unknown as FeedRow, rendered, props)}
        />
      );
    // Only message rows are reshaped, and those carry every field `FeedRow` reads.
    const body = nukoBotRow(props.bot, info.item as unknown as FeedRow, rendered, props);
    const systemActivity = nukoSystemActivityOf(info.item);
    if (systemActivity === null) return body;
    return (
      <View className="my-1.5 rounded-2xl border border-dashed border-border bg-surface-muted/50 px-3 py-2">
        <View className="mb-1 flex-row items-center gap-1.5">
          <View className="size-1.5 rounded-full bg-foreground-muted opacity-60" />
          <SystemActivityLabel kind={systemActivity} />
        </View>
        {body}
      </View>
    );
  };
}
