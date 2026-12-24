import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { botHasUnseenMessage } from "@t3tools/client-runtime/state/bot-avatar";
import { botWorkersBoard, groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { useNavigate, useParams } from "@tanstack/react-router";
import type { AvatarMood } from "@t3tools/client-runtime/state/bot-avatar";
import type { BotAvatarChoice } from "@t3tools/contracts/bots";
import { useGT } from "gt-react";
import { useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon, SettingsIcon } from "lucide-react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { type BotAvatarState } from "~/components/bot/botStatus";
import { useBotFidget } from "~/components/bot/useBotFidget";
import { botMarkClass, useBotMarkPresence } from "~/components/bot/useBotMarkPresence";
import { resolveBotStatus } from "~/components/bot/botStatus";
import { openNewBotDialog } from "~/components/chat/NewBotDialog";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useSidebar } from "~/components/ui/sidebar";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";
import { botFilesEnvironment } from "~/state/botFiles";
import { useNukoConversations } from "~/nuko/layout/nukoLayout";
import { botKeyOf } from "~/nuko/layout/useNeedsYou";
import { environmentThreadShells } from "~/state/threads";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import type { BotAsk } from "./NukoSpeakingBot";
import { useLostMachines } from "./lostMachines";
import { OutOfSight } from "./OutOfSight";
import { useAskLine } from "./useAskLine";
import { useBotAsks } from "./useBotAsks";
import { useBotList } from "./useBotList";

const RAIL_AVATAR_PX = 28;
const RAIL_ASKING_PX = 36;

const railButtonClass =
  "flex size-9 items-center justify-center rounded-lg text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

function RailNewBot() {
  const gt = useGT();
  const { scratchEnvironmentId } = useScratchProject();
  const environmentId = scratchEnvironmentId(null);
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  if (environmentId === null || !canCreate) return null;
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={gt`New Bot`}
          className={railButtonClass}
          onClick={() => openNewBotDialog(environmentId)}
        />
      }
      label={gt`New Bot`}
      side="right"
    >
      <PlusIcon aria-hidden className="size-4" />
    </SharedTooltipTrigger>
  );
}

/** A rail avatar: still, playing one of its acts now and then and greeting the pointer. */
function RailBotAvatar(props: {
  bot: { id: string; botConfig?: { avatar?: BotAvatarChoice | undefined } | null | undefined };
  state: BotAvatarState;
  mood: AvatarMood;
}) {
  const [hovered, setHovered] = useState(false);
  // A thinking or stopped Bot holds still, so it leaves its turn to the others.
  const fidgeting = useBotFidget(
    props.state !== "thinking" && props.state !== "blocked",
    12000,
    10000,
  );
  return (
    <span
      className="flex"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <BotAvatar
        threadId={props.bot.id}
        choice={props.bot.botConfig?.avatar}
        state={props.state}
        mood={props.mood}
        size={RAIL_AVATAR_PX}
        act={hovered ? "greet" : fidgeting ? "idle" : null}
      />
    </span>
  );
}

/** The dot on a rail avatar's corner: amber when the Bot needs the owner, else unread. */
function RailDot(props: { unread: boolean; needsYou: boolean }) {
  const phase = useBotMarkPresence(props.unread);
  // The dot keeps its color while it leaves, so a cleared request does not fade through blue.
  const [amber, setAmber] = useState(props.needsYou);
  if (props.unread && amber !== props.needsYou) setAmber(props.needsYou);
  if (phase === null) return null;
  return (
    <span
      className={cn(
        "absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-sidebar transition-colors duration-200 motion-reduce:transition-none",
        amber ? "bg-warning" : "bg-primary",
        botMarkClass(phase),
      )}
    />
  );
}

function RailAsk(props: { readonly ask: BotAsk }) {
  const line = useAskLine(props.ask.first);
  return (
    <span className="block max-w-72">
      <span className="block font-medium">{props.ask.first.bot.title}</span>
      {line}
    </span>
  );
}

/**
 * The collapsed sidebar: a narrow column of Bot avatars, pinned ones first, with an unread dot,
 * a handle that opens the sidebar again, and New Bot and Settings at the bottom.
 */
