import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { type PopoverCreateHandle, PopoverTrigger } from "../ui/popover";

import { NukoBotChatStyles } from "~/nuko/botUi/NukoBotChat";
import { NukoAvatarFeedback } from "~/nuko/botUi/NukoAvatarFeedback"; // nuko:
import { NukoDesktopPresence } from "~/nuko/botUi/NukoDesktopPresence"; // nuko:
import { useQuietThreadShell } from "~/state/entities";
import { BotAvatar } from "./BotAvatar";
import { resolveBotStatus } from "./botStatus";
import { useBotAvatarReaction } from "./useBotAvatarReaction";
import { nukoBotHeaderCounts } from "./botHeaderStatus.logic";
import { useBotBoard } from "./useBotBoard";

export function BotHeaderAvatar(props: { threadRef: ScopedThreadRef; size?: number }) {
  const bot = useQuietThreadShell(props.threadRef);
  const board = useBotBoard(props.threadRef);
  const status = bot === null ? null : resolveBotStatus(bot, board);
  const { pose } = useBotAvatarReaction(scopedThreadKey(props.threadRef), status?.state ?? "idle");
  const [hovered, setHovered] = useState(false);
  if (bot === null || status === null) return null;
  return (
    <span
      className="flex shrink-0 items-center"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <NukoBotChatStyles bot={bot} />
      {bot.botConfig?.standbyOf === undefined ? (
        <NukoDesktopPresence threadRef={props.threadRef} />
      ) : null}
      {/* nuko: perks up, shakes and dozes */}
      <NukoAvatarFeedback threadId={bot.id} idle={status.state === "idle" && status.needsYou === 0}>
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state={pose}
          mood={status.mood}
          size={props.size ?? 22}
          live
          followPointer
          act={hovered ? "greet" : null}
        />
      </NukoAvatarFeedback>
    </span>
  );
}

/**
 * nuko: who the Bot chat is with, in its glass header: the avatar, the name, and one status line
 * ("2 working, 1 needs you", with the part that needs the user in the accent). Clicking the avatar
 * or the name shows or hides the Bot's panel.
 */
/** How the Bot's panel opens from the header: in place beside the chat, or as a popover. */
export interface BotPanelToggle {
  readonly onToggle: () => void;
  readonly presentation: "inline" | "popover";
  readonly popoverHandle: ReturnType<typeof PopoverCreateHandle>;
}

const IDENTITY_BUTTON =
  "flex min-w-0 items-center gap-2.5 rounded-xs py-0.5 pe-2 text-left text-(--nk-ink) outline-none hover:bg-(--nk-hover) focus-visible:ring-2 focus-visible:ring-(--nk-accent) focus-visible:ring-inset";

export function BotHeaderIdentity(props: {
  threadRef: ScopedThreadRef;
  title: string;
  panel: BotPanelToggle | undefined;
  /** The thread's actions menu, kept beside the name. */
  menu: ReactNode;
}) {
  const gt = useGT();
  const board = useBotBoard(props.threadRef);
  const bot = useQuietThreadShell(props.threadRef);
  const phone = useMediaQuery("(max-width: 480px)");
  const { working, needsYou } = nukoBotHeaderCounts({
    board,
    openWork: bot?.botConfig?.openWork,
    botEnvironmentId: props.threadRef.environmentId,
  });
  const workingText =
    working === 0
      ? null
      : gt({ context: "a Bot chat's header: how many of the Bot's workers are running" })`${plural(
          { count: working },
          { one: part`${{ count: working }} working`, other: part`${{ count: working }} working` },
        )}`;
  const needsText =
    needsYou === 0
      ? null
      : gt({
          context: "a Bot chat's header: how many of the Bot's workers wait for the user",
        })`${plural(
          { count: needsYou },
          {
            one: part`${{ count: needsYou }} needs you`,
            other: part`${{ count: needsYou }} need you`,
          },
        )}`;
  const label = gt({
    context: "a Bot chat's header button",
  })`${props.title}: show or hide the Bot's panel`;
  const identity = (
    <>
      <BotHeaderAvatar threadRef={props.threadRef} size={phone ? 28 : 32} />
      <span className="flex min-w-0 flex-col">
        <span className="nk-body truncate leading-tight font-semibold">{props.title}</span>
        <span className="nk-meta truncate leading-tight">
          {workingText === null && needsText === null ? (
            <T context="a Bot chat's header when none of the Bot's workers run">
              No workers running
            </T>
          ) : (
            <>
              {workingText}
              {workingText !== null && needsText !== null ? ", " : null}
              {needsText === null ? null : <span className="text-(--nk-accent)">{needsText}</span>}
            </>
          )}
        </span>
      </span>
    </>
  );
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <h2 className="min-w-0">
        {props.panel === undefined ? (
          <span className="flex min-w-0 items-center gap-2.5">{identity}</span>
        ) : props.panel.presentation === "popover" ? (
          // The popover's own trigger, so a second click closes it rather than the outside press
          // closing it and this click opening it again.
          <PopoverTrigger
            handle={props.panel.popoverHandle}
            render={<button type="button" aria-label={label} className={IDENTITY_BUTTON} />}
          >
            {identity}
          </PopoverTrigger>
        ) : (
          <button
            type="button"
            aria-label={label}
            onClick={props.panel.onToggle}
            className={IDENTITY_BUTTON}
          >
            {identity}
          </button>
        )}
      </h2>
      {props.menu}
    </div>
  );
}
