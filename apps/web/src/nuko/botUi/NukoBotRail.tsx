import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { nukoArrangeRoster } from "@t3tools/client-runtime/nuko/bot-roster";
import { botHasUnseenMessage } from "@t3tools/client-runtime/state/bot-avatar";
import { botWorkersBoard, groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon, SettingsIcon } from "lucide-react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { resolveBotStatus } from "~/components/bot/botStatus";
import { openNewBotDialog } from "~/components/chat/NewBotDialog";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useSidebar } from "~/components/ui/sidebar";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";
import { botFilesEnvironment } from "~/state/botFiles";
import { environmentThreadShells } from "~/state/threads";
import { NUKO_AVATAR_EDGE_CLASS } from "./NukoBotAvatarPicker";
import { nukoSidebarBotTree } from "./sidebarBotTree.logic";
import { useNukoSidebarLayout } from "./sidebarLayout";

const RAIL_AVATAR_PX = 28;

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
          aria-label={gt("New Bot")}
          className={railButtonClass}
          onClick={() => openNewBotDialog(environmentId)}
        />
      }
      label={gt("New Bot")}
      side="right"
    >
      <PlusIcon aria-hidden className="size-4" />
    </SharedTooltipTrigger>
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
  const { layout } = useNukoSidebarLayout();
  if (isMobile) return null;
  if (open) return <CollapseHandle onCollapse={() => setOpen(false)} />;
  const roster = nukoArrangeRoster({
    tree: nukoSidebarBotTree(botGroups.bots),
    layout,
    keyOf: (bot) => scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id)),
    isPinned: (bot) => bot.pinnedAt !== null,
    sortPinned: sortPinnedThreadsByOrderKey,
  });
  const rest = [...roster.sections.flatMap((section) => section.entries), ...roster.unassigned];
  const avatar = (entry: (typeof rest)[number]) => {
    const { bot, key } = entry;
    const status = resolveBotStatus(bot, botWorkersBoard(botGroups, key));
    const unread = status.needsYou > 0 || botHasUnseenMessage(bot);
    const active = routeThreadId === bot.id;
    return (
      <li key={key}>
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={bot.title}
              aria-current={active ? "page" : undefined}
              className={cn(
                "relative flex size-10 items-center justify-center rounded-xl outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                active && "bg-sidebar-row-active",
              )}
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(scopeThreadRef(bot.environmentId, bot.id)),
                })
              }
            />
          }
          label={bot.title}
          side="right"
        >
          <span className={cn("relative flex", NUKO_AVATAR_EDGE_CLASS)}>
            <BotAvatar
              threadId={bot.id}
              choice={bot.botConfig?.avatar}
              state={status.state}
              mood={status.mood}
              size={RAIL_AVATAR_PX}
            />
            {unread ? (
              <span
                className={cn(
                  "absolute -top-0.5 -right-0.5 size-2.5 rounded-full border-2 border-sidebar",
                  status.needsYou > 0 ? "bg-warning" : "bg-primary",
                )}
              />
            ) : null}
          </span>
        </SharedTooltipTrigger>
      </li>
    );
  };
  return (
    <nav
      aria-label={gt("Bots")}
      className="relative flex h-dvh w-14 shrink-0 flex-col items-center border-e border-sidebar-border bg-sidebar pt-(--workspace-topbar-height) pb-3"
    >
      <ul className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto scrollbar-gutter-both pt-1">
        {roster.pinned.map(avatar)}
        {roster.pinned.length > 0 && rest.length > 0 ? (
          <li aria-hidden className="my-1 h-px w-6 bg-sidebar-border" />
        ) : null}
        {rest.map(avatar)}
      </ul>
      <div className="flex flex-col items-center gap-1 pt-2">
        <RailNewBot />
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt("Settings")}
              className={railButtonClass}
              onClick={() => void navigate({ to: "/settings" })}
            />
          }
          label={gt("Settings")}
          side="right"
        >
          <SettingsIcon aria-hidden className="size-4" />
        </SharedTooltipTrigger>
      </div>
      <button
        type="button"
        aria-label={gt("Open sidebar")}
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
      aria-label={gt("Collapse sidebar")}
      onClick={props.onCollapse}
      // Sits on the sidebar's edge, which moves as Julio resizes it.
      style={{ left: "calc(var(--sidebar-width) - 0.5rem)" }}
      className="fixed top-1/2 z-30 flex h-8 w-4 -translate-y-1/2 items-center justify-center rounded-full border border-sidebar-border bg-sidebar text-sidebar-muted-foreground opacity-60 outline-none transition-opacity duration-150 hover:text-sidebar-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none"
    >
      <ChevronLeftIcon aria-hidden className="size-3" />
    </button>
  );
}
