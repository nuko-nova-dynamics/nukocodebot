import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  type ManagedBoxEntry,
  managedBoxEntry,
  noteBoxUse,
  setManagedBoxChangeListener,
} from "./registry.ts";

/** Set on the owner's own reads of a box, which must not count as use of it. */
export const BoxReaderCall = Context.Reference<boolean>("nuko/boxes/BoxReaderCall", {
  defaultValue: () => false,
});

const BoxCallSentFlag = Context.Reference<{ sent: boolean } | undefined>(
  "nuko/boxes/BoxCallSentFlag",
  { defaultValue: () => undefined },
);

export const nukoMarkBoxCallSent: Effect.Effect<void> = Effect.map(BoxCallSentFlag, (flag) => {
  if (flag !== undefined) flag.sent = true;
});

/** How long a call waits for a paused box to resume (instabox says up to 45 s). */
const BOX_WAKE_BUDGET_MS = 60_000;
const BOX_AWAKE_TTL_MS = 30_000;
const DEFAULT_RETRY_MS = 2_000;
const PROBE_TIMEOUT_MS = 25_000;

type WakeStatus = "not-a-box" | "awake" | "still-asleep";
type FlightOutcome = WakeStatus | "cancelled";

interface AwakeEntry {
  readonly entry: ManagedBoxEntry;
  readonly at: number;
  readonly until: number;
}

interface WakeFlight {
  readonly entry: ManagedBoxEntry;
  readonly deferred: Deferred.Deferred<FlightOutcome>;
}

const awakeCache = new Map<string, AwakeEntry>();
const inFlight = new Map<string, WakeFlight>();

const clearBoxWakeState = (environmentId?: string) => {
  if (environmentId === undefined) {
    awakeCache.clear();
    inFlight.clear();
    return;
  }
  awakeCache.delete(environmentId);
  inFlight.delete(environmentId);
};

setManagedBoxChangeListener(clearBoxWakeState);

const hasFreshAwakeCache = (environmentId: string, entry: ManagedBoxEntry, now: number) => {
  const cached = awakeCache.get(environmentId);
  return cached !== undefined && cached.entry === entry && now >= cached.at && now < cached.until;
};

const noteBoxAwake = (
  environmentId: string,
  expected: ManagedBoxEntry | undefined,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (expected === undefined || managedBoxEntry(environmentId) !== expected) return Effect.void;
    return Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        if (managedBoxEntry(environmentId) !== expected) return;
        awakeCache.set(environmentId, {
          entry: expected,
          at: now,
          until: now + BOX_AWAKE_TTL_MS,
        });
      }),
    );
  });

export const nukoInvalidateBoxAwake = (environmentId: string): void => {
  awakeCache.delete(environmentId);
};

/** `Retry-After` in seconds, bounded to 1 to 15 s; instabox sends it with its 503 while resuming. */
export const retryAfterMs = (header: string | undefined) => {
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(15_000, Math.max(1_000, seconds * 1_000))
    : DEFAULT_RETRY_MS;
};

const probeUntilAwake = Effect.fnUntraced(function* (
  httpClient: HttpClient.HttpClient,
  environmentId: string,
  entry: ManagedBoxEntry,
  started: number,
): Effect.fn.Return<WakeStatus> {
  for (;;) {
    if (managedBoxEntry(environmentId) !== entry) return "not-a-box" as const;
    // Never past the budget, however late in it the probe starts.
    const left = BOX_WAKE_BUDGET_MS - ((yield* Clock.currentTimeMillis) - started);
    if (left <= 0) return "still-asleep" as const;
    const answer = yield* httpClient
      .execute(HttpClientRequest.get(`${entry.url}/.well-known/t3/environment`))
      .pipe(
        Effect.timeout(Duration.millis(Math.min(PROBE_TIMEOUT_MS, left))),
        Effect.map((response) => ({
          status: response.status,
          retryAfter: response.headers["retry-after"],
        })),
        Effect.orElseSucceed(() => ({ status: 0, retryAfter: undefined })),
      );
    if (answer.status !== 0 && answer.status !== 502 && answer.status !== 503) {
      return "awake" as const;
    }
    if (managedBoxEntry(environmentId) === entry) awakeCache.delete(environmentId);
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    const delay = retryAfterMs(answer.retryAfter);
    if (elapsed + delay >= BOX_WAKE_BUDGET_MS) return "still-asleep" as const;
    yield* Effect.sleep(Duration.millis(delay));
  }
});

const isExpectedEntry = (
  entry: ManagedBoxEntry | undefined,
  expected?: ManagedBoxEntry,
): entry is ManagedBoxEntry =>
  entry !== undefined && (expected === undefined || entry === expected);

