// oxlint-disable effecttsgo/global-timers -- Taps are guarded in the client, outside an Effect runtime.
export const ANSWER_GUARD_MS = 5_000;

let awake: ReadonlySet<string> | null = null;
let ending: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function change(next: ReadonlySet<string> | null): void {
  awake = next;
  for (const listener of listeners) listener();
}

export const subscribeAnswerGuard = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function noteAnswer(request: string): void {
  clearTimeout(ending);
  ending = setTimeout(() => change(null), ANSWER_GUARD_MS);
  change(new Set([request]));
}

export function wakeRequest(request: string): void {
  if (awake !== null && !awake.has(request)) change(new Set([...awake, request]));
}

export const requestSleeps = (request: string): boolean => awake !== null && !awake.has(request);
