const SAME_SPOT_PX = 24;
const LATE_MS = 5_000;
const LIMIT_MS = 60_000;
const WAKE_MS = 500;
const CHECK_MS = 250;

export const answersRequest = (request: string) => ({ "data-nuko-request": request });

interface Answer {
  readonly request: string;
  readonly x: number;
  readonly y: number;
  readonly at: number;
  goneAt: number | null;
}

export function stopLateClicks(page: Document, onStopped: (card: Element) => void): () => void {
  let answer: Answer | null = null;
  let stopped: { readonly request: string; readonly at: number } | null = null;
  let checking: ReturnType<typeof setInterval> | undefined;

  const forget = () => {
    clearInterval(checking);
    answer = null;
    stopped = null;
  };
  const remember = (request: string, event: MouseEvent) => {
    forget();
    const last: Answer = {
      request,
      x: event.clientX,
      y: event.clientY,
      at: performance.now(),
      goneAt: null,
    };
    answer = last;
    checking = setInterval(() => {
      if (page.querySelector(`[data-nuko-request="${CSS.escape(request)}"]`) !== null) return;
      last.goneAt = performance.now();
      clearInterval(checking);
    }, CHECK_MS);
  };
  const near = (event: MouseEvent, last: Answer) =>
    Math.hypot(event.clientX - last.x, event.clientY - last.y) < SAME_SPOT_PX;
  const isLate = (request: string, event: MouseEvent) =>
    answer !== null &&
    answer.request !== request &&
    near(event, answer) &&
    performance.now() - answer.at < LIMIT_MS &&
    (answer.goneAt === null || performance.now() - answer.goneAt < LATE_MS);

  const onMove = (event: PointerEvent) => {
    if (answer !== null && !near(event, answer)) forget();
  };
  const onClick = (event: MouseEvent) => {
    if (event.detail === 0 || !(event.target instanceof Element)) return;
    const control = event.target.closest("button, [role=button], [role=menuitem]");
    const card = control?.closest("[data-nuko-request]");
    const request = card?.getAttribute("data-nuko-request");
    if (card == null || request == null) return;
    const awake = stopped?.request === request && performance.now() - stopped.at >= WAKE_MS;
    if (awake || !isLate(request, event)) return remember(request, event);
    if (stopped?.request !== request) stopped = { request, at: performance.now() };
    event.preventDefault();
    event.stopPropagation();
    card.animate([{ outline: "2px solid var(--ring)" }, { outline: "2px solid transparent" }], {
      duration: 900,
      easing: "ease-out",
    });
    onStopped(card);
  };
  page.addEventListener("pointermove", onMove, { capture: true, passive: true });
  page.addEventListener("click", onClick, true);
  return () => {
    forget();
    page.removeEventListener("pointermove", onMove, true);
    page.removeEventListener("click", onClick, true);
  };
}
