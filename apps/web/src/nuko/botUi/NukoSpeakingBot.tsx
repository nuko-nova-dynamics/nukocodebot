import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { useAskLine } from "./useAskLine";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export interface BotAsk {
  readonly first: DeskItem<EnvironmentThreadShell>;
  readonly more: number;
}

interface BubbleProps {
  readonly bot: EnvironmentThreadShell;
  readonly avatar: ReactNode;
  readonly nested?: boolean;
  readonly awayFrom?: EnvironmentThreadShell | null;
}

function Bubble(props: BubbleProps & { readonly text: string; readonly more?: number }) {
  const gt = useGT();
  const awayFrom = props.awayFrom ?? null;
  const more = props.more ?? 0;
  const small = props.nested === true || awayFrom !== null;
  return (
    <>
      <span className={cn("-mx-0.5 flex shrink-0", NUKO_AVATAR_EDGE_CLASS)}>{props.avatar}</span>
      <SharedTooltipTrigger
        render={
          <span
            data-nuko-speaking=""
            className={cn(
              "-ms-1 -me-1 flex h-12 min-w-0 flex-1 flex-col justify-center rounded-2xl rounded-es-sm",
              small ? "ps-2.5 pe-2" : "px-3",
            )}
          />
        }
        label={<span className="block max-w-72">{props.text}</span>}
        side="right"
      >
        {awayFrom === null ? null : (
          <span className="truncate text-xs leading-4 text-sidebar-foreground/80">
            {gt({
              context: "a Bot's name, then the Bot it reports to",
            })`${{ name: props.bot.title }} under ${{ manager: awayFrom.title }}`}
          </span>
        )}
        <span
          className={cn(
            "font-semibold break-words text-sidebar-foreground",
            small ? "text-xs leading-4" : "line-clamp-2 text-sm leading-5",
            small && (awayFrom === null ? "line-clamp-3" : "line-clamp-2"),
          )}
        >
          {more === 0 ? null : (
            <span aria-hidden className="float-end ms-1.5 font-normal text-sidebar-foreground/80">
              {`+${more}`}
            </span>
          )}
          {awayFrom === null ? (
            <span className="me-1.5 inline-block max-w-20 truncate align-bottom font-normal text-sidebar-foreground/80">
              {props.bot.title}
            </span>
          ) : null}
          <span className="sr-only">{gt`Needs you`}</span>
          <span>{props.text}</span>
          {more === 0 ? null : (
            <span className="sr-only">
              {gt({
                context: "a Bot's row: how many further things it needs from the user",
              })`and ${{ count: more }} more`}
            </span>
          )}
        </span>
      </SharedTooltipTrigger>
    </>
  );
}

export function NukoAskingBot(props: BubbleProps & { readonly ask: BotAsk }) {
  const { ask, ...bubble } = props;
  return <Bubble {...bubble} text={useAskLine(ask.first)} more={ask.more} />;
}

export function NukoStoppedBot(props: BubbleProps) {
  const gt = useGT();
  return <Bubble {...props} text={gt`Stopped. Open its chat to see what failed.`} />;
}
