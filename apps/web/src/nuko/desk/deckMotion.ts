import { flushSync } from "react-dom";

export const DECK_HOLD_MS = 420;

let latest = 0;

export function moveDeck(way: "answered" | "aside", update: () => void): void {
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const onScreen = document.querySelector("[data-nuko-decision]") !== null;
  if (still || !onScreen || typeof document.startViewTransition !== "function") {
    update();
    return;
  }
  latest += 1;
  const run = latest;
  const root = document.documentElement;
  root.dataset.nukoDeck = way;
  const transition = document.startViewTransition(() => flushSync(update));
  const settle = () => {
    if (run === latest) delete root.dataset.nukoDeck;
  };
  transition.finished.then(settle, settle);
}