export function NukoBotRail() {
  const gt = useGT();
  const { open, isMobile, setOpen } = useSidebar();
  const navigate = useNavigate();
  const routeThreadId = useParams({ strict: false, select: (params) => params.threadId });
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const botGroups = groupBots(shells);
  const { lead, arranged: roster, order } = useBotList(botGroups.bots);
  const conversations = useNukoConversations();
  const asks = useBotAsks();
  const lost = useLostMachines();
  const someoneAsks = conversations && asks.size > 0;
  if (isMobile) return null;
  if (open) return <CollapseHandle onCollapse={() => setOpen(false)} />;
  const hasStopped = (bot: EnvironmentThreadShell) =>
    conversations &&
    !lost.has(bot.environmentId) &&
    resolveBotStatus(bot, botWorkersBoard(botGroups, botKeyOf(bot))).state === "blocked";
  const speaks = ({ bot, key }: (typeof roster.hidden)[number]) => asks.has(key) || hasStopped(bot);
  const rest = [
    ...roster.sections.flatMap((section) => section.entries),
    ...roster.unassigned,
    ...(conversations ? roster.hidden.filter(speaks) : []),
  ];
  const pinned = [
    ...(lead === null ? [] : [{ bot: lead, key: botKeyOf(lead), depth: 0 }]),
    ...roster.pinned,
  ];
  const openBot = (bot: EnvironmentThreadShell) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(bot.environmentId, bot.id)),
    });
  const avatar = (entry: (typeof rest)[number]) => {
    const { bot, key } = entry;
    const status = resolveBotStatus(bot, botWorkersBoard(botGroups, key));
    const unread = status.needsYou > 0 || botHasUnseenMessage(bot);
    const active = routeThreadId === bot.id;
    const ask = asks.get(key);
    const machine = conversations ? lost.get(bot.environmentId) : undefined;
    const reach =
      machine === undefined
        ? null
        : gt({
            context: "a Bot's row: this app has no connection to the computer the Bot runs on",
          })`Can't reach ${{ machine }}`;
    const trouble =
      reach ?? (hasStopped(bot) ? gt`Stopped. Open its chat to see what failed.` : null);
    return (
      <li key={key} data-nuko-bot-key={key}>
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={
                ask !== undefined
                  ? gt`${{ name: bot.title }} asks something`
                  : trouble === null
                    ? bot.title
                    : `${bot.title}. ${trouble}`
              }
              data-nuko-rail-asks={ask === undefined ? undefined : ""}
              aria-current={active ? "page" : undefined}
              className={cn(
                "group/rail-bot relative flex size-10 items-center justify-center rounded-xl outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                active && "bg-sidebar-row-active",
              )}
              onClick={() => openBot(bot)}
            />
          }
          label={
            ask !== undefined ? (
              <RailAsk ask={ask} />
            ) : trouble === null ? (
              bot.title
            ) : (
              <span className="block max-w-72">
                <span className="block font-medium">{bot.title}</span>
                {trouble}
              </span>
            )
          }
          side="right"
        >
          <span
            className={cn(
              "relative flex transition-opacity duration-300 motion-reduce:transition-none",
              NUKO_AVATAR_EDGE_CLASS,
              reach !== null && "opacity-40",
              trouble === null &&
                someoneAsks &&
                ask === undefined &&
                "opacity-50 group-hover/rail-bot:opacity-100 group-focus-visible/rail-bot:opacity-100",
            )}
          >
            {ask === undefined ? (
              <RailBotAvatar
                bot={bot}
                state={reach === null ? status.state : "idle"}
                mood={reach === null ? status.mood : "neutral"}
              />
            ) : (
              <BotAvatar
                threadId={bot.id}
                choice={bot.botConfig?.avatar}
                state="waiting"
                mood="neutral"
                size={RAIL_ASKING_PX}
                live
              />
            )}
            {conversations ? null : <RailDot unread={unread} needsYou={status.needsYou > 0} />}
          </span>
        </SharedTooltipTrigger>
      </li>
    );
  };
  return (
    <nav
      aria-label={gt`Bots`}
      className="relative flex h-dvh w-14 shrink-0 flex-col items-center border-e border-sidebar-border bg-sidebar pt-(--workspace-topbar-height) pb-3"
    >
      <div className="relative min-h-0 w-full flex-1">
        <ul className="flex h-full flex-col items-center gap-1 overflow-y-auto scrollbar-gutter-both pt-1">
          {pinned.map(avatar)}
          {pinned.length > 0 && rest.length > 0 ? (
            <li aria-hidden className="my-1 h-px w-6 bg-sidebar-border" />
          ) : null}
          {rest.map(avatar)}
          {conversations ? (
            <OutOfSight
              column
              asks={asks}
              stopped={botGroups.bots.filter(hasStopped)}
              order={order}
              onOpen={openBot}
            />
          ) : null}
        </ul>
      </div>
      <div className="flex flex-col items-center gap-1 pt-2">
        <RailNewBot />
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt`Settings`}
              className={railButtonClass}
              onClick={() => void navigate({ to: "/settings" })}
            />
          }
          label={gt`Settings`}
          side="right"
        >
          <SettingsIcon aria-hidden className="size-4" />
        </SharedTooltipTrigger>
      </div>
      <button
        type="button"
        aria-label={gt`Open sidebar`}
        data-sidebar-open-handle
        onClick={() => setOpen(true)}
        className="absolute top-1/2 -right-2 z-20 flex h-8 w-4 -translate-y-1/2 items-center justify-center rounded-full border border-sidebar-border bg-sidebar text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <ChevronRightIcon aria-hidden className="size-3" />
      </button>
    </nav>
  );
}

/** A handle at mid-height on the open sidebar's edge that collapses it to the rail. */
function CollapseHandle(props: { onCollapse: () => void }) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-label={gt`Collapse sidebar`}
      data-sidebar-collapse-handle
      onClick={props.onCollapse}
      // Sits on the sidebar's edge, which moves as the owner resizes it.
      style={{ left: "calc(var(--sidebar-width) - 0.5rem)" }}
      className="fixed top-1/2 z-30 flex h-8 w-4 -translate-y-1/2 items-center justify-center rounded-full border border-sidebar-border bg-sidebar text-sidebar-muted-foreground opacity-60 outline-none transition-opacity duration-150 hover:text-sidebar-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
    >
      <ChevronLeftIcon aria-hidden className="size-3" />
    </button>
  );
}
