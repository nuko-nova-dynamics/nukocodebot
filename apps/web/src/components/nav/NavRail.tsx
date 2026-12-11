import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { nukoArrangeRoster } from "@t3tools/client-runtime/nuko/bot-roster";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type BotGroups,
  botWorkersBoard,
  groupBots,
} from "@t3tools/client-runtime/state/thread-grouping";
import { sortPinnedThreadsByOrderKey } from "@t3tools/client-runtime/state/thread-sort";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { forwardRef, type ComponentProps } from "react";

import { BotAvatar } from "~/components/bot/BotAvatar";
import { resolveBotStatus } from "~/components/bot/botStatus";
import { cn } from "~/lib/utils";
import { nukoSidebarBotTree } from "~/nuko/botUi/sidebarBotTree.logic";
import { useNukoSidebarLayout } from "~/nuko/botUi/sidebarLayout";
import { environmentThreadShells } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebar } from "../ui/sidebar";
import {
  NAV_ITEM_ICONS,
  NAV_ITEM_ORDER,
  NavCountBadge,
  useMoreEntries,
  useNavItemLabels,
} from "./navEntries";
import {
  DESK_PATH,
  isPinnedBot,
  type NavItemId,
  RAIL_PINNED_BOT_LIMIT,
  resolveActiveNavItem,
  sortChatsPinned,
} from "./navModel.logic";
import { setNavListMode, useNavListMode } from "./useNavListMode";
import { botKeyOf, useNeedsYou } from "./useNeedsYou";

const RAIL_AVATAR_PX = 36;

const itemClass =
  "relative flex w-14 flex-col items-center justify-center gap-1 rounded-(--nk-radius-control) py-2 outline-none transition-colors duration-150 ease-(--nk-ease-out) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--nk-accent) motion-reduce:transition-none";

const RailItemButton = forwardRef<
  HTMLButtonElement,
  ComponentProps<"button"> & { readonly current: boolean }
>(function RailItemButton({ current, className, ...props }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-current={current ? "page" : undefined}
      className={cn(
        itemClass,
        current
          ? "nk-frost text-(--nk-ink)"
          : "text-(--nk-ink-2) hover:bg-(--nk-hover) hover:text-(--nk-ink) data-popup-open:bg-(--nk-hover) data-popup-open:text-(--nk-ink)",
        className,
      )}
      {...props}
    />
  );
});

function RailItemFace(props: { id: NavItemId; label: string; count?: number }) {
  const Icon = NAV_ITEM_ICONS[props.id];
  return (
    <>
      <span className="relative flex">
        <Icon aria-hidden className="size-5" strokeWidth={1.75} />
        {props.count === undefined ? null : (
          <NavCountBadge count={props.count} className="absolute -top-2 left-3" />
        )}
      </span>
      <span className="text-xs leading-4 font-medium">{props.label}</span>
    </>
  );
}

