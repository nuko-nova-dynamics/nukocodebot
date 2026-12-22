import { type FocusEvent, type PointerEvent, useLayoutEffect, useRef, useState } from "react";

const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const ARRIVING_MS = 3_000;

const same = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((key, index) => key === right[index]);

export function useSteadyBotOrder(current: ReadonlyArray<string>) {
  const [pointing, setPointing] = useState(false);
  const [typing, setTyping] = useState(false);
  const [order, setOrder] = useState(current);
  if (!pointing && !typing && !same(order, current)) setOrder(current);

  const list = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());
  const signature = JSON.stringify(order);
  const drawn = useRef(signature);
  const [shownAt] = useState(() => performance.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- slides each row from its old place, which only the laid-out page knows
  useLayoutEffect(() => {
    const moved = drawn.current !== signature;
    drawn.current = signature;
    const still =
      performance.now() - shownAt < ARRIVING_MS ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<string, number>();
    const origin = list.current?.getBoundingClientRect().top ?? 0;
    for (const row of list.current?.querySelectorAll<HTMLElement>("[data-nuko-bot-key]") ?? []) {
      const key = row.dataset.nukoBotKey!;
      const top = row.getBoundingClientRect().top - origin;
      next.set(key, top);
      const from = tops.current.get(key);
      if (!moved || still || from === undefined || from === top) continue;
      row.animate([{ transform: `translateY(${from - top}px)` }, { transform: "none" }], {
        duration: 300,
        easing: EASE_OUT,
      });
    }
    tops.current = next;
  });

  return {
    order,
    listProps: {
      ref: list,
      onPointerEnter: (event: PointerEvent) => {
        if (event.pointerType !== "touch") setPointing(true);
      },
      onPointerLeave: () => setPointing(false),
      onFocus: (event: FocusEvent) => {
        if (event.target.matches(":focus-visible")) setTyping(true);
      },
      onBlur: () => setTyping(false),
    },
  };
}
