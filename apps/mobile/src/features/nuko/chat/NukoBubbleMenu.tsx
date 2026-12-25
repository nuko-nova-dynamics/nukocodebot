import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { hasThreadLinks, threadLinkRefs } from "@t3tools/shared/threadLinks";
import { useMemo, useState, type ReactElement } from "react";
import { Platform, Pressable, Share, View } from "react-native";

import { AppText } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { Menu } from "../../../components/ui/Menu";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { uuidv4 } from "../../../lib/uuid";
import { useLiveThreadLinkLabels } from "../../../state/entities";
import { useLinkedEnvironments } from "../../../state/peerLinks";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useV2ItemSupport } from "../../../state/v2-item-support";
import type { BotIdentity } from "../../bots/useBotSenders";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell } from "../../threads/threadForkNavigation";
import { useOpenLinkedThread } from "../../threads/useOpenLinkedThread";
import { nukoBubbleMenuActions, nukoPlainQuote, nukoWholeMessageCitation } from "./bubbleMenu";
import { nukoInsertQuote, useNukoComposerQuoteTarget } from "./nukoComposerQuote";
import { nukoSpokenText } from "./spokenText";
import { type NukoReadAloud, useReadAloudAction } from "./useReadAloudAction";

/** The thread that wrote a message in a Bot's chat when it was not the user. */
export interface NukoMessageSender {
  readonly environmentId: string;
  readonly threadId: string;
  readonly name?: string | undefined;
}

/** What Reply quotes: the message's markdown, where it is, and how (see `nukoReplyKind`). */
export interface NukoMessageQuote {
  readonly kind: "citation" | "plain";
  readonly markdown: string;
  readonly source: Pick<AssistantCitation, "environmentId" | "threadId" | "messageId">;
}

/**
 * In a Bot's chat the bubble carries no row of buttons: reply, copy, share and fork open on a long press,
 * as in a messaging app. Outside a Bot's chat it changes nothing.
 */
export function NukoBubbleMenu(props: {
  readonly bot: BotIdentity | null;
  readonly text: string;
  readonly environmentId: EnvironmentId;
  /** A Bot's reply, which can be forked; absent for the user's own messages. */
  readonly reply?: {
    readonly item: OrchestrationV2ProjectedTurnItem;
    readonly threadTitle: string;
  };
  /** Copies the message with its attached context, as the copy button it replaces did. */
  readonly onCopy?: (() => Promise<void>) | undefined;
  /** Another thread that wrote this message (another Bot), whose chat the menu can open. */
  readonly sender?: NukoMessageSender | undefined;
  /** Set when Reply can quote this message. */
  readonly quote?: NukoMessageQuote | undefined;
  /** The bubble's text has the selection Cite action, so "Select text" can hand it over. */
  readonly selectable?: boolean;
  readonly readAloud?: NukoReadAloud | undefined;
  readonly children: ReactElement;
}) {
  if (props.bot === null) return props.children;
  if (props.reply === undefined) {
    if (props.text.trim() === "") return props.children;
    return (
      <BubbleMenu
        text={props.text}
        environmentId={props.environmentId}
        onFork={null}
        onCopy={props.onCopy}
        sender={props.sender}
        quote={props.quote}
        selectable={props.selectable === true}
      >
        {props.children}
      </BubbleMenu>
    );
  }
  return (
    <ReplyMenu
      text={props.text}
      environmentId={props.environmentId}
      reply={props.reply}
      readAloud={props.readAloud}
      quote={props.quote}
      selectable={props.selectable === true}
    >
      {props.children}
    </ReplyMenu>
  );
}

