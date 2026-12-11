import { useAtomValue } from "@effect/atom-react";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { environmentThreadShells } from "~/state/threads";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { useSidebar } from "../ui/sidebar";
import {
  NAV_ITEM_ICONS,
  NAV_ITEM_ORDER,
  NavCountBadge,
  useMoreEntries,
  useNavItemLabels,
} from "./navEntries";
import { DESK_PATH, type NavItemId, resolveActiveNavItem } from "./navModel.logic";
import { setNavListMode, useNavListMode } from "./useNavListMode";
import { useNeedsYou } from "./useNeedsYou";

const TABBAR_HEIGHT_VAR = "--nk-tabbar-height";

// Pages pad by this variable, so it reads 0px until a tab bar shows.
if (typeof document !== "undefined") {
  document.documentElement.style.setProperty(TABBAR_HEIGHT_VAR, "0px");
}

/** Publishes the bar's height on :root while it shows, so pages can pad their bottom. */
function publishTabBarHeight(element: HTMLElement): () => void {
  const root = document.documentElement;
  const write = () => root.style.setProperty(TABBAR_HEIGHT_VAR, `${element.offsetHeight}px`);
  write();
  const stop = observeResize(element, write);
  return () => {
    stop();
    root.style.setProperty(TABBAR_HEIGHT_VAR, "0px");
  };
}

/**
 * Also has the main pane (SidebarInset) keep clear of the bar while it shows, so a page's own
 * scroller ends above it. The Desk pads for the bar itself, so it publishes only.
 */
function publishAndReserveTabBar(element: HTMLElement): () => void {
  const root = document.documentElement;
  const stopPublishing = publishTabBarHeight(element);
  root.dataset.nkTabbar = "";
  return () => {
    delete root.dataset.nkTabbar;
    stopPublishing();
  };
}

function MoreSheet(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { setOpenMobile } = useSidebar();
  // The destination shows behind both sheets, so they close before it opens.
  const entries = useMoreEntries(() => {
    props.onOpenChange(false);
    setOpenMobile(false);
  });
  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetPopup side="bottom" showCloseButton={false}>
        <SheetHeader>
          <SheetTitle>
            <T>More</T>
          </SheetTitle>
        </SheetHeader>
        {/* A short landscape phone cannot fit every entry; the list scrolls inside the sheet. */}
        <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-3 pb-safe">
          {entries.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                onClick={entry.run}
                className="flex min-h-12 w-full items-center gap-3 rounded-(--nk-radius-control) px-3 text-left nk-body outline-none hover:bg-(--nk-hover) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--nk-accent) active:bg-(--nk-selected) [&>svg]:size-5 [&>svg]:shrink-0 [&>svg]:text-(--nk-ink-2)"
              >
                {entry.icon}
                {entry.label}
              </button>
            </li>
          ))}
        </ul>
      </SheetPopup>
    </Sheet>
  );
}

/**
 * The phone's tab bar: Desk, Chats, Threads and More. On a page it floats over the bottom; inside
 * the open list it closes the list's own sheet.
 */
export function MobileTabBar(props: { placement: "page" | "sheet" }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { openMobile, setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const listMode = useNavListMode();
  const labels = useNavItemLabels();
  const [moreOpen, setMoreOpen] = useState(false);
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const needsYou = useNeedsYou(groupBots(shells));
  const active = resolveActiveNavItem({ pathname, listMode, phoneListOpen: openMobile });
  const select = (id: NavItemId) => {
    if (id === "more") {
      setMoreOpen(true);
      return;
    }
    if (id === "desk") {
      setOpenMobile(false);
      void navigate({ to: DESK_PATH });
      return;
    }
    setNavListMode(id);
    setOpenMobile(true);
  };
  return (
    <>
      <nav
        aria-label={gt`Main`}
        ref={
          props.placement === "sheet"
            ? undefined
            : pathname === DESK_PATH
              ? publishTabBarHeight
              : publishAndReserveTabBar
        }
        className={cn(
          "nk-glass-strong z-40 flex shrink-0 items-stretch justify-around px-2 pt-1.5 pb-safe",
          props.placement === "page" && "fixed inset-x-0 bottom-0",
        )}
      >
        {NAV_ITEM_ORDER.map((id) => {
          const Icon = NAV_ITEM_ICONS[id];
          const current = active === id;
          const count = id === "desk" ? needsYou.total : 0;
          return (
            <button
              key={id}
              type="button"
              aria-current={current ? "page" : undefined}
              aria-haspopup={id === "more" ? "dialog" : undefined}
              aria-label={
                count > 0 ? gt`${{ label: labels[id] }}, ${{ count }} need you` : undefined
              }
              onClick={() => select(id)}
              className={cn(
                "flex min-h-12 min-w-16 flex-col items-center justify-center gap-0.5 rounded-(--nk-radius-control) px-2 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--nk-accent) motion-reduce:transition-none",
                current ? "text-(--nk-ink)" : "text-(--nk-ink-2)",
              )}
            >
              <span
                className={cn(
                  "relative flex h-7 w-12 items-center justify-center rounded-(--nk-radius-control) transition-colors duration-150 motion-reduce:transition-none",
                  current && "bg-(--nk-selected)",
                )}
              >
                <Icon aria-hidden className="size-[22px]" strokeWidth={1.75} />
                <NavCountBadge count={count} className="absolute -top-1 left-7" />
              </span>
              <span className="text-xs leading-4 font-medium">{labels[id]}</span>
            </button>
          );
        })}
      </nav>
      <MoreSheet open={moreOpen} onOpenChange={setMoreOpen} />
    </>
  );
}
