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
  readonly arriving?: boolean | undefined;
}

function Bubble(props: BubbleProps & { readonly text: string; readonly others: string | null }) {
  const gt = useGT();
  return (
    <>
      <span className={cn("-mx-1 flex shrink-0", NUKO_AVATAR_EDGE_CLASS)}>{props.avatar}</span>
      <SharedTooltipTrigger
        render={
          <span
            data-nuko-speaking=""
            className={cn(
              "-ms-1 -me-1 flex min-w-0 flex-1 flex-col justify-center rounded-2xl rounded-es-sm px-3",
              props.arriving === true ? "h-12" : "h-[4.25rem]",
            )}
          />
        }
        label={<span className="block max-w-72">{props.text}</span>}
        side="right"
      >
        <span className="flex min-w-0 items-baseline gap-1.5 text-xs text-sidebar-foreground/80">
          <span className="min-w-0 truncate font-medium">{props.bot.title}</span>
          <span className="sr-only">{gt`Needs you`}</span>
          {props.others === null ? null : <span className="shrink-0">{props.others}</span>}
        </span>
        <span
          className={cn(
            "text-sm leading-5 font-semibold text-sidebar-foreground",
            props.arriving === true ? "truncate" : "line-clamp-2 break-words",
          )}
        >
          {props.text}
        </span>
      </SharedTooltipTrigger>
    </>
  );
}

export function NukoAskingBot(props: BubbleProps & { readonly ask: BotAsk }) {
  const gt = useGT();
  const { ask, ...bubble } = props;
  const statement = useAskLine(ask.first);
  return (
    <Bubble
      {...bubble}
      text={statement}
      others={
        ask.more === 0
          ? null
          : gt({
              context: "a Bot's row: how many further things it needs from the user",
            })`and ${{ count: ask.more }} more`
      }
    />
  );
}

export function NukoStoppedBot(props: BubbleProps) {
  const gt = useGT();
  return <Bubble {...props} text={gt`Stopped. Open its chat to see what failed.`} others={null} />;
}
