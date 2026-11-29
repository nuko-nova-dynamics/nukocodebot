import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { canForkProjectedAssistantItem } from "@t3tools/client-runtime/state/thread-workflows";
import {
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  ThreadId,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import type { ReactElement } from "react";
import { Share } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { Menu } from "../../../components/ui/Menu";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { uuidv4 } from "../../../lib/uuid";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useV2ItemSupport } from "../../../state/v2-item-support";
import type { BotIdentity } from "../../bots/useBotSenders";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell } from "../../threads/threadForkNavigation";
import { useOpenLinkedThread } from "../../threads/useOpenLinkedThread";
import { nukoSpokenText } from "./spokenText";

const COPY = "copy";

const SHARE = "share";
const FORK = "fork";
const OPEN_SENDER = "open-sender";

/** The thread that wrote a message in a Bot's chat when it was not the user. */
export interface NukoMessageSender {
  readonly environmentId: string;
  readonly threadId: string;
  readonly name?: string | undefined;
}

/**
 * In a Bot's chat the bubble carries no row of buttons: copy, share and fork open on a long press,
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
  readonly children: ReactElement;
}) {
  if (props.bot === null || props.text.trim() === "") return props.children;
  if (props.reply === undefined) {
    return (
      <BubbleMenu text={props.text} onFork={null} onCopy={props.onCopy} sender={props.sender}>
        {props.children}
      </BubbleMenu>
    );
  }
  return (
    <ReplyMenu text={props.text} environmentId={props.environmentId} reply={props.reply}>
      {props.children}
    </ReplyMenu>
  );
}

function ReplyMenu(props: {
  readonly text: string;
  readonly environmentId: EnvironmentId;
  readonly reply: { readonly item: OrchestrationV2ProjectedTurnItem; readonly threadTitle: string };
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
          gt("Could not confirm fork"),
          gt("Reconnect and check the thread list before trying again."),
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
    <BubbleMenu text={props.text} onFork={canFork ? fork : null}>
      {props.children}
    </BubbleMenu>
  );
}

function BubbleMenu(props: {
  readonly text: string;
  readonly onFork: (() => void) | null;
  readonly onCopy?: (() => Promise<void>) | undefined;
  readonly sender?: NukoMessageSender | undefined;
  readonly children: ReactElement;
}) {
  const gt = useGT();
  const openLinkedThread = useOpenLinkedThread();
  const { onFork, onCopy, sender } = props;
  return (
    <Menu
      // One element for VoiceOver: the message, with its actions on the long press.
      accessible
      accessibilityLabel={nukoSpokenText(props.text)}
      actions={[
        { id: COPY, title: gt("Copy"), image: "doc.on.doc" },
        { id: SHARE, title: gt("Share"), image: "square.and.arrow.up" },
        ...(onFork === null
          ? []
          : [{ id: FORK, title: gt("Fork from here"), image: "arrow.triangle.branch" }]),
        ...(sender === undefined
          ? []
          : [
              {
                id: OPEN_SENDER,
                title:
                  sender.name === undefined
                    ? gt("Open the sender's chat")
                    : gt("Open {name}'s chat", { name: sender.name }),
                image: "bubble.left",
              },
            ]),
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === COPY) {
          if (onCopy === undefined) copyTextWithHaptic(props.text);
          else {
            void Haptics.selectionAsync();
            onCopy().catch((cause: unknown) => {
              Dialog.alert(
                gt("Could not copy the message"),
                cause instanceof Error ? cause.message : gt("Try again in a moment."),
              );
            });
          }
        }
        if (nativeEvent.event === OPEN_SENDER && sender !== undefined) {
          openLinkedThread({ environmentId: sender.environmentId, threadId: sender.threadId });
        }
        if (nativeEvent.event === SHARE) {
          Share.share({ message: props.text }).catch((cause: unknown) =>
            console.error("Failed to share message.", cause),
          );
        }
        if (nativeEvent.event === FORK) onFork?.();
      }}
      shouldOpenOnLongPress
    >
      {props.children}
    </Menu>
  );
}
