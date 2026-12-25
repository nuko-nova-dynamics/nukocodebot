import { useAtomMount } from "@effect/atom-react";
import { nukoOptionLabel, homeDecisions } from "@t3tools/client-runtime/nuko/home-brief";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import { nukoHeldOffer, nukoNextWaiting } from "@t3tools/client-runtime/nuko/next-bot";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate, useParams } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn, isMacPlatform } from "~/lib/utils";
import { useLostMachines } from "~/nuko/botUi/lostMachines";
import { useAskLine } from "~/nuko/botUi/useAskLine";
import { botChatEnvironment } from "~/nuko/botUi/state";
import { useBotList } from "~/nuko/botUi/useBotList";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { botKeyOf, useSharedNeedsYou } from "~/nuko/layout/useNeedsYou";
import { useQuietThreadShells } from "~/state/entities";
import { environmentThreadStateAtom } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";

type Ask = DeskItem<EnvironmentThreadShell>;

const NOTHING_LEFT: ReadonlyArray<string> = [];
const STEADY_MS = 500;

export function NukoNextBot(props: { readonly chat: ScopedThreadRef | null }) {
  const conversations = useNukoConversations();
  const items = useSharedNeedsYou()?.items ?? [];
  const routed = useParams({ strict: false, select: (params) => params.threadId });
  if (!conversations || props.chat === null || routed !== props.chat.threadId) return null;
  if (items.length === 0) return null;
  return (
    <NextBot
      key={scopedThreadKey(props.chat)}
      chat={props.chat}
      asks={homeDecisions(items, NOTHING_LEFT)}
    />
  );
}

function NextBot(props: { readonly chat: ScopedThreadRef; readonly asks: ReadonlyArray<Ask> }) {
  const here = scopedThreadKey(props.chat);
  const { order } = useBotList(groupBots(useQuietThreadShells()).bots);
  const lost = useLostMachines();
  const askOf = new Map(
    props.asks
      .filter(({ bot }) => botKeyOf(bot) === here || !lost.has(bot.environmentId))
      .toReversed()
      .map((ask) => [botKeyOf(ask.bot), ask] as const),
  );
  const waiting = new Set(askOf.keys());
  const asksHere = waiting.has(here);
  const [askedHere, setAskedHere] = useState(asksHere);
  const [answered, setAnswered] = useState(false);
  const [pointing, setPointing] = useState(false);
  if (askedHere !== asksHere) {
    setAskedHere(asksHere);
    setAnswered(!asksHere);
    setPointing(false);
  }
  const next = nukoNextWaiting({ order, waiting, here });
  const [held, setHeld] = useState(next);
  const [lastAsk, setLastAsk] = useState<Ask | null>(null);
  const offer = nukoHeldOffer({ held, next, waiting, pointing });
  if (offer !== held) setHeld(offer);
  const live = offer === null ? undefined : askOf.get(offer);
  if (live !== undefined && live !== lastAsk) setLastAsk(live);
  const ask = live ?? (offer !== null && pointing ? lastAsk : null);
  if (ask === null || (!asksHere && !answered)) return null;
  return (
    <Offer
      key={`${asksHere}:${offer}`}
      chat={props.chat}
      ask={ask}
      waits={live !== undefined}
      skipping={asksHere}
      onPointing={setPointing}
      onLater={() => setAnswered(false)}
    />
  );
}

function isThisChats(target: EventTarget | null, bar: HTMLElement | null) {
  if (!(target instanceof HTMLElement) || bar === null) return false;
  if (
    target.matches("input, textarea, select, [contenteditable=true]") &&
    !target.matches("[data-chat-composer-stack] [contenteditable=true]")
  )
    return false;
  if (target === target.ownerDocument.body || target.closest("[data-nuko-bot-key]") !== null)
    return true;
  const column = target.closest("[data-chat-column]");
  return (
    column !== null &&
    column === bar.closest("[data-chat-column]") &&
    target.closest("[data-side-chat-pane]") === null
  );
}

function Offer(props: {
  readonly chat: ScopedThreadRef;
  readonly ask: Ask;
  readonly waits: boolean;
  readonly skipping: boolean;
  readonly onPointing: (pointing: boolean) => void;
  readonly onLater: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { bot } = props.ask;
  const line = nukoOptionLabel(useAskLine(props.ask)).text;
  useAtomMount(environmentThreadStateAtom(bot.environmentId, bot.id));
  useAtomMount(
    botChatEnvironment.live({ environmentId: bot.environmentId, input: { threadId: bot.id } }),
  );
  const [shownAt] = useState(() => performance.now());
  const bar = useRef<HTMLDivElement>(null);
  const go = useStableCallback(() => {
    if (!props.waits || performance.now() - shownAt < STEADY_MS) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(bot.environmentId, bot.id)),
    });
  });
  const mac = isMacPlatform(navigator.platform);
  const onKeyDown = useStableCallback((event: KeyboardEvent) => {
    const chord =
      event.key === "Enter" &&
      (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
      !event.shiftKey &&
      !event.altKey &&
      !event.repeat &&
      !event.isComposing;
    if (!chord || !isThisChats(event.target, bar.current)) return;
    const draft = useComposerDraftStore.getState().getComposerDraft(props.chat);
    if (composerDraftHasUserContent(draft)) return;
    event.preventDefault();
    event.stopPropagation();
    go();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the key works wherever the focus is in the chat, before the message field reads it
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [onKeyDown]);
  const name = bot.title;
  const keys = <Kbd aria-hidden>{mac ? "⌘↵" : "Ctrl ↵"}</Kbd>;
  const pointer = {
    onPointerEnter: () => props.onPointing(true),
    onPointerLeave: () => props.onPointing(false),
  };
  if (props.skipping)
    return (
      <div ref={bar} className="flex justify-end px-2 pb-1.5" {...pointer}>
        <Button variant="ghost-muted" size="sm" disabled={!props.waits} onClick={go}>
          <span className="max-w-64 truncate">
            {gt({
              context:
                "button: leave this Bot's question for later and open the next Bot that waits",
            })`Later, open ${{ name }}`}
          </span>
          {keys}
        </Button>
      </div>
    );
  return (
    <div
      ref={bar}
      data-nuko-next-bot=""
      className="mb-2 flex items-center gap-1 rounded-2xl border bg-popover p-1.5 text-popover-foreground"
      {...pointer}
    >
      <button
        type="button"
        disabled={!props.waits}
        onClick={go}
        aria-label={gt({
          context: "button in a Bot's chat: go to the next Bot that needs the user",
        })`Next: ${{ name }}. ${{ ask: line }}`}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-1 text-start text-sm outline-none",
          "hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-60",
        )}
      >
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state="waiting"
          mood="neutral"
          size={36}
          live
        />
        <span className="flex min-w-0 flex-1 gap-2">
          <span className="max-w-44 shrink-0 truncate text-muted-foreground">
            {gt({
              context: "button in a Bot's chat: the next Bot that needs the user",
            })`Next: ${{ name }}`}
          </span>
          <span className="min-w-0 truncate font-semibold">{line}</span>
        </span>
        {keys}
      </button>
      <Button variant="ghost-muted" size="sm" onClick={props.onLater}>
        <T context="button: do not go to the next Bot now">Later</T>
      </Button>
    </div>
  );
}