function ReplyMenu(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly reply: { readonly item: OrchestrationV2ProjectedTurnItem; readonly threadTitle: string };
  readonly quote: NukoMessageQuote | undefined;
  readonly readAloud: NukoReadAloud | undefined;
  readonly selectable: boolean;
  readonly children: ReactElement;
}) {
  const gt = useGT();
  const { reply } = props;
  const support = useV2ItemSupport({
    environmentId: props.environmentId,
    sourceThreadId: reply.item.sourceThreadId,
    sourceItemId: reply.item.sourceItemId,
  });
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, "fork from response");
  const selectDetail = useSelectWorkspaceDetail();
  const runId = reply.item.item.runId;
  const canFork =
    runId !== null &&
    canForkProjectedAssistantItem({
      projectedItem: reply.item,
      capabilities: support.providerSession?.capabilities,
    });
  const fork = () => {
    if (runId === null) return;
    const targetThreadId = ThreadId.make(uuidv4());
    void Haptics.selectionAsync();
    void forkFromRun({
      environmentId: props.environmentId,
      input: {
        sourceThreadId: reply.item.sourceThreadId,
        targetThreadId,
        runId,
        title: `${reply.threadTitle} fork`,
        creationSource: "mobile",
      },
    }).then(async (result) => {
      if (isAtomCommandInterrupted(result)) return;
      if (result._tag !== "Success") {
        Dialog.alert(
          gt`Could not confirm fork`,
          gt`Reconnect and check the thread list before trying again.`,
        );
        return;
      }
      if (!(await waitForThreadShell(scopeThreadRef(props.environmentId, targetThreadId)))) return;
      selectDetail({
        name: "Thread",
        params: { environmentId: props.environmentId, threadId: targetThreadId },
      });
    });
  };
  return (
    <BubbleMenu
      text={props.text}
      environmentId={props.environmentId}
      onFork={canFork ? fork : null}
      readAloud={props.readAloud}
      quote={props.quote}
      selectable={props.selectable}
    >
      {props.children}
    </BubbleMenu>
  );
}

