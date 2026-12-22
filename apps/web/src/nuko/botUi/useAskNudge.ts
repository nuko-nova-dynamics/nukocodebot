import { useLayoutEffect, useRef } from "react";

const RISE_MS = 1_000;

export function useAskNudge(asking: boolean) {
  const target = useRef<HTMLSpanElement>(null);
  const asked = useRef(asking);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays a short animation on the element once it is on the page
  useLayoutEffect(() => {
    const began = asking && !asked.current;
    asked.current = asking;
    if (!began || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    target.current?.animate(
      [
        { transform: "none" },
        { transform: "translateY(-5px)", offset: 0.4 },
        { transform: "none" },
      ],
      { duration: RISE_MS, iterations: 2, easing: "ease-in-out" },
    );
  }, [asking]);
  return target;
}
