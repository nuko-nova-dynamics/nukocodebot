import { useEffect, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";

const PULSE_MS = 300;
/** At most this many avatars start an act within ACT_WINDOW_MS of each other, page-wide. */
const MAX_ACTING = 2;
const ACT_WINDOW_MS = 4500;
const jitter = (maxMs: number) => Math.random() * maxMs;
let recentStarts: number[] = [];

/** Whether another avatar may start an act now, and if so counts it. */
function takeActSlot(): boolean {
  const now = Date.now();
  recentStarts = recentStarts.filter((at) => now - at < ACT_WINDOW_MS);
  if (recentStarts.length >= MAX_ACTING) return false;
  recentStarts.push(now);
  return true;
}

/**
 * True for a moment now and then: the cue for an avatar to play one of its idle acts (BotAvatar's
 * `act="idle"`). The first wait is random, so Bots on one page rarely move together, and no more
 * than two act at once. Nothing fires while the page is hidden or not focused, under reduced
 * motion, or while `enabled` is false.
 */
export function useBotFidget(enabled: boolean, everyMs = 9000, spreadMs = 8000): boolean {
  const [fidgeting, setFidgeting] = useState(false);
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer chain cues an idle act every few seconds, and stops on cleanup
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    const rest = () => {
      timer = setTimeout(wake, everyMs + jitter(spreadMs));
    };
    const wake = () => {
      if (
        view.document.hidden ||
        !view.document.hasFocus() ||
        matchMedia("(prefers-reduced-motion: reduce)").matches ||
        !takeActSlot()
      ) {
        rest();
        return;
      }
      setFidgeting(true);
      timer = setTimeout(() => {
        setFidgeting(false);
        rest();
      }, PULSE_MS);
    };
    timer = setTimeout(wake, jitter(everyMs + spreadMs));
    return () => {
      clearTimeout(timer);
      setFidgeting(false);
    };
  }, [enabled, everyMs, spreadMs, view]);
  return fidgeting;
}