function BubbleMenu(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly onFork: (() => void) | null;
  readonly onCopy?: (() => Promise<void>) | undefined;
  readonly sender?: NukoMessageSender | undefined;
  readonly quote: NukoMessageQuote | undefined;
  readonly readAloud?: NukoReadAloud | undefined;
  readonly selectable: boolean;
  readonly children: ReactElement;
}) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const { onFork, onCopy, sender } = props;
  const quoted = useQuote(props.quote, props.environmentId);
  const readAloud = useReadAloudAction(props.readAloud, props.text);
  // The menu's long press would take the gesture a text selection starts with, so selecting
  // swaps the menu out until Done.
  const [selecting, setSelecting] = useState(false);
  if (selecting) {
    return (
      <View>
        {props.children}
        <View className="mt-1.5 flex-row flex-wrap items-center gap-x-3 px-1">
          <AppText className="shrink text-xs text-foreground-muted">
            {gt`Touch and hold the text to select it.`}
          </AppText>
          <Button label={gt`Done`} tone="text" size="compact" onPress={() => setSelecting(false)} />
        </View>
      </View>
    );
  }
  const titles = {
    reply: {
      title: gt({ context: "verb, quote a message in the reply" })`Reply`,
      image: "arrowshape.turn.up.left",
    },
    copy: { title: gt`Copy`, image: "doc.on.doc" },
    select: { title: gt`Select text`, image: "selection.pin.in.out" },
    "read-aloud": { title: readAloud?.title ?? "", image: "speaker.wave.2" },
    share: { title: gt`Share`, image: "square.and.arrow.up" },
    fork: { title: gt`Fork from here`, image: "arrow.triangle.branch" },
    "open-sender": {
      title:
        sender?.name === undefined
          ? gt`Open the sender's chat`
          : gt`Open ${{ name: sender.name }}'s chat`,
      image: "bubble.left",
    },
  };
  const replyWithQuote = () => {
    if (quoted === null) return;
    if (!nukoInsertQuote(quoted.target, quoted.insert)) {
      Dialog.alert(
        gt`Could not add quote`,
        gt`This quote would make the message too long to send. Shorten the draft first.`,
      );
      return;
    }
    void Haptics.selectionAsync();
    if (quoted.insert.truncated) {
      Dialog.alert(
        gt`Quoted the start of the message`,
        gt`This message is longer than ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString() }} characters, so the reply quotes its first ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString() }}.`,
      );
    }
  };
  const label = nukoSpokenText(props.text);
  const actions = nukoBubbleMenuActions({
    hasText: props.text.trim() !== "",
    canReply: quoted !== null,
    // Cite in a selection makes a citation, so only where one can be opened.
    canSelect: props.selectable && quoted !== null && props.quote?.kind === "citation",
    canReadAloud: readAloud !== null,
    canFork: onFork !== null,
    hasSender: sender !== undefined,
  });
  if (actions.length === 0) return props.children;
  return (
    <Menu
      // One element for VoiceOver: the message, with its actions on the long press.
      accessible={label !== ""}
      accessibilityLabel={label}
      actions={actions.map((id) => ({ id, ...titles[id] }))}
      onPressAction={({ nativeEvent }) => {
        const action = nativeEvent.event;
        if (action === "reply") replyWithQuote();
        if (action === "select") setSelecting(true);
        if (action === "copy") {
          if (onCopy === undefined) copyTextWithHaptic(props.text);
          else {
            void Haptics.selectionAsync();
            onCopy().catch((cause: unknown) => {
              Dialog.alert(
                gt`Could not copy the message`,
                cause instanceof Error ? cause.message : gt`Try again in a moment.`,
              );
            });
          }
        }
        if (action === "open-sender" && sender !== undefined) {
          openLinkedThread({ environmentId: sender.environmentId, threadId: sender.threadId });
        }
        if (action === "share") {
          Share.share({ message: props.text }).catch((cause: unknown) =>
            console.error("Failed to share message.", cause),
          );
        }
        if (action === "read-aloud") readAloud?.run();
        if (action === "fork") onFork?.();
      }}
      shouldOpenOnLongPress
    >
      {Platform.OS === "android" ? (
        // Android's menu opens through its child's onLongPress, which a bubble's View lacks.
        <Pressable accessibilityLabel={label}>{props.children}</Pressable>
      ) : (
        props.children
      )}
    </Menu>
  );
}

/**
 * What Reply inserts, from the markdown the bubble shows (live thread titles, as Cite reads), or
 * null when there is nothing to quote or the composer cannot take a quote now.
 */
function useQuote(quote: NukoMessageQuote | undefined, environmentId: EnvironmentId) {
  const m = useMessages();
  const markdown = quote?.markdown ?? "";
  const links = hasThreadLinks(markdown);
  const linked = useLinkedEnvironments(
    links ? environmentId : null,
    links ? threadLinkRefs(markdown, environmentId).map((ref) => ref.environmentId) : [],
  );
  const live = useLiveThreadLinkLabels(markdown, environmentId, linked);
  const target = useNukoComposerQuoteTarget(
    quote === undefined ? "" : scopedThreadKey(quote.source.environmentId, quote.source.threadId),
  );
  const kind = quote?.kind ?? null;
  const threadId = quote?.source.threadId ?? null;
  const messageId = quote?.source.messageId ?? null;
  // Keyed by its text, so a bubble re-rendering with the same message does not parse it again.
  const insert = useMemo(() => {
    if (kind === "plain") {
      const plain = nukoPlainQuote(live, m);
      return plain === null ? null : { text: plain.text, block: true, truncated: plain.truncated };
    }
    if (kind === null || threadId === null || messageId === null) return null;
    const whole = nukoWholeMessageCitation(live, { environmentId, threadId, messageId }, m);
    return whole === null
      ? null
      : {
          text: serializeAssistantCitation(whole.citation),
          block: false,
          truncated: whole.truncated,
        };
  }, [kind, live, environmentId, threadId, messageId, m]);
  return target === null || insert === null ? null : { target, insert };
}
