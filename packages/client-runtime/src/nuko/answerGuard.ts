// oxlint-disable effecttsgo/global-timers -- Taps are guarded in the client, outside an Effect runtime.
export const ANSWER_GUARD_MS = 5_000;
export const ANSWER_WAKE_MS = 500;
export const ANSWER_GUARD_MAX_MS = 60_000;

interface Guard {
  readonly answered: string;
  readonly awake: ReadonlySet<string>;
}

let guard: Guard | null = null;
let ending: ReturnType<typeof setTimeout> | undefined;
const waking = new Map<string, ReturnType<typeof setTimeout>>();
const shown = new Map<string, number>();
const listeners = new Set<() => void>();

function change(next: Guard | null): void {
  guard = next;
  for (const listener of listeners) listener();
}

function endIn(ms: number): void {
  clearTimeout(ending);
  ending = setTimeout(() => (waking.size === 0 ? change(null) : endIn(ANSWER_WAKE_MS)), ms);
}

export const subscribeAnswerGuard = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const requestSleeps = (request: string): boolean =>
  guard !== null && !guard.awake.has(request);

export function showRequest(request: string): () => void {
  shown.set(request, (shown.get(request) ?? 0) + 1);
  return () => {
    const left = (shown.get(request) ?? 1) - 1;
    if (left > 0) return void shown.set(request, left);
    shown.delete(request);
    if (guard?.answered === request) endIn(ANSWER_GUARD_MS);
  };
}

export function noteAnswer(request: string, accepted: Promise<boolean>): void {
  for (const timer of waking.values()) clearTimeout(timer);
  waking.clear();
  change({ answered: request, awake: new Set([request]) });
  endIn(ANSWER_GUARD_MAX_MS);
  const settle = (went: boolean) => {
    if (guard?.answered === request && !(went && shown.has(request))) endIn(ANSWER_GUARD_MS);
  };
  void accepted.then(settle, () => settle(false));
}

export function tapRequest(request: string): boolean {
  if (!requestSleeps(request)) return true;
  if (!waking.has(request))
    waking.set(
      request,
      setTimeout(() => {
        waking.delete(request);
        if (guard !== null) change({ ...guard, awake: new Set([...guard.awake, request]) });
      }, ANSWER_WAKE_MS),
    );
  return false;
}

export function resetAnswerGuardForTests(): void {
  clearTimeout(ending);
  for (const timer of waking.values()) clearTimeout(timer);
  waking.clear();
  shown.clear();
  change(null);
}
