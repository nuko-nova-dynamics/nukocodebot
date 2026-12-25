import {
  type NukoBotPresence,
  nukoBotPresenceActivity,
  nukoBotPresencePose,
} from "@t3tools/client-runtime/nuko/bot-transcript";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";
import { useGT } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { useBotFidget } from "~/components/bot/useBotFidget";
import { botMarkClass, useBotMarkPresence } from "~/components/bot/useBotMarkPresence";
import { useBotAvatarReaction } from "~/components/bot/useBotAvatarReaction";
import { ActivityShimmerOverlay } from "~/components/chat/TimelineRowParts";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import type { NukoBotStep } from "./botSteps.logic";
import { nukoOnComposerTyping } from "@t3tools/client-runtime/nuko/composer-typing";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { NukoBotStatusGlyph, NukoBotWorkingLine } from "./NukoBotSteps";
import { useNukoWaitingOnBots } from "./useNukoWaitingOnBots";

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
  threadId: ThreadId;
  avatar: BotAvatarChoice | null;
  presence: NukoBotPresence;
  steps: ReadonlyArray<NukoBotStep> | undefined;
}) {
  const gt = useGT();
  const presence = useNukoWaitingOnBots(props.threadId, props.presence);
  const reaction = useBotAvatarReaction(props.threadId, nukoBotPresenceActivity(presence));
  const pose = reaction.pose === "done" ? "done" : nukoBotPresencePose(presence);
  const watching = useWatchesComposer(props.threadId);
  const [hovered, setHovered] = useState(false);
  // At rest it does something of its own now and then; busy, it shows its work instead.
  const fidgeting = useBotFidget(presence.kind === "idle", 12000, 10000);
  // Waiting on the owner, the avatar gets the amber dot the sidebar uses, as the row has no badge.
  const needsYou = useBotMarkPresence(presence.kind === "waiting");
  const status =
    presence.kind === "thinking"
      ? gt({ context: "a Bot is working out its answer" })`Thinking it through`
      : presence.kind === "typing"
        ? gt({ context: "a Bot is writing its reply" })`Typing…`
        : presence.kind === "waiting"
          ? gt({ context: "a Bot is waiting for the user's answer or approval" })`Waiting for you`
          : presence.kind === "working" || presence.kind === "waiting-on-bots"
            ? presence.action
            : null;
  const statusIcon =
    presence.kind === "waiting"
      ? "waiting"
      : presence.kind === "waiting-on-bots"
        ? "message"
        : presence.kind === "working"
          ? presence.icon
          : undefined;
  const rawTool = presence.kind === "working" ? presence.rawTool : undefined;
  const statusNode =
    status === null ? null : (
      <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
        {statusIcon === undefined ? null : (
          <NukoBotStatusGlyph
            icon={statusIcon}
            className={
              statusIcon === "waiting" ? "text-warning-foreground" : "text-muted-foreground"
            }
          />
        )}
        <StatusLine
          text={status}
          shimmer={presence.kind === "thinking" || presence.kind === "working"}
        />
      </span>
    );
  return (
    <div data-nuko-bot-presence={presence.kind} className="pt-1">
      <NukoBotWorkingLine
        avatar={
          <span
            onPointerEnter={() => setHovered(true)}
            onPointerLeave={() => setHovered(false)}
            className={cn(
              "relative flex size-7 shrink-0 items-center justify-center transition-[opacity,scale] duration-200 ease-out hover:scale-x-110 hover:scale-y-90 motion-reduce:transition-none motion-reduce:hover:scale-100",
              NUKO_AVATAR_EDGE_CLASS,
              watching && "scale-x-105 scale-y-95 motion-reduce:scale-100",
            )}
          >
            <BotAvatar
              threadId={props.threadId}
              choice={props.avatar}
              state={pose}
              size={26}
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
          statusNode === null ? null : rawTool === undefined ? (
            statusNode
          ) : (
            <SharedTooltipTrigger
              render={<span className="inline-flex max-w-full min-w-0" />}
              label={<span className="font-mono text-2xs">{rawTool}</span>}
              side="top"
            >
              {statusNode}
            </SharedTooltipTrigger>
          )
        }
        steps={props.steps}
      />
    </div>
  );
}
