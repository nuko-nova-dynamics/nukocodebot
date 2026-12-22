import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { botKeyOf } from "~/nuko/layout/useNeedsYou";

import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import type { BotAsk } from "./NukoSpeakingBot";
import { useAskLine } from "./useAskLine";

type Side = "above" | "below";

const EDGE_PX = 52;
const STACKED_FACE_PX = 38;

const rowOf = (scroller: Element, key: string) =>
  scroller.querySelector<HTMLElement>(`[data-nuko-bot-key="${CSS.escape(key)}"]`);

function scrollerOf(element: Element | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node !== null; node = node.parentElement)
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  return null;
}

function sideOf(
  list: HTMLElement,
  row: HTMLElement,
  covered: Readonly<Record<Side, number>>,
): Side | null {
  const box = list.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  const middle = rect.top + rect.height / 2 - box.top;
  if (list.scrollTop > 0 && middle < covered.above) return "above";
  const more = list.scrollHeight - list.clientHeight - list.scrollTop > 1;
  return more && middle >= list.clientHeight - covered.below ? "below" : null;
}

function useOutOfSight(keys: ReadonlyArray<string>, stacks: boolean) {
  const mark = useRef<HTMLSpanElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [seen, setSeen] = useState("{}");
  const measure = useStableCallback(() => {
    if (scroller === null) return;
    const sides: Record<string, Side> = {};
    for (let faces = -1; Object.keys(sides).length > faces;) {
      const known = Object.values(sides);
      faces = known.length;
      const covers = (side: Side) =>
        Math.max(
          EDGE_PX,
          stacks
            ? Math.min(
                known.filter((other) => other === side).length * STACKED_FACE_PX,
                scroller.clientHeight / 2,
              )
            : 0,
        );
      const covered = { above: covers("above"), below: covers("below") };
      for (const key of keys) {
        const row = rowOf(scroller, key);
        const side = row === null ? null : sideOf(scroller, row, covered);
        if (side !== null && sides[key] === undefined) sides[key] = side;
      }
    }
    setSeen(JSON.stringify(sides));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- where the rows lie after this render is known only to the browser
  useLayoutEffect(() => {
    setScroller(scrollerOf(mark.current));
    measure();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the list's scrolling and size
  useEffect(() => {
    if (scroller === null) return;
    const inside = scroller.firstElementChild;
    const stop = observeResize(inside === null ? scroller : [scroller, inside], measure);
    scroller.addEventListener("scroll", measure, { passive: true });
    return () => {
      stop();
      scroller.removeEventListener("scroll", measure);
    };
  }, [scroller, measure]);
  return { mark, scroller, sides: JSON.parse(seen) as Readonly<Record<string, Side>> };
}

interface FaceProps {
  readonly alone: boolean;
  readonly onOpen: () => void;
}

function AskingFace(props: FaceProps & { readonly ask: BotAsk }) {
  const gt = useGT();
  const { ask, ...face } = props;
  const { bot } = ask.first;
  const line = useAskLine(ask.first);
  const name = gt({
    context: "button at the edge of the Bot list: a Bot further along that asks something",
  })`${{ name: bot.title }} asks: ${{ ask: line }}`;
  return <Face {...face} bot={bot} line={line} name={name} state="waiting" />;
}

function StoppedFace(props: FaceProps & { readonly bot: EnvironmentThreadShell }) {
  const gt = useGT();
  const line = gt`Stopped. Open its chat to see what failed.`;
  return <Face {...props} line={line} name={`${props.bot.title}. ${line}`} state="blocked" />;
}

function Face(
  props: FaceProps & {
    readonly bot: EnvironmentThreadShell;
    readonly line: string;
    readonly name: string;
    readonly state: "waiting" | "blocked";
  },
) {
  const { bot, line } = props;
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          onClick={props.onOpen}
          aria-label={props.name}
          className={cn(
            "flex min-w-0 items-center gap-2 rounded-xl p-1 text-start text-xs font-semibold text-sidebar-foreground outline-none",
            "hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            props.alone && "flex-1",
          )}
        />
      }
      label={<span className="block max-w-72">{line}</span>}
      side="right"
    >
      <span className={cn("flex shrink-0", NUKO_AVATAR_EDGE_CLASS)}>
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state={props.state}
          mood="neutral"
          size={28}
          live
        />
      </span>
      {props.alone ? <span className="min-w-0 flex-1 truncate">{line}</span> : null}
    </SharedTooltipTrigger>
  );
}

export function OutOfSight(props: {
  readonly asks: ReadonlyMap<string, BotAsk>;
  readonly stopped: ReadonlyArray<EnvironmentThreadShell>;
  readonly order: ReadonlyArray<string>;
  readonly column?: boolean;
  readonly onOpen: (bot: EnvironmentThreadShell) => void;
}) {
  const stopped = new Map(props.stopped.map((bot) => [botKeyOf(bot), bot] as const));
  const waiting = props.order.filter((key) => props.asks.has(key) || stopped.has(key));
  const { mark, scroller, sides } = useOutOfSight(waiting, props.column === true);
  const edge = (side: Side) => {
    const keys = waiting.filter((key) => sides[key] === side);
    if (keys.length === 0 || scroller?.parentElement == null) return null;
    return createPortal(
      <div
        data-nuko-out-of-sight={side}
        className={cn(
          "scrollbar-gutter-both absolute z-10 flex items-center rounded-2xl border bg-popover",
          props.column
            ? "inset-x-1.5 max-h-1/2 flex-col overflow-y-auto py-0.5"
            : "inset-x-2 gap-1 overflow-hidden p-1",
          side === "below" ? (props.column ? "-bottom-1" : "bottom-0") : "top-0",
        )}
      >
        {keys.map((key) => {
          const ask = props.asks.get(key);
          const bot = ask?.first.bot ?? stopped.get(key)!;
          const face = {
            alone: keys.length === 1 && props.column !== true,
            onOpen: () => {
              rowOf(scroller, key)?.scrollIntoView({ block: "center" });
              props.onOpen(bot);
            },
          };
          return ask === undefined ? (
            <StoppedFace key={key} {...face} bot={bot} />
          ) : (
            <AskingFace key={key} {...face} ask={ask} />
          );
        })}
      </div>,
      scroller.parentElement,
    );
  };
  return (
    <>
      <span ref={mark} hidden />
      {edge("above")}
      {edge("below")}
    </>
  );
}
