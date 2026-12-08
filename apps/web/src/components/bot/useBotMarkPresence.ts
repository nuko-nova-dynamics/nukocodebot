import { useEffect, useState } from "react";

/** How long a mark takes to leave; matches `bot-mark-exit` in index.css. */
const EXIT_MS = 140;

/**
 * Where a mark on a Bot's avatar (a badge or dot) is in its arrival: `enter` when it arrives after
 * the avatar was drawn, `rest` when it was already there, `exit` while it leaves, and null once it
 * is gone. A mark present on the first draw does not animate in, so a page or list that mounts
 * does not light up all at once.
 */
export function useBotMarkPresence(present: boolean): "enter" | "rest" | "exit" | null {
  const [shown, setShown] = useState(present);
  const [arrives, setArrives] = useState(!present);
  const [leaving, setLeaving] = useState(false);
  if (shown !== present) {
    setShown(present);
    setLeaving(!present && !matchMedia("(prefers-reduced-motion: reduce)").matches);
    if (!present) setArrives(true);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer unmounts the mark once its exit animation has played
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(false), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  if (present) return arrives ? "enter" : "rest";
  return leaving ? "exit" : null;
}

/** The class that plays a mark's arrival or exit. */
export function botMarkClass(phase: "enter" | "rest" | "exit" | null): string | undefined {
  return phase === "enter" ? "bot-mark-enter" : phase === "exit" ? "bot-mark-exit" : undefined;
}