const wakeBoxInternal = Effect.fn("Nuko.wakeBox")(function* (
  httpClient: HttpClient.HttpClient,
  environmentId: string,
  force: boolean,
  expectedEntry?: ManagedBoxEntry,
) {
  const entry = managedBoxEntry(environmentId);
  if (!isExpectedEntry(entry, expectedEntry)) {
    return { status: "not-a-box" as const, fromCache: false };
  }
  const started = yield* Clock.currentTimeMillis;
  if (!(yield* BoxReaderCall)) noteBoxUse(environmentId, started);
  if (force) {
    if (managedBoxEntry(environmentId) === entry) awakeCache.delete(environmentId);
  } else if (hasFreshAwakeCache(environmentId, entry, started)) {
    return { status: "awake" as const, fromCache: true };
  }

  for (;;) {
    const currentEntry = managedBoxEntry(environmentId);
    if (!isExpectedEntry(currentEntry, expectedEntry)) {
      return { status: "not-a-box" as const, fromCache: false };
    }
    const now = yield* Clock.currentTimeMillis;
    if (!force && hasFreshAwakeCache(environmentId, currentEntry, now)) {
      return { status: "awake" as const, fromCache: false };
    }
    const status = yield* Effect.uninterruptibleMask((restore) => {
      const liveEntry = managedBoxEntry(environmentId);
      if (!isExpectedEntry(liveEntry, expectedEntry)) {
        return Effect.succeed("not-a-box" as const);
      }
      const existing = inFlight.get(environmentId);
      if (existing !== undefined && existing.entry === liveEntry) {
        return restore(Deferred.await(existing.deferred));
      }
      const flight: WakeFlight = {
        entry: liveEntry,
        deferred: Deferred.makeUnsafe<FlightOutcome>(),
      };
      inFlight.set(environmentId, flight);
      return restore(probeUntilAwake(httpClient, environmentId, liveEntry, started)).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const stillCurrent = inFlight.get(environmentId) === flight;
            if (stillCurrent) inFlight.delete(environmentId);
            if (Exit.isSuccess(exit)) {
              if (
                exit.value === "awake" &&
                stillCurrent &&
                managedBoxEntry(environmentId) === liveEntry
              ) {
                const finishedAt = yield* Clock.currentTimeMillis;
                awakeCache.set(environmentId, {
                  entry: liveEntry,
                  at: finishedAt,
                  until: finishedAt + BOX_AWAKE_TTL_MS,
                });
              }
              yield* Deferred.succeed(flight.deferred, exit.value);
            } else {
              yield* Deferred.succeed(flight.deferred, "cancelled");
            }
          }),
        ),
      );
    });
    if (status !== "cancelled") return { status, fromCache: false };
    if ((yield* Clock.currentTimeMillis) - started >= BOX_WAKE_BUDGET_MS) {
      return { status: "still-asleep" as const, fromCache: false };
    }
  }
});

/**
 * Before a call to a Nuko box, ensures it is awake using a 30 s awake cache and single-flight
 * probes to its public address, retrying 502 and 503 (with `Retry-After`) for up to a minute:
 * that request resumes a paused box, and retrying a read never repeats a tool call. Never fails;
 * a box still asleep lets the call report it unreachable.
 */
export const nukoWakeBox = (
  httpClient: HttpClient.HttpClient,
  environmentId: string,
  options?: { readonly force?: boolean },
): Effect.Effect<WakeStatus> =>
  wakeBoxInternal(httpClient, environmentId, options?.force === true).pipe(
    Effect.map((result) => result.status),
  );

export const nukoWithBoxWake = Effect.fnUntraced(function* <A, E, R>(
  httpClient: HttpClient.HttpClient,
  environmentId: string,
  options: {
    readonly canRetryPreSend: (error: NoInfer<E>) => boolean;
    readonly shouldInvalidate: (error: NoInfer<E>) => boolean;
  },
  call: Effect.Effect<A, E, R>,
) {
  const firstWake = yield* wakeBoxInternal(httpClient, environmentId, false);
  const runAttempt = () => {
    const flag = { sent: false };
    const captured = managedBoxEntry(environmentId);
    const attempt = call.pipe(
      Effect.provideService(BoxCallSentFlag, flag),
      Effect.tap(() => noteBoxAwake(environmentId, captured)),
      Effect.tapError((error) =>
        options.shouldInvalidate(error) && managedBoxEntry(environmentId) === captured
          ? Effect.sync(() => nukoInvalidateBoxAwake(environmentId))
          : Effect.void,
      ),
    );
    return { attempt, captured, wasSent: () => flag.sent };
  };
  const first = runAttempt();
  if (!firstWake.fromCache || first.captured === undefined) return yield* first.attempt;
  return yield* first.attempt.pipe(
    Effect.catchIf(
      (error) =>
        !first.wasSent() &&
        managedBoxEntry(environmentId) === first.captured &&
        options.canRetryPreSend(error),
      (error) =>
        Effect.gen(function* () {
          const woken = yield* wakeBoxInternal(httpClient, environmentId, true, first.captured);
          if (woken.status !== "awake" || managedBoxEntry(environmentId) !== first.captured) {
            return yield* Effect.fail(error);
          }
          return yield* runAttempt().attempt;
        }),
    ),
  );
});
