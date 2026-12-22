import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";
import type { ReactNode, RefObject } from "react";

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
  readonly nudge: RefObject<HTMLSpanElement | null>;
}

function Bubble(props: BubbleProps & { readonly text: string; readonly others: string | null }) {
  const gt = useGT();
  return (
    <>
      <span ref={props.nudge} className={cn("-mx-1 flex shrink-0", NUKO_AVATAR_EDGE_CLASS)}>
        {props.avatar}
      </span>
      <SharedTooltipTrigger
        render={
          <span
            data-nuko-speaking=""
            className="-ms-1 -me-1 flex h-12 min-w-0 flex-1 flex-col justify-center rounded-2xl rounded-es-sm px-3"
          />
        }
        label={<span className="block max-w-72">{props.text}</span>}
        side="right"
      >
        <span className="line-clamp-2 text-sm leading-5 font-semibold break-words text-sidebar-foreground">
          <span className="me-1.5 inline-block max-w-20 truncate align-bottom font-normal text-sidebar-foreground/80">
            {props.bot.title}
          </span>
          <span className="sr-only">{gt`Needs you`}</span>
          <span>{props.text}</span>
          {props.others === null ? null : <span className="sr-only">{props.others}</span>}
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
