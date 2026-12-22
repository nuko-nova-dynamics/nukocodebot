const SAME_SPOT_PX = 24;
const LATE_MS = 5_000;

export function stopLateClicks(page: Document): () => void {
  let last: { request: string; x: number; y: number; at: number } | null = null;
  const onClick = (event: MouseEvent) => {
    if (event.detail === 0 || !(event.target instanceof Element)) return;
    const control = event.target.closest("button, [role=button], [role=menuitem]");
    const request = control?.closest("[data-nuko-request]")?.getAttribute("data-nuko-request");
    if (request == null) return;
    const late =
      last !== null &&
      last.request !== request &&
      event.timeStamp - last.at < LATE_MS &&
      Math.hypot(event.clientX - last.x, event.clientY - last.y) < SAME_SPOT_PX;
    last = { request, x: event.clientX, y: event.clientY, at: event.timeStamp };
    if (!late) return;
    event.preventDefault();
    event.stopPropagation();
  };
  page.addEventListener("click", onClick, true);
  return () => page.removeEventListener("click", onClick, true);
}