function RailMore(props: { current: boolean; label: string }) {
  const entries = useMoreEntries();
  return (
    <Menu>
      <MenuTrigger render={<RailItemButton current={props.current} />}>
        <RailItemFace id="more" label={props.label} />
      </MenuTrigger>
      <MenuPopup side="right" align="end" sideOffset={10}>
        {entries.map((entry) => (
          <MenuItem key={entry.id} onClick={entry.run}>
            {entry.icon}
            {entry.label}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/** Pinned Bots, the chief first, kept one click away while the list column is collapsed. */
function RailPinnedBots(props: {
  bots: ReadonlyArray<EnvironmentThreadShell>;
  countByBot: ReadonlyMap<string, number>;
  botGroups: BotGroups<EnvironmentThreadShell>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const routeThreadId = useParams({ strict: false, select: (params) => params.threadId });
  if (props.bots.length === 0) return null;
  return (
    <>
      {/* Space, not a rule, sets the pinned Bots apart. */}
      <li aria-hidden className="h-3" />
      {props.bots.map((bot) => {
        const key = botKeyOf(bot);
        const count = props.countByBot.get(key) ?? 0;
        const status = resolveBotStatus(bot, botWorkersBoard(props.botGroups, key));
        const current = routeThreadId === bot.id;
        return (
          <li key={key}>
            <SharedTooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={
                    count > 0 ? gt`${{ name: bot.title }}, ${{ count }} need you` : bot.title
                  }
                  aria-current={current ? "page" : undefined}
                  className={cn(
                    "relative flex size-12 items-center justify-center rounded-(--nk-radius-control) outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--nk-accent) motion-reduce:transition-none",
                    current ? "nk-frost" : "hover:bg-(--nk-hover)",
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
              <BotAvatar
                threadId={bot.id}
                choice={bot.botConfig?.avatar}
                state={status.state}
                mood={status.mood}
                size={RAIL_AVATAR_PX}
              />
              <NavCountBadge count={count} className="absolute top-0.5 right-0.5" />
            </SharedTooltipTrigger>
          </li>
        );
      })}
    </>
  );
}

/**
 * The desktop rail: Desk, Chats, Threads and More, on glass beside the list column. While the
 * list is collapsed it also holds the pinned Bots.
 */
export function NavRail(props: { titlebarInset: boolean }) {
  const gt = useGT();
  const { open, setOpen, isMobile } = useSidebar();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const pathname = useLocation({ select: (location) => location.pathname });
  const listMode = useNavListMode();
  const labels = useNavItemLabels();
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const botGroups = groupBots(shells);
  const needsYou = useNeedsYou(botGroups);
  const { layout } = useNukoSidebarLayout();
  if (isMobile) return null;
  const active = resolveActiveNavItem({ pathname, listMode });
  const pinnedBots = open
    ? []
    : nukoArrangeRoster({
        tree: nukoSidebarBotTree(botGroups.bots),
        layout,
        keyOf: botKeyOf,
        // Only real pins: the rail's slots and their order are the pinned Bots.
        isPinned: isPinnedBot,
        sortPinned: (bots) => sortChatsPinned(bots, sortPinnedThreadsByOrderKey),
      })
        .pinned.slice(0, RAIL_PINNED_BOT_LIMIT)
        .map((entry) => entry.bot);
  const showList = (mode: "chats" | "threads") => {
    setNavListMode(mode);
    if (!open) setOpen(true);
    // Beside the Desk the list always shows Chats, so picking a list leaves it.
    if (pathname === DESK_PATH) void navigateToMainApp();
  };
  return (
    // The rail floats with a gutter of sky on every side; on the Mac it tucks under the traffic
    // lights (--nk-rail-inset), so they sit on its glass.
    <div className="relative z-20 hidden h-dvh w-(--nk-rail-slot) shrink-0 ps-(--nk-rail-inset) pe-(--nk-gutter) pt-(--nk-rail-inset) pb-(--nk-gutter) md:flex">
      <nav
        aria-label={gt`Main`}
        data-nk-panel="rail"
        className="nk-glass flex min-h-0 w-full flex-col items-center rounded-(--nk-radius-panel) pb-3"
      >
        {props.titlebarInset ? (
          // The window's traffic lights sit here, and the window drags from it.
          <div
            aria-hidden
            className="drag-region h-[calc(var(--workspace-topbar-height)-0.5rem)] w-full shrink-0"
          />
        ) : (
          <div aria-hidden className="h-3 w-full shrink-0" />
        )}
        <ul className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto scrollbar-gutter-both">
          {NAV_ITEM_ORDER.map((id) => (
            <li key={id}>
              {id === "more" ? (
                <RailMore current={active === "more"} label={labels.more} />
              ) : (
                <RailItemButton
                  current={active === id}
                  onClick={() => {
                    if (id === "desk") void navigate({ to: DESK_PATH });
                    else showList(id);
                  }}
                  aria-label={
                    id === "desk" && needsYou.total > 0
                      ? gt`${{ label: labels.desk }}, ${{ count: needsYou.total }} need you`
                      : undefined
                  }
                >
                  <RailItemFace
                    id={id}
                    label={labels[id]}
                    {...(id === "desk" ? { count: needsYou.total } : {})}
                  />
                </RailItemButton>
              )}
            </li>
          ))}
          <RailPinnedBots
            bots={pinnedBots}
            countByBot={needsYou.countByBot}
            botGroups={botGroups}
          />
        </ul>
      </nav>
    </div>
  );
}
