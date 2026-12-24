import { BotAvatar } from "~/components/bot/BotAvatar";
import { cn } from "~/lib/utils";

import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { useBotAsks } from "./useBotAsks";

const FACES = 3;

export function useWaitingNames(): string {
  return [...useBotAsks().values()].map(({ first }) => first.bot.title).join(", ");
}

export function WaitingFaces(props: { readonly size: number; readonly className?: string }) {
  const bots = [...useBotAsks().values()].map(({ first }) => first.bot).slice(0, FACES);
  if (bots.length === 0) return null;
  return (
    <span
      aria-hidden
      data-nuko-waiting-faces=""
      className={cn("flex shrink-0 items-center gap-0.5", props.className)}
    >
      {bots.map((bot) => (
        <span key={`${bot.environmentId}:${bot.id}`} className={cn("flex", NUKO_AVATAR_EDGE_CLASS)}>
          <BotAvatar
            threadId={bot.id}
            choice={bot.botConfig?.avatar}
            state="idle"
            mood="neutral"
            size={props.size}
          />
        </span>
      ))}
    </span>
  );
}
