import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as PeerLinks from "../peer/PeerLinks.ts";
import { isManagedBox } from "./boxes/registry.ts";

const NUKO_PEER_WAITING_RETRY_MS = 5_000;
const NUKO_PEER_IDLE_BACKOFF_INITIAL_MS = 15_000;
const NUKO_PEER_IDLE_BACKOFF_MAX_MS = 60_000;
const NUKO_PEER_DOWN_PROBE_TIMEOUT_MS = 1_000;
const NUKO_PEER_DOWN_PROBE_SLOW_TIMEOUT_MS = 3_000;
const NUKO_PEER_DOWN_PROBE_SLOW_EVERY = 4;

export const NukoPeerCoalescedProbe = Context.Reference<boolean>("nuko/peer/CoalescedProbe", {
  defaultValue: () => false,
});

export const NukoPeerIdleProbe = Context.Reference<boolean>("nuko/peer/IdleProbe", {
  defaultValue: () => false,
});

const waitingBySource = new Map<string, ReadonlySet<string>>();
const peerResetSeq = new Map<string, number>();
const peerWaitingRetryAt = new Map<string, number>();

export const getNukoPeerRetryAtMs = (environmentId: string): number | undefined =>
  peerWaitingRetryAt.get(environmentId);

export const noteNukoPeerReset = (environmentId: string): void => {
  peerResetSeq.set(environmentId, (peerResetSeq.get(environmentId) ?? 0) + 1);
};

export const getNukoPeerResetSeq = (environmentId: string): number =>
  peerResetSeq.get(environmentId) ?? 0;

export const setNukoPeerWaiting = (source: string, environmentIds: ReadonlySet<string>): void => {
  if (environmentIds.size === 0) {
    waitingBySource.delete(source);
    return;
  }
  waitingBySource.set(source, new Set(environmentIds));
};

export const clearNukoPeerWaiting = (source: string): void => {
  waitingBySource.delete(source);
};

export const hasNukoPeerWaiting = (environmentId: string): boolean => {
  for (const peers of waitingBySource.values()) {
    if (peers.has(environmentId)) return true;
  }
  return false;
};

interface UnreachableState {
  readonly failedAt: number;
  readonly failures: number;
  readonly generation: string;
  readonly error: PeerLinkError;
}

type DownFlightResult =
  | {
      readonly kind: "failed";
      readonly exit: Exit.Failure<PeerLinks.ResolvedPeerLink, PeerLinkError>;
    }
  | { readonly kind: "recovered" }
  | { readonly kind: "cancelled" };

type SettledDownFlight =
  | { readonly kind: "waited"; readonly result: DownFlightResult }
  | { readonly kind: "led"; readonly resolved: PeerLinks.ResolvedPeerLink };

interface DownResolveFlight {
  readonly generation: string;
  readonly deferred: Deferred.Deferred<DownFlightResult>;
}

export interface NukoDownPeerGate {
  readonly resolve: (
    links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation">,
    environmentId: EnvironmentId,
  ) => Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError>;
  readonly markReachable: (environmentId: EnvironmentId) => void;
}

const idleCooldownMs = (failures: number): number =>
  Math.min(
    NUKO_PEER_IDLE_BACKOFF_MAX_MS,
    NUKO_PEER_IDLE_BACKOFF_INITIAL_MS * 2 ** Math.min(4, Math.max(0, failures - 1)),
  );

const isPeerLinkError = Schema.is(PeerLinkError);
const isUnreachableError = (error: unknown): error is PeerLinkError =>
  isPeerLinkError(error) && error.reason === "unreachable";

