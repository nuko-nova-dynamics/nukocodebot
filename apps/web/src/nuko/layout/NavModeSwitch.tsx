import { isMacPlatform } from "@t3tools/shared/keybindings";
import { useGT } from "gt-react";
import { type KeyboardEvent, useRef } from "react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useSidebar } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { useWaitingNames, WaitingFaces } from "~/nuko/botUi/WaitingFaces";
import { useNavItemLabels } from "./navEntries";
import type { NavMode } from "./navModel.logic";
import { useSwitchNavMode } from "./NavModeTracker";
import { useNukoConversations } from "./nukoLayout";
import { useNavMode } from "./useNavMode";

const MODES: ReadonlyArray<NavMode> = ["bots", "threads"];

function shortcutLabel(mode: NavMode): string {
  const digit = mode === "bots" ? "1" : "2";
  return isMacPlatform(navigator.platform) ? `⌘${digit}` : `Ctrl+${digit}`;
}

/**
 * Bots | Threads at the top of the sidebar, on a Bots-first desktop. A phone switches with its tab
 * bar, and Classic has no switch: neither mounts the control, so neither reads the threads.
 */
export function NavModeSwitch() {
  const conversations = useNukoConversations();
  const { isMobile } = useSidebar();
  return conversations && !isMobile ? <NavModeSegments /> : null;
}

/**
 * The switch, drawn as a macOS segmented control: one track, the chosen segment raised on it.
 * While Threads shows, the Bots that ask look out of the Bots segment. Arrow keys move between the two,
 * as in any radio group.
 */
function NavModeSegments() {
  const gt = useGT();
  const { mode } = useNavMode();
  const labels = useNavItemLabels();
  const waiting = useWaitingNames();
  const switchMode = useSwitchNavMode();
  const buttons = useRef<Record<NavMode, HTMLButtonElement | null>>({ bots: null, threads: null });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next: NavMode = mode === "bots" ? "threads" : "bots";
    switchMode(next);
    buttons.current[next]?.focus();
  };
  return (
    <div className="shrink-0 px-3 pt-1 pb-1.5">
      <div
        role="radiogroup"
        aria-label={gt({ context: "the Bots or Threads switch at the top of the sidebar" })`Show`}
        data-nuko-mode-switch=""
        onKeyDown={onKeyDown}
        className="grid h-7 grid-cols-2 gap-0.5 rounded-lg bg-(--nuko-segment-track) p-0.5"
      >
        {MODES.map((value) => {
          const current = mode === value;
          const calls = value === "bots" && !current && waiting !== "";
          return (
            <SharedTooltipTrigger
              key={value}
              render={
                <button
                  ref={(element) => {
                    buttons.current[value] = element;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={current}
                  tabIndex={current ? 0 : -1}
                  data-nav-mode={value}
                  aria-label={
                    calls
                      ? gt({
                          context: "the Bots tab: the names of the Bots that ask something",
                        })`${{ label: labels[value] }}. Asking: ${{ names: waiting }}`
                      : labels[value]
                  }
                  onClick={() => {
                    if (!current) switchMode(value);
                  }}
                  className={cn(
                    "relative flex min-w-0 items-center justify-center gap-1.5 rounded-md text-xs font-medium outline-none transition-[background-color,box-shadow,color] duration-150 ease-out [-webkit-app-region:no-drag] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
                    current
                      ? "bg-(--nuko-segment-selected) text-sidebar-foreground shadow-(--nuko-segment-shadow)"
                      : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
                  )}
                />
              }
              label={`${labels[value]} ${shortcutLabel(value)}`}
              side="bottom"
            >
              <span className="truncate">{labels[value]}</span>
              {calls ? <WaitingFaces size={18} /> : null}
            </SharedTooltipTrigger>
          );
        })}
      </div>
    </div>
  );
}
