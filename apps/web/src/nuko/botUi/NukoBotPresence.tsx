import {
  type NukoBotPresence,
  nukoBotPresenceActivity,
  nukoBotPresencePose,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import { nukoAvatarPlateColor } from "@t3tools/client-runtime/nuko/bot-chat-tint";
import { botAvatarFor } from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { useBotFidget } from "~/components/bot/useBotFidget";
import { botMarkClass, useBotMarkPresence } from "~/components/bot/useBotMarkPresence";
import { useBotAvatarReaction } from "~/components/bot/useBotAvatarReaction";
import { ActivityShimmerOverlay } from "~/components/chat/TimelineRowParts";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import type { NukoBotStep } from "./botSteps.logic";
import { nukoOnComposerTyping } from "@t3tools/client-runtime/nuko/composer-typing";
import { NukoBotWorkingLine } from "./NukoBotSteps";

// Down and toward the composer, where the user is typing.
const COMPOSER_GAZE = { x: 0.35, y: 0.9 };
// Up at the reply the Bot is writing above its row.
const REPLY_GAZE = { x: -0.15, y: -0.85 };
const GLANCE_MS = 1200;

/** Whether the user typed to this Bot a moment ago, so its avatar looks at the composer. */
function useWatchesComposer(threadId: string): boolean {
  // Kept per thread, so a list row reused for another Bot does not inherit the glance.
  const [watching, setWatching] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows keystrokes in the composer, outside this row, and ends the glance on a timer
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = nukoOnComposerTyping((typingTo) => {
      if (typingTo !== threadId) return;
      setWatching(threadId);
      clearTimeout(timer);
      timer = setTimeout(() => setWatching(null), GLANCE_MS);
    });
    return () => {
      stop();
      clearTimeout(timer);
      setWatching(null);
    };
  }, [threadId]);
  return watching === threadId;
}

function StatusLine(props: { text: ReactNode; shimmer: boolean }) {
  return (
    <span
      ref={props.shimmer ? observeVisibleAnimation : undefined}
      className="relative block min-w-0 overflow-hidden whitespace-nowrap"
    >
      <span className="block truncate">{props.text}</span>
      {props.shimmer ? (
        <ActivityShimmerOverlay>
          <span className="block truncate">{props.text}</span>
        </ActivityShimmerOverlay>
      ) : null}
    </span>
  );
}

/**
 * The Bot's living avatar under its latest message, with one line on what it is doing: thinking,
 * typing its reply, or the action it is working on. Idle, it looks around and at the pointer, and
 * glances at the composer while the user types; typing, it looks up at the reply it writes. When a turn ends it celebrates once and settles.
 */
export function NukoBotPresenceRow(props: {
  threadId: string;
  avatar: BotAvatarChoice | null;
  presence: NukoBotPresence;
  steps: ReadonlyArray<NukoBotStep> | undefined;
}) {
  const gt = useGT();
  const reaction = useBotAvatarReaction(props.threadId, nukoBotPresenceActivity(props.presence));
  const pose = reaction.pose === "done" ? "done" : nukoBotPresencePose(props.presence);
  const watching = useWatchesComposer(props.threadId);
  const [hovered, setHovered] = useState(false);
  // At rest it does something of its own now and then; busy, it shows its work instead.
  const fidgeting = useBotFidget(props.presence.kind === "idle", 12000, 10000);
  // Waiting on Julio, the plate gets the amber dot the sidebar uses, as the row has no badge.
  const needsYou = useBotMarkPresence(props.presence.kind === "waiting");
  const { presence } = props;
  // A round plate, as in the roster, so a white or black Bot stays visible in either theme.
  const color = botAvatarFor(props.threadId, props.avatar).color;
  const plate = {
    "--nuko-plate": nukoAvatarPlateColor(color, "light"),
    "--nuko-plate-dark": nukoAvatarPlateColor(color, "dark"),
  } as CSSProperties;
  const status =
    presence.kind === "thinking"
      ? gt({ context: "a Bot is working out its answer" })`Thinking it through`
      : presence.kind === "typing"
        ? gt({ context: "a Bot is writing its reply" })`Typing…`
        : presence.kind === "working"
          ? presence.action
          : null;
  return (
    <div data-nuko-bot-presence={presence.kind} className="pt-1">
      <NukoBotWorkingLine
        avatar={
          <span
            style={plate}
            onPointerEnter={() => setHovered(true)}
            onPointerLeave={() => setHovered(false)}
            className={cn(
              "relative flex size-7 shrink-0 items-center justify-center rounded-full bg-(--nuko-plate) dark:bg-(--nuko-plate-dark) transition-[opacity,scale] duration-200 ease-out hover:scale-x-110 hover:scale-y-90 motion-reduce:transition-none motion-reduce:hover:scale-100",
              watching && "scale-x-105 scale-y-95 motion-reduce:scale-100",
            )}
          >
            <BotAvatar
              threadId={props.threadId}
              choice={props.avatar}
              state={pose}
              size={20}
              live
              followPointer
              lookAt={watching ? COMPOSER_GAZE : presence.kind === "typing" ? REPLY_GAZE : null}
              act={hovered ? "greet" : fidgeting ? "idle" : null}
            />
            {needsYou === null ? null : (
              <span
                aria-hidden
                className={cn(
                  "absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-background bg-warning",
                  botMarkClass(needsYou),
                )}
              />
            )}
          </span>
        }
        line={
          status === null ? null : (
            <StatusLine
              text={status}
              shimmer={presence.kind === "thinking" || presence.kind === "working"}
            />
          )
        }
        steps={props.steps}
      />
    </div>
  );
}