export const makeNukoDownPeerGate = (): NukoDownPeerGate => {
  const unreachable = new Map<string, UnreachableState>();
  const inFlight = new Map<string, DownResolveFlight>();
  const lastSeenGeneration = new Map<string, string>();

  const markReachable = (environmentId: string): void => {
    unreachable.delete(environmentId);
    peerWaitingRetryAt.delete(environmentId);
  };

  const readUnreachableBlock = (
    environmentId: string,
    generation: string,
    now: number,
    isIdleProbe: boolean,
  ): PeerLinkError | undefined => {
    if (isManagedBox(environmentId)) return undefined;
    const down = unreachable.get(environmentId);
    if (down === undefined) return undefined;
    if (down.generation !== generation) {
      markReachable(environmentId);
      return undefined;
    }
    if (now < down.failedAt) return undefined;
    const waiting = !isIdleProbe || hasNukoPeerWaiting(environmentId);
    const cooldown = waiting ? NUKO_PEER_WAITING_RETRY_MS : idleCooldownMs(down.failures);
    return now - down.failedAt < cooldown ? down.error : undefined;
  };

  const resolve: NukoDownPeerGate["resolve"] = Effect.fn("Nuko.resolvePeerDownGate")(
    function* (links, environmentId) {
      const coalesced = yield* NukoPeerCoalescedProbe;
      if (!coalesced) {
        return yield* links.resolve(environmentId).pipe(
          Effect.tap(() => Effect.sync(() => markReachable(environmentId))),
          Effect.tapError((error) =>
            isUnreachableError(error)
              ? Effect.sync(() => noteNukoPeerReset(environmentId))
              : Effect.void,
          ),
        );
      }

      if (links.generation === undefined) {
        return yield* links.resolve(environmentId);
      }
      const genOpt = yield* links.generation(environmentId);
      if (Option.isNone(genOpt)) {
        if (lastSeenGeneration.delete(environmentId)) noteNukoPeerReset(environmentId);
        markReachable(environmentId);
        return yield* links.resolve(environmentId);
      }

      const generation = genOpt.value;
      const prevGen = lastSeenGeneration.get(environmentId);
      if (prevGen !== undefined && prevGen !== generation) {
        noteNukoPeerReset(environmentId);
        markReachable(environmentId);
      }
      lastSeenGeneration.set(environmentId, generation);
      const isIdleProbe = yield* NukoPeerIdleProbe;

      const recordUnreachable = (
        probeStartedAt: number,
        finishedAt: number,
        error: PeerLinkError,
      ): void => {
        noteNukoPeerReset(environmentId);
        const prev = unreachable.get(environmentId);
        const failures =
          prev !== undefined && prev.generation === generation ? prev.failures + 1 : 1;
        const probeElapsed = finishedAt - probeStartedAt;
        const failedAt =
          probeElapsed >= 0 && probeElapsed < NUKO_PEER_WAITING_RETRY_MS
            ? probeStartedAt
            : finishedAt;
        unreachable.set(environmentId, {
          failedAt,
          failures,
          generation,
          error,
        });
        peerWaitingRetryAt.set(environmentId, failedAt + NUKO_PEER_WAITING_RETRY_MS);
      };

      for (;;) {
        const now = yield* Clock.currentTimeMillis;
        const blocked = readUnreachableBlock(environmentId, generation, now, isIdleProbe);
        if (blocked !== undefined) {
          return yield* blocked;
        }

        const downBefore = isManagedBox(environmentId) ? undefined : unreachable.get(environmentId);
        if (downBefore === undefined || downBefore.generation !== generation) {
          return yield* links.resolve(environmentId).pipe(
            Effect.tap(() => Effect.sync(() => markReachable(environmentId))),
            Effect.tapError((error) =>
              Effect.gen(function* () {
                if (isUnreachableError(error) && !isManagedBox(environmentId)) {
                  const finishedAt = yield* Clock.currentTimeMillis;
                  recordUnreachable(now, finishedAt, error);
                } else {
                  markReachable(environmentId);
                }
              }),
            ),
          );
        }

        const settled: SettledDownFlight = yield* Effect.uninterruptibleMask<
          SettledDownFlight,
          PeerLinkError,
          never
        >((restore) => {
          const existing = inFlight.get(environmentId);
          if (existing !== undefined && existing.generation === generation) {
            return restore(Deferred.await(existing.deferred)).pipe(
              Effect.map((result): SettledDownFlight => ({ kind: "waited", result })),
            );
          }

          const probeStartedAt = now;
          const flight: DownResolveFlight = {
            generation,
            deferred: Deferred.makeUnsafe<DownFlightResult>(),
          };
          inFlight.set(environmentId, flight);

          const waiting = !isIdleProbe || hasNukoPeerWaiting(environmentId);
          const timeoutMs =
            waiting && (downBefore.failures + 1) % NUKO_PEER_DOWN_PROBE_SLOW_EVERY === 0
              ? NUKO_PEER_DOWN_PROBE_SLOW_TIMEOUT_MS
              : NUKO_PEER_DOWN_PROBE_TIMEOUT_MS;
          const probeEffect: Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError> = links
            .resolve(environmentId)
            .pipe(
              Effect.timeoutOption(Duration.millis(timeoutMs)),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(downBefore.error),
                  onSome: Effect.succeed,
                }),
              ),
            );

          return restore(probeEffect).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                if (inFlight.get(environmentId) === flight) inFlight.delete(environmentId);
                if (Exit.isSuccess(exit)) {
                  markReachable(environmentId);
                  yield* Deferred.succeed(flight.deferred, { kind: "recovered" });
                  return;
                }
                if (exit.cause.reasons.every((reason) => reason._tag === "Interrupt")) {
                  yield* Deferred.succeed(flight.deferred, { kind: "cancelled" });
                  return;
                }
                const finishedAt = yield* Clock.currentTimeMillis;
                const failReason = exit.cause.reasons.find((reason) => reason._tag === "Fail");
                const err = failReason?._tag === "Fail" ? failReason.error : undefined;
                if (isUnreachableError(err) && !isManagedBox(environmentId)) {
                  recordUnreachable(probeStartedAt, finishedAt, err);
                } else {
                  markReachable(environmentId);
                }
                yield* Deferred.succeed(flight.deferred, { kind: "failed", exit });
              }),
            ),
            Effect.map((resolved): SettledDownFlight => ({ kind: "led", resolved })),
          );
        });

        if (settled.kind === "led") {
          return settled.resolved;
        }
        if (settled.result.kind === "cancelled" || settled.result.kind === "recovered") {
          continue;
        }
        return yield* Effect.failCause(settled.result.exit.cause);
      }
    },
  );

  return { resolve, markReachable };
};
