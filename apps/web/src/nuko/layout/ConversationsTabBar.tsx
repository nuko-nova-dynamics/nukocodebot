import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { useSidebar } from "~/components/ui/sidebar";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useWaitingNames, WaitingFaces } from "~/nuko/botUi/WaitingFaces";
import {
  NAV_ITEM_ICON_CLASS,
  NAV_ITEM_ICONS,
  NAV_ITEM_ORDER,
  useMoreEntries,
  useNavItemLabels,
} from "./navEntries";
import {
  BOTS_HOME_PATH,
  type NavTabId,
  resolveActiveTab,
  shouldShowTabBar,
} from "./navModel.logic";
import { useNukoConversations } from "./nukoLayout";
import { showNavMode, useNavMode } from "./useNavMode";

const TABBAR_HEIGHT_VAR = "--nuko-tabbar-height";

/**
 * Publishes the bar's height on the root while it floats over a page, and marks the root so the
 * main pane ends above the bar (conversations-layout.css).
 */
function reserveTabBar(element: HTMLElement): () => void {
  const root = document.documentElement;
  const write = () => root.style.setProperty(TABBAR_HEIGHT_VAR, `${element.offsetHeight}px`);
  write();
  const stop = observeResize(element, write);
  root.dataset.nukoTabbarShown = "";
  return () => {
    stop();
    delete root.dataset.nukoTabbarShown;
    root.style.removeProperty(TABBAR_HEIGHT_VAR);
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
      <SheetPopup side="bottom" showCloseButton={false} data-nuko-more-sheet="">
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
                className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-left text-base text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-accent [&>svg]:size-5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground"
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
 * The phone's tab bar: Bots, Threads and More. Bots is the Bots page (what needs the user, then
 * the Bots); Threads opens the thread list; More the other pages. Over a page it is fixed to the
 * bottom; inside the open list it ends the list's sheet.
 */
export function ConversationsTabBar(props: { placement: "page" | "sheet" }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { openMobile, setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { mode } = useNavMode();
  const labels = useNavItemLabels();
  const [moreOpen, setMoreOpen] = useState(false);
  const waiting = useWaitingNames();
  const active = resolveActiveTab({ pathname, mode, sheetOpen: openMobile });
  const select = (id: NavTabId) => {
    if (id === "more") {
      setMoreOpen(true);
      return;
    }
    if (id === "bots") {
      // Bot home may already be the page under the Threads list, so the route alone can't say Bots.
      showNavMode("bots");
      setOpenMobile(false);
      void navigate({ to: BOTS_HOME_PATH });
      return;
    }
    showNavMode("threads");
    setOpenMobile(true);
  };
  return (
    <>
      <nav
        aria-label={gt`Main`}
        data-nuko-tabbar={props.placement}
        ref={props.placement === "page" ? reserveTabBar : undefined}
        className={cn(
          "z-40 flex shrink-0 items-stretch justify-around border-t border-border bg-background px-2 pt-1.5",
          props.placement === "page" ? "fixed inset-x-0 bottom-0 pb-safe" : "pb-1",
        )}
      >
        {NAV_ITEM_ORDER.map((id) => {
          const Icon = NAV_ITEM_ICONS[id];
          const current = active === id;
          const calls = id === "bots" && waiting !== "";
          return (
            <button
              key={id}
              type="button"
              aria-current={current ? "page" : undefined}
              aria-haspopup={id === "more" ? "dialog" : undefined}
              aria-label={
                calls
                  ? gt({
                      context: "the Bots tab: the names of the Bots that ask something",
                    })`${{ label: labels[id] }}. Asking: ${{ names: waiting }}`
                  : undefined
              }
              onClick={() => select(id)}
              className="flex min-h-12 min-w-16 flex-col items-center justify-center gap-1 rounded-lg px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <span
                className={cn(
                  "relative flex h-7 w-12 items-center justify-center rounded-lg transition-colors duration-150 motion-reduce:transition-none",
                  current && "bg-accent",
                )}
              >
                <Icon
                  aria-hidden
                  className={cn("size-[1.375rem]", NAV_ITEM_ICON_CLASS[id])}
                  strokeWidth={1.8}
                />
                {calls ? <WaitingFaces size={18} className="absolute -top-1.5 left-7" /> : null}
              </span>
              <span
                className={cn(
                  "text-xs leading-4 font-medium",
                  current ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {labels[id]}
              </span>
            </button>
          );
        })}
      </nav>
      <MoreSheet open={moreOpen} onOpenChange={setMoreOpen} />
    </>
  );
}

/** The tab bar over a page that shows it (Bot home and home), on a phone in Bots first. */
export function ConversationsPageTabBar() {
  const conversations = useNukoConversations();
  const { isMobile, openMobile } = useSidebar();
  const pathname = useLocation({ select: (location) => location.pathname });
  if (!conversations || !isMobile || openMobile) return null;
  if (!shouldShowTabBar({ pathname, listOpen: false })) return null;
  return <ConversationsTabBar placement="page" />;
}
