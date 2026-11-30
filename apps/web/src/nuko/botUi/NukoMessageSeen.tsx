import { RegistryContext } from "@effect/atom-react";
import {
  createNukoMessageSeenReporter,
  type NukoSeenMessage,
} from "@t3tools/client-runtime/nuko/bot-chat";
import { TurnItemId } from "@t3tools/contracts";
import { use, useEffect, useRef } from "react";

import { TimelineRowCtx, type TimelineRow } from "~/components/chat/timelineRowContext";
import { APP_VERSION } from "~/branding";
import { isElectron } from "~/env";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { nukoBubbleOnScreen, nukoIsSentMessageRow, nukoSeenRatio } from "./sentMessageRows.logic";
import { botChatEnvironment } from "./state";

const report = createNukoMessageSeenReporter({
  command: botChatEnvironment.recordSeen,
  client: isElectron ? "desktop" : "web",
  appVersion: APP_VERSION,
});

const STEPS = [0, 0.5, 1];

function scrollPaneOf(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll") return parent;
  }
  return null;
}

function SeenWatcher(props: { readonly message: NukoSeenMessage }) {
  const marker = useRef<HTMLSpanElement>(null);
  const registry = use(RegistryContext);
  const { environmentId, threadId, itemId } = props.message;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the bubble's on-screen geometry and the window's focus, both outside React
  useEffect(() => {
    const row = marker.current?.parentElement;
    if (!row) return;
    let onScreen = false;
    const check = () => {
      const activity = getDocumentActivity();
      if (onScreen && activity.visible && activity.focused) {
        report(registry, { environmentId, threadId, itemId });
      }
    };
    // The chat's own scroll pane, which can be shorter than the window.
    const root = scrollPaneOf(row);
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry === undefined) return;
        onScreen = nukoBubbleOnScreen(entry);
        check();
      },
      { root, threshold: [...STEPS, nukoSeenRatio(row.offsetHeight, root?.clientHeight)] },
    );
    observer.observe(row);
    const stop = subscribeDocumentActivity(check);
    return () => {
      observer.disconnect();
      stop();
    };
  }, [registry, environmentId, threadId, itemId]);
  return <span ref={marker} hidden />;
}

/**
 * On a Bot's `send_to_user` row: tells the server once when the bubble is on screen while the
 * window is visible and focused. A plain call, so other rows mount nothing.
 */
export function nukoSentMessageSeen(row: TimelineRow) {
  return nukoIsSentMessageRow(row) ? <SentMessageSeen key={row.id} itemId={row.id} /> : null;
}

function SentMessageSeen(props: { readonly itemId: string }) {
  const { threadRef } = use(TimelineRowCtx);
  if (threadRef === null) return null;
  return (
    <SeenWatcher
      message={{
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        itemId: TurnItemId.make(props.itemId),
      }}
    />
  );
}
