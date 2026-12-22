// oxlint-disable effecttsgo/global-timers -- Taps are guarded in the client, outside an Effect runtime.
export const ANSWER_GUARD_MS = 5_000;
export const ANSWER_WAKE_MS = 500;
export const ANSWER_GUARD_MAX_MS = 60_000;

let awake: ReadonlySet<string> | null = null;
let ending: ReturnType<typeof setTimeout> | undefined;
const outstanding = new Map<string, ReturnType<typeof setTimeout>>();
const sending = new Map<string, ReturnType<typeof setTimeout>>();
const waking = new Map<string, ReturnType<typeof setTimeout>>();
const shown = new Map<string, number>();
const listeners = new Set<() => void>();

function change(next: ReadonlySet<string> | null): void {
  awake = next;
  for (const listener of listeners) listener();
}

function endIn(ms: number): void {
  clearTimeout(ending);
  ending = setTimeout(() => (waking.size === 0 ? change(null) : endIn(ANSWER_WAKE_MS)), ms);
}

function finish(request: string): void {
  clearTimeout(outstanding.get(request));
  if (outstanding.delete(request) && outstanding.size === 0) endIn(ANSWER_GUARD_MS);
}

export const subscribeAnswerGuard = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const requestSleeps = (request: string): boolean => awake !== null && !awake.has(request);

export function showRequest(request: string): () => void {
  shown.set(request, (shown.get(request) ?? 0) + 1);
  return () => {
    const left = (shown.get(request) ?? 1) - 1;
    if (left > 0) return void shown.set(request, left);
    shown.delete(request);
    finish(request);
  };
}

export function noteAnswer(request: string, accepted: Promise<boolean>): void {
  for (const timer of waking.values()) clearTimeout(timer);
  waking.clear();
  clearTimeout(ending);
  clearTimeout(outstanding.get(request));
  const limit = setTimeout(() => {
    sending.delete(request);
    finish(request);
  }, ANSWER_GUARD_MAX_MS);
  outstanding.set(request, limit);
  sending.set(request, limit);
  change(new Set(outstanding.keys()));
  const settle = (went: boolean) => {
    if (sending.get(request) === limit) sending.delete(request);
    if (outstanding.get(request) === limit && !(went && shown.has(request))) finish(request);
  };
  void accepted.then(settle, () => settle(false));
}

export function tapRequest(request: string): boolean {
  if (sending.has(request)) return false;
  if (!requestSleeps(request)) return true;
  if (!waking.has(request))
    waking.set(
      request,
      setTimeout(() => {
        waking.delete(request);
        if (awake !== null) change(new Set([...awake, request]));
      }, ANSWER_WAKE_MS),
    );
  return false;
}

export function resetAnswerGuardForTests(): void {
  clearTimeout(ending);
  for (const timer of [...waking.values(), ...outstanding.values()]) clearTimeout(timer);
  waking.clear();
  outstanding.clear();
  sending.clear();
  shown.clear();
  change(null);
}
