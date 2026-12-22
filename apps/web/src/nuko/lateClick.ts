const SAME_SPOT_PX = 24;
const LATE_MS = 5_000;
const LIMIT_MS = 60_000;
const WAKE_MS = 500;
const CHECK_MS = 250;
const KEY_CLICK_MS = 50;
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

export const answersRequest = (request: string) => ({ "data-nuko-request": request });

type Press =
  | { readonly kind: "pointer"; readonly x: number; readonly y: number }
  | { readonly kind: "key"; readonly code: string; readonly held: boolean };

interface Answer {
  readonly request: string;
  readonly press: Press;
  readonly at: number;
  goneAt: number | null;
}

let tell: (card: Element) => void = () => {};

export function onLateClickStopped(next: (card: Element) => void): () => void {
  tell = next;
  return () => {
    if (tell === next) tell = () => {};
  };
}

const samePress = (one: Press, other: Press) =>
  one.kind === "key"
    ? other.kind === "key" && one.code === other.code
    : other.kind === "pointer" && Math.hypot(one.x - other.x, one.y - other.y) < SAME_SPOT_PX;

function cardOfNumberKey(page: Document, event: KeyboardEvent): Element | null {
  const number = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1];
  if (number === undefined || event.metaKey || event.ctrlKey) return null;
  const typing =
    event.target instanceof HTMLElement &&
    (event.target.isContentEditable || event.target.matches("input, textarea, select"));
  if (typing !== event.altKey) return null;
  const options = page.querySelector("[data-pending-user-input-options]");
  if (Number(options?.getAttribute("data-pending-user-input-options")) < Number(number))
    return null;
  return options?.closest("[data-nuko-request]") ?? null;
}

export function stopLateClicks(page: Document): () => void {
  const view = page.defaultView ?? window;
  let answer: Answer | null = null;
  let stopped: { readonly request: string; readonly at: number } | null = null;
  let checking: number | undefined;
  let key: { readonly code: string; readonly held: boolean; upAt: number | null } | null = null;

  const forget = () => {
    view.clearInterval(checking);
    answer = null;
    stopped = null;
  };
  const remember = (request: string, press: Press) => {
    forget();
    const last: Answer = { request, press, at: performance.now(), goneAt: null };
    answer = last;
    checking = view.setInterval(() => {
      if (page.querySelector(`[data-nuko-request="${CSS.escape(request)}"]`) !== null) return;
      last.goneAt = performance.now();
      view.clearInterval(checking);
    }, CHECK_MS);
  };
  const isLate = (request: string, press: Press) =>
    answer !== null &&
    answer.request !== request &&
    samePress(answer.press, press) &&
    performance.now() - answer.at < LIMIT_MS &&
    (answer.goneAt === null || performance.now() - answer.goneAt < LATE_MS);

  const check = (event: Event, card: Element, press: Press) => {
    const request = card.getAttribute("data-nuko-request")!;
    const now = performance.now();
    const held = press.kind === "key" && press.held;
    const awake = !held && stopped?.request === request && now - stopped.at >= WAKE_MS;
    if (awake || (!held && !isLate(request, press))) return remember(request, press);
    event.preventDefault();
    event.stopPropagation();
    if (answer?.request === request) return;
    const again = stopped?.request === request;
    if (held || !again) stopped = { request, at: now };
    if (held && again) return;
    card.animate([{ outline: "2px solid var(--ring)" }, { outline: "2px solid transparent" }], {
      duration: 900,
      easing: "ease-out",
    });
    tell(card);
  };

  const onMove = (event: PointerEvent) => {
    if (answer?.press.kind !== "pointer") return;
    if (!samePress(answer.press, { kind: "pointer", x: event.clientX, y: event.clientY })) forget();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (MODIFIERS.has(event.key)) return;
    key = { code: event.code, held: event.repeat, upAt: null };
    if (answer?.press.kind === "key" && answer.press.code !== event.code) forget();
    const card = cardOfNumberKey(page, event);
    if (card !== null) check(event, card, { kind: "key", code: key.code, held: key.held });
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (key?.code === event.code) key.upAt = performance.now();
  };
  const onClick = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return;
    const control = event.target.closest("button, [role=button], [role=menuitem]");
    const card = control?.closest("[data-nuko-request]");
    if (card == null) return;
    if (event.detail > 0)
      return check(event, card, { kind: "pointer", x: event.clientX, y: event.clientY });
    if (key === null || (key.upAt !== null && performance.now() - key.upAt > KEY_CLICK_MS)) return;
    check(event, card, { kind: "key", code: key.code, held: key.held });
  };
  page.addEventListener("pointermove", onMove, { capture: true, passive: true });
  page.addEventListener("keydown", onKeyDown, true);
  page.addEventListener("keyup", onKeyUp, true);
  page.addEventListener("click", onClick, true);
  return () => {
    forget();
    page.removeEventListener("pointermove", onMove, true);
    page.removeEventListener("keydown", onKeyDown, true);
    page.removeEventListener("keyup", onKeyUp, true);
    page.removeEventListener("click", onClick, true);
  };
}
