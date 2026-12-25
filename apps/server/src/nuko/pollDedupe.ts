import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";

export interface LruCache<K, V> {
  readonly get: (key: K) => V | undefined;
  readonly set: (key: K, value: V) => void;
  readonly delete: (key: K) => void;
  readonly size: () => number;
}

export const createLruCache = <K, V>(maxEntries: number): LruCache<K, V> => {
  const entries = new Map<K, V>();
  return {
    get: (key) => {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set: (key, value) => {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    delete: (key) => {
      entries.delete(key);
    },
    size: () => entries.size,
  };
};

export interface BackoffState {
  readonly failures: number;
  readonly lastFailedAtMs: number;
  readonly nextAllowedAtMs: number;
  readonly lastError: string;
}

export interface PollBackoff {
  readonly active: (key: string, nowMs: number) => BackoffState | undefined;
  readonly recordFailure: (key: string, nowMs: number, error: string) => BackoffState;
  readonly clear: (key: string) => void;
}

export const createPollBackoff = (options: {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxEntries?: number;
}): PollBackoff => {
  const states = createLruCache<string, BackoffState>(options.maxEntries ?? 256);
  return {
    active: (key, nowMs) => {
      const state = states.get(key);
      if (state === undefined || nowMs >= state.nextAllowedAtMs) return undefined;
      return state;
    },
    recordFailure: (key, nowMs, error) => {
      const previous = states.get(key);
      const failures = (previous?.failures ?? 0) + 1;
      const delayMs = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (failures - 1));
      const next: BackoffState = {
        failures,
        lastFailedAtMs: nowMs,
        nextAllowedAtMs: nowMs + delayMs,
        lastError: error,
      };
      states.set(key, next);
      return next;
    },
    clear: (key) => {
      states.delete(key);
    },
  };
};

export interface SweepDedupe {
  readonly run: <A, E>(
    key: string,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E, Scope.Scope>;
  readonly peek: <A>(key: string) => A | undefined;
}

export const createSweepDedupe = (): SweepDedupe => {
  const inFlight = new Map<string, Deferred.Deferred<unknown, unknown>>();
  const completed = new Map<string, Exit.Exit<unknown, unknown>>();

  const run = <A, E>(key: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E, Scope.Scope> =>
    Effect.suspend(() => {
      const done = completed.get(key) as Exit.Exit<A, E> | undefined;
      if (done !== undefined) {
        return Exit.isSuccess(done) ? Effect.succeed(done.value) : Effect.failCause(done.cause);
      }
      const pending = inFlight.get(key) as Deferred.Deferred<A, E> | undefined;
      if (pending !== undefined) {
        return Deferred.await(pending);
      }
      const deferred = Deferred.makeUnsafe<A, E>();
      inFlight.set(key, deferred as Deferred.Deferred<unknown, unknown>);
      return Effect.uninterruptibleMask((restore) =>
        effect.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              inFlight.delete(key);
              if (Exit.isSuccess(exit) || !Cause.hasInterrupts(exit.cause)) {
                completed.set(key, exit as Exit.Exit<unknown, unknown>);
              }
            }).pipe(Effect.andThen(Deferred.done(deferred, exit))),
          ),
          Effect.forkScoped({ startImmediately: true }),
          Effect.onError((cause) =>
            Effect.sync(() => {
              inFlight.delete(key);
            }).pipe(Effect.andThen(Deferred.done(deferred, Exit.failCause(cause)))),
          ),
          Effect.andThen(restore(Deferred.await(deferred))),
        ),
      );
    });

  return {
    run,
    peek: <A>(key: string): A | undefined => {
      const done = completed.get(key);
      return done !== undefined && Exit.isSuccess(done) ? (done.value as A) : undefined;
    },
  };
};

export interface IncludedHttpOutput {
  readonly included: boolean;
  readonly status: number;
  readonly etag: string | null;
  readonly body: string;
}

const HTTP_STATUS_LINE = /^HTTP\/[\d.]+\s+(\d{3})\b/u;
const HEADER_BODY_SPLIT = /\r?\n\r?\n/u;
const ETAG_HEADER = /^etag:\s*(.+)$/iu;

export const parseIncludedHttpStdout = (stdout: string): IncludedHttpOutput => {
  let rest = stdout;
  let statusMatch = HTTP_STATUS_LINE.exec(rest);
  if (statusMatch === null) {
    return { included: false, status: 200, etag: null, body: stdout };
  }
  while (true) {
    const status = Number(statusMatch[1]);
    const split = HEADER_BODY_SPLIT.exec(rest);
    const headerBlock = split === null ? rest : rest.slice(0, split.index);
    const body = split === null ? "" : rest.slice(split.index + split[0].length);
    if (status >= 100 && status < 200 && split !== null) {
      const nextMatch = HTTP_STATUS_LINE.exec(body);
      if (nextMatch !== null) {
        rest = body;
        statusMatch = nextMatch;
        continue;
      }
    }
    let etag: string | null = null;
    for (const line of headerBlock.split(/\r?\n/u).slice(1)) {
      const match = ETAG_HEADER.exec(line);
      if (match !== null) {
        const value = match[1]!.trim();
        etag = value === "" ? null : value;
      }
    }
    return { included: true, status, etag, body };
  }
};

export const normalizePrUrl = (url: string): string => url.trim().replace(/\/+$/u, "");
