import { useAtomValue } from "@effect/atom-react";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_GALLERY,
  type AvatarMood,
  botAvatarColorName,
  type AvatarState,
  botAvatarFor,
} from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice, BotAvatarShape } from "@t3tools/contracts/bots";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { useBotFidget } from "~/components/bot/useBotFidget";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { toastNukoBotFailure } from "~/nuko/botUi/botFailure";

// A white avatar on the light theme needs an edge to be seen; the dark theme needs none.
export const NUKO_AVATAR_EDGE_CLASS = "drop-shadow-xs drop-shadow-black/70 dark:drop-shadow-none";

const sameChoice = (a: BotAvatarChoice, b: BotAvatarChoice) =>
  a.shape === b.shape && a.color.toLowerCase() === b.color.toLowerCase();

/** The Bot's large avatar on its panel; clicking it opens the shapes, the colors and a reset. */
export function NukoBotAvatarPicker(props: {
  threadRef: ScopedThreadRef;
  choice: BotAvatarChoice | null | undefined;
  size: number;
  /** The pose that shows what the Bot is doing; idle when absent. */
  state?: AvatarState;
  mood?: AvatarMood;
  /** Plays the pose's motion, as when the Bot just changed state. */
  live?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useAtomValue(
    botFilesEnvironment.writeNote.permissionAtom(props.threadRef.environmentId),
  );
  const setAvatar = useOrchestrationCommand(threadEnvironment.setBotAvatar, {
    reportFailure: false,
  });
  const [hovered, setHovered] = useState(false);
  const fidgeting = useBotFidget(props.state !== "thinking" && props.state !== "blocked");
  const { threadId } = props.threadRef;
  const current = botAvatarFor(threadId, props.choice);
  const currentChoice: BotAvatarChoice = {
    shape: current.definition.id as BotAvatarShape,
    color: current.color,
  };
  const fallback = botAvatarFor(threadId, null);
  const fallbackChoice: BotAvatarChoice = {
    shape: fallback.definition.id as BotAvatarShape,
    color: fallback.color,
  };
  const pick = (avatar: BotAvatarChoice) =>
    void setAvatar({
      environmentId: props.threadRef.environmentId,
      input: { threadId, botAvatar: avatar },
    }).then((result) => {
      toastNukoBotFailure({
        title: gt`Failed to update Bot`,
        environmentId: props.threadRef.environmentId,
        result,
        resend: () => pick(avatar),
      });
    });
  return (
    <Popover>
      <PopoverTrigger
        disabled={!canWrite}
        aria-label={gt`Change avatar`}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        render={
          <button
            type="button"
            className="rounded-full outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:cursor-default"
          />
        }
      >
        <span className={cn("flex", NUKO_AVATAR_EDGE_CLASS)}>
          <BotAvatar
            threadId={threadId}
            choice={props.choice}
            state={props.state ?? "idle"}
            {...(props.mood === undefined ? {} : { mood: props.mood })}
            size={props.size}
            live={hovered || props.live === true}
            act={hovered ? "greet" : fidgeting ? "idle" : null}
          />
        </span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="center" className="w-72" data-nuko-popover="">
        <div className="flex items-center justify-between pb-2">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Avatar</T>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={sameChoice(currentChoice, fallbackChoice)}
            onClick={() => pick(fallbackChoice)}
          >
            <T>Reset</T>
          </Button>
        </div>
        <div className="grid grid-cols-6 gap-1">
          {BOT_AVATAR_GALLERY.map((avatar) => {
            const shape = avatar.definition.id as BotAvatarShape;
            const selected = shape === currentChoice.shape;
            return (
              <button
                key={shape}
                type="button"
                aria-label={avatar.definition.name}
                aria-pressed={selected}
                onClick={() => pick({ shape, color: currentChoice.color })}
                className={cn(
                  "flex aspect-square items-center justify-center rounded-lg outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  selected && "bg-accent ring-1 ring-inset ring-foreground/25",
                )}
              >
                <span className={cn("flex", NUKO_AVATAR_EDGE_CLASS)}>
                  <BotAvatar
                    threadId={threadId}
                    choice={{ shape, color: currentChoice.color }}
                    state="idle"
                    size={30}
                  />
                </span>
              </button>
            );
          })}
        </div>
        <div className="mt-3 grid grid-cols-6 justify-items-center gap-y-2 border-t border-border/60 pt-3">
          {BOT_AVATAR_COLORS.map((color) => {
            const selected = color.toLowerCase() === currentChoice.color.toLowerCase();
            return (
              <button
                key={color}
                type="button"
                aria-label={botAvatarColorName(color, m)}
                aria-pressed={selected}
                onClick={() => pick({ shape: currentChoice.shape, color })}
                className={cn(
                  "size-6 rounded-full border border-foreground/15 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  selected && "border-2 border-foreground/80 ring-2 ring-inset ring-popover",
                )}
                style={{ backgroundColor: color }}
              />
            );
          })}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
