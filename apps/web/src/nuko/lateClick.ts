const SAME_SPOT_PX = 24;
const LATE_MS = 5_000;
const LIMIT_MS = 60_000;
const WAKE_MS = 500;
const CHECK_MS = 250;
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

const guards = new WeakMap<Document, (event: Event, card: Element, press: Press) => boolean>();

export function isLateKey(event: KeyboardEvent, control: Element | null): boolean {
  const card = control?.closest("[data-nuko-request]");
  if (card == null) return false;
  const press: Press = { kind: "key", code: event.code, held: event.repeat };
  return guards.get(card.ownerDocument)?.(event, card, press) ?? false;
}

export function stopLateClicks(page: Document): () => void {
  const view = page.defaultView ?? window;
  const clock = view.performance;
  const madeAt = (event: Event) => Math.min(event.timeStamp, clock.now());
  let answer: Answer | null = null;
  let stopped: { readonly request: string; readonly at: number } | null = null;
  let checking: number | undefined;
  let key: { readonly code: string; readonly held: boolean; made: number } | null = null;

  const forget = () => {
    view.clearInterval(checking);
    answer = null;
    stopped = null;
  };
  const hasLeft = (request: string) =>
    page.querySelector(`[data-nuko-request="${CSS.escape(request)}"]`) === null;
  const remember = (request: string, press: Press) => {
    forget();
    const last: Answer = { request, press, at: clock.now(), goneAt: null };
    answer = last;
    checking = view.setInterval(() => {
      if (!hasLeft(request)) return;
      last.goneAt = clock.now();
      view.clearInterval(checking);
    }, CHECK_MS);
  };
  const isLate = (request: string, press: Press, made: number) =>
    answer !== null &&
    answer.request !== request &&
    samePress(answer.press, press) &&
    (answer.goneAt === null
      ? made - answer.at < LIMIT_MS || hasLeft(answer.request)
      : made - answer.goneAt < LATE_MS);

  const check = (event: Event, card: Element, press: Press, made = madeAt(event)): boolean => {
    const request = card.getAttribute("data-nuko-request")!;
    const held = press.kind === "key" && press.held;
    const again = stopped?.request === request;
    const resting = stopped !== null && made - stopped.at < WAKE_MS;
    if (!held && !resting && (again || !isLate(request, press, made))) {
      remember(request, press);
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    if (answer?.request === request) return true;
    stopped = { request, at: clock.now() };
    if (held && again) return true;
    card.animate([{ outline: "2px solid var(--ring)" }, { outline: "2px solid transparent" }], {
      duration: 900,
      easing: "ease-out",
    });
    tell(card);
    return true;
  };

  const onMove = (event: PointerEvent) => {
    if (answer?.press.kind !== "pointer") return;
    if (!samePress(answer.press, { kind: "pointer", x: event.clientX, y: event.clientY })) forget();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (MODIFIERS.has(event.key)) return;
    key = { code: event.code, held: event.repeat, made: madeAt(event) };
    if (answer?.press.kind === "key" && answer.press.code !== event.code) forget();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    const released = key;
    if (released?.code !== event.code) return;
    released.made = madeAt(event);
    view.setTimeout(() => {
      if (key === released) key = null;
    });
  };
  const onClick = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return;
    const control = event.target.closest("button, [role=button], [role=menuitem]");
    const card = control?.closest("[data-nuko-request]");
    if (card == null) return;
    if (event.detail > 0) {
      check(event, card, { kind: "pointer", x: event.clientX, y: event.clientY });
      return;
    }
    if (key === null) return;
    check(event, card, { kind: "key", code: key.code, held: key.held }, key.made);
  };
  guards.set(page, check);
  page.addEventListener("pointermove", onMove, { capture: true, passive: true });
  page.addEventListener("keydown", onKeyDown, true);
  page.addEventListener("keyup", onKeyUp, true);
  page.addEventListener("click", onClick, true);
  return () => {
    forget();
    guards.delete(page);
    page.removeEventListener("pointermove", onMove, true);
    page.removeEventListener("keydown", onKeyDown, true);
    page.removeEventListener("keyup", onKeyUp, true);
    page.removeEventListener("click", onClick, true);
  };
}
