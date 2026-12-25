import { nukoIsBot, type NukoBotCandidate } from "@t3tools/contracts/nuko";
import { useGT } from "gt-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { TimelineRow } from "~/components/chat/timelineRowContext";
import {
  nukoBotTint,
  nukoOwnBubble,
  parseCssColor,
} from "@t3tools/client-runtime/nuko/bot-chat-tint";
import { nukoChatDayKey, nukoOpensTimeGroup } from "./botChatTimes.logic";
import { nukoMotion } from "../motion/motion";
import "./botChat.css";
import { useNukoConversations } from "../layout/nukoLayout";

function TimeAbove(props: { createdAt: string }) {
  const gt = useGT();
  const [now] = useState(() => new Date());
  const at = new Date(props.createdAt);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const dayKey = nukoChatDayKey(at, now);
  const label =
    dayKey === "today"
      ? gt`Today ${{ time }}`
      : dayKey === "yesterday"
        ? gt`Yesterday ${{ time }}`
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

let bubbleProbe: HTMLElement | null = null;

/**
 * The bubble's painted colors, read from a hidden element with the bubble's classes: they come
 * from the theme, its dark or light half and the contrast setting, which only the browser
 * resolves.
 */
function readBubbleColors(): string {
  if (typeof document === "undefined") return "";
  if (bubbleProbe === null || !bubbleProbe.isConnected) {
    bubbleProbe = document.createElement("span");
    bubbleProbe.className = "bg-message text-message-foreground";
    bubbleProbe.hidden = true;
    document.body.append(bubbleProbe);
  }
  const style = getComputedStyle(bubbleProbe);
  const dark = document.documentElement.classList.contains("dark");
  return `${style.backgroundColor}|${style.color}|${dark ? "dark" : "light"}`;
}

function subscribeToTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true });
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", onChange);
  return () => {
    observer.disconnect();
    scheme.removeEventListener("change", onChange);
  };
}

type ChatBot = NukoBotCandidate & { readonly title: string };

/**
 * Fades the chat in on the gentle spring when it mounts, which its key makes happen each time
 * the owner switches Bots. Under Reduce Motion it is a short plain fade.
 */
function SwitchFade() {
  const markRef = useRef<HTMLSpanElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- animates the chat lane in the DOM once per Bot switch and cancels it when the next switch starts
  useEffect(() => {
    // The conversation area, not a row: rows are virtualized, and the area exists while loading.
    const lane = markRef.current
      ?.closest("[data-chat-column]")
      ?.querySelector<HTMLElement>('[data-workspace-area="conversation"]');
    const timing = nukoMotion("spring-gentle");
    if (lane == null || timing.duration === 0) return;
    const fade = lane.animate([{ opacity: 0.35 }, { opacity: 1 }], timing);
    return () => fade.cancel();
  }, []);
  return <span hidden ref={markRef} />;
}

/**
 * A Bot chat's own styles, mounted in its header, which stays put while the message list mounts
 * and unmounts rows. the owner's messages take a tint of the Bot's color as far as their text stays
 * readable (`nukoBotTint`), and the composer's "Message {name}" stays on one line.
 */
export function NukoBotChatStyles(props: {
  color: string;
  bot: ChatBot & { readonly id: string };
}) {
  const gt = useGT();
  const colors = useSyncExternalStore(subscribeToTheme, readBubbleColors, () => "");
  const [surface, text] = colors.split("|").slice(0, 2).map(parseCssColor);
  const conversations = useNukoConversations();
  const own = conversations
    ? nukoOwnBubble(props.color, colors.endsWith("|dark") ? "dark" : "light")
    : null;
  const tint = surface && text && !conversations ? nukoBotTint(props.color, surface, text) : null;
  const placeholder = nukoBotComposerPlaceholder(gt, props.bot);
  // This chat's column (the one whose own header holds the mark), minus any side chat inside it,
  // so a worker or side thread open beside the Bot keeps its own look.
  const chat = `[data-chat-column]:has(> [data-chat-header] [data-nuko-bot-chat=${CSS.escape(props.bot.id)}])`;
  const ownRow = `:not([data-side-chat-pane] *)`;
  const rules = [
    // The theme inlines --color-message into `bg-message`, so the bubble's background is set here.
    tint === null
      ? null
      : `${chat} [data-timeline-row-kind="message"]:not([data-nuko-system-activity]):not(:has(> [data-nuko-bot-reply]))${ownRow} .bg-message { background-color: ${tint}; }`,
    own === null
      ? null
      : `${chat} [data-timeline-row-kind="message"][data-message-role="user"]:not([data-nuko-system-activity])${ownRow} .bg-message { background-color: ${own.background}; color: ${own.text}; --foreground: ${own.text}; --message-foreground: ${own.text}; --muted-foreground: ${own.text}; }`,
    // Only while the composer shows this placeholder; an answer or approval prompt keeps wrapping.
    placeholder === null
      ? null
      : `${chat} [data-chat-composer-stack]${ownRow}:has([aria-placeholder=${CSS.escape(placeholder)}]) .text-placeholder.row-start-1 { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }`,
  ].filter((rule) => rule !== null);
  return (
    <>
      <span hidden data-nuko-bot-chat={props.bot.id} />
      <SwitchFade key={props.bot.id} />
      {rules.length === 0 ? null : <style>{rules.join("\n")}</style>}
    </>
  );
}

/** A Bot's composer names who reads the message, as a chat app does; other threads keep theirs. */
export function nukoBotComposerPlaceholder(
  gt: ReturnType<typeof useGT>,
  thread: ChatBot | null | undefined,
): string | null {
  if (!nukoIsBot(thread, true)) return null;
  return gt({ context: "composer placeholder in a Bot's chat" })`Message ${{ name: thread.title }}`;
}

/**
 * Marks a Bot's reply so `botChat.css` sets it in a bubble; the chat header already names the Bot.
 */
export function NukoBotReplyMark() {
  return <span hidden data-nuko-bot-reply="" />;
}
