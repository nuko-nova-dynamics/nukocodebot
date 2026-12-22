import { deskDecisionKey } from "@t3tools/client-runtime/nuko/desk";
import { useGT } from "gt-react";
import type { CSSProperties } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { useBotFidget } from "~/components/bot/useBotFidget";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

import { useStatement } from "./DeskCard";
import type { DeskCardItem } from "./deskParts";

const transitionName = (key: string) => `nuko-bot-${key.replace(/[^\w-]/g, "-")}`;

function BotInLine(props: {
  item: DeskCardItem;
  front: boolean;
  answered: boolean;
  skipped: boolean;
  onPick: () => void;
}) {
  const gt = useGT();
  const { item, front, answered } = props;
  const statement = useStatement(item);
  const fidgeting = useBotFidget(!front, 6000, 7000);
  const waitsFor = item.kind === "proposal" ? (item.proposal?.reason ?? statement) : statement;
  return (
    <li
      data-nuko-bot-in-line={front ? "front" : "behind"}
      style={{ "--nuko-bot-name": transitionName(deskDecisionKey(item)) } as CSSProperties}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-current={front ? "true" : undefined}
              aria-label={[
                item.bot.title,
                waitsFor,
                props.skipped
                  ? gt({ context: "a decision the user put off for now" })`Skipped`
                  : null,
              ]
                .filter((part) => part !== null)
                .join(", ")}
              disabled={front}
              onClick={props.onPick}
            />
          }
        >
          <BotAvatar
            threadId={item.bot.id}
            choice={item.bot.botConfig?.avatar}
            state={answered ? "done" : "waiting"}
            mood={answered ? "happy" : "neutral"}
            size={front ? 64 : 38}
            live={front}
            act={fidgeting ? "idle" : null}
          />
        </TooltipTrigger>
        <TooltipPopup side="top" className="max-w-72">
          <span className="block font-medium">{item.bot.title}</span>
          <span className="block text-muted-foreground">{waitsFor}</span>
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}

export function BotLine(props: {
  items: ReadonlyArray<DeskCardItem>;
  answered: boolean;
  skipped: ReadonlyArray<string>;
  onPick: (decision: string) => void;
}) {
  const gt = useGT();
  return (
    <ul aria-label={gt`Waiting`} data-nuko-bot-line="">
      {props.items.map((item, index) => {
        const key = deskDecisionKey(item);
        return (
          <BotInLine
            key={key}
            item={item}
            front={index === 0}
            answered={index === 0 && props.answered}
            skipped={props.skipped.includes(key)}
            onPick={() => props.onPick(key)}
          />
        );
      })}
    </ul>
  );
}
