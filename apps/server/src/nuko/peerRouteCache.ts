import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as PeerLinks from "../peer/PeerLinks.ts";
import { isManagedBox } from "./boxes/registry.ts";

export const NUKO_PEER_ROUTE_CACHE_TTL_MS = 30_000;
const NUKO_PEER_WAITING_RETRY_MS = 5_000;
const NUKO_PEER_IDLE_BACKOFF_INITIAL_MS = 15_000;
const NUKO_PEER_IDLE_BACKOFF_MAX_MS = 60_000;
const NUKO_PEER_DOWN_PROBE_TIMEOUT_MS = 1_000;
const NUKO_PEER_DOWN_PROBE_SLOW_TIMEOUT_MS = 3_000;
const NUKO_PEER_DOWN_PROBE_SLOW_EVERY = 4;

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

const IDEMPOTENT_READ_TOOLS = new Set<string>([
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_search",
  "t3_project_list",
  "t3_project_read",
  "t3_environment_read",
  "t3_environment_links",
  "t3_worktree_list",
  "t3_theme_read",
  "t3_mcp_servers_read",
]);

export const nukoIsIdempotentPeerRead = (tool: string, args: Record<string, unknown>): boolean => {
  if (IDEMPOTENT_READ_TOOLS.has(tool)) return true;
  if (tool === "t3_pending_request") return args.action === "read";
  if (tool === "t3_bot_linked_shared_ask") return args.action === "read";
  return false;
};

interface CachedRoute {
  readonly resolved: PeerLinks.ResolvedPeerLink;
  readonly generation: string;
  readonly cachedAt: number;
  readonly expiresAtMs: number;
}

interface UnreachableState {
  readonly failedAt: number;
  readonly failures: number;
  readonly generation: string;
  readonly error: PeerLinkError;
}

type FlightResult =
  | { readonly kind: "done"; readonly exit: Exit.Exit<PeerLinks.ResolvedPeerLink, PeerLinkError> }
  | { readonly kind: "cancelled" };

type SettledFlight =
  | { readonly kind: "waited"; readonly result: FlightResult }
  | { readonly kind: "led"; readonly resolved: PeerLinks.ResolvedPeerLink };

interface ResolveFlight {
  readonly generation: string;
  readonly bypassCache: boolean;
  readonly deferred: Deferred.Deferred<FlightResult>;
}

export interface NukoPeerRouteCache {
  readonly resolve: (
    links: Pick<PeerLinks.PeerLinks["Service"], "resolve" | "generation">,
    environmentId: EnvironmentId,
    options?: { readonly bypassCache?: boolean },
  ) => Effect.Effect<
    { readonly resolved: PeerLinks.ResolvedPeerLink; readonly fromCache: boolean },
    PeerLinkError
  >;
  readonly invalidate: (environmentId: EnvironmentId) => void;
}

const idleCooldownMs = (failures: number): number =>
  Math.min(
    NUKO_PEER_IDLE_BACKOFF_MAX_MS,
    NUKO_PEER_IDLE_BACKOFF_INITIAL_MS * 2 ** Math.min(4, Math.max(0, failures - 1)),
  );

const isPeerLinkError = Schema.is(PeerLinkError);
const isUnreachableError = (error: unknown): error is PeerLinkError =>
  isPeerLinkError(error) && error.reason === "unreachable";

export const makeNukoPeerRouteCache = (): NukoPeerRouteCache => {
  const routes = new Map<string, CachedRoute>();
  const unreachable = new Map<string, UnreachableState>();
  const inFlight = new Map<string, ResolveFlight>();
  const invalidationEpochs = new Map<string, number>();
  const lastSeenGeneration = new Map<string, string>();

  const currentEpoch = (environmentId: string): number =>
    invalidationEpochs.get(environmentId) ?? 0;

  const invalidate = (environmentId: EnvironmentId): void => {
    invalidationEpochs.set(environmentId, currentEpoch(environmentId) + 1);
    routes.delete(environmentId);
  };

  const readFreshRoute = (
    environmentId: string,
    generation: string,
    now: number,
  ): PeerLinks.ResolvedPeerLink | undefined => {
    const cached = routes.get(environmentId);
    if (cached === undefined) return undefined;
    if (
      cached.generation !== generation ||
      now < cached.cachedAt ||
      now - cached.cachedAt >= NUKO_PEER_ROUTE_CACHE_TTL_MS ||
      now >= cached.expiresAtMs
    ) {
      routes.delete(environmentId);
      return undefined;
    }
    return cached.resolved;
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
      unreachable.delete(environmentId);
      peerWaitingRetryAt.delete(environmentId);
      return undefined;
    }
    if (now < down.failedAt) return undefined;
    const waiting = !isIdleProbe || hasNukoPeerWaiting(environmentId);
    const cooldown = waiting ? NUKO_PEER_WAITING_RETRY_MS : idleCooldownMs(down.failures);
    return now - down.failedAt < cooldown ? down.error : undefined;
  };

  const resolve: NukoPeerRouteCache["resolve"] = Effect.fn("Nuko.resolvePeerRoute")(
    function* (links, environmentId, options) {
      const bypassCache = options?.bypassCache === true;
      if (links.generation === undefined) {
        const resolved = yield* links.resolve(environmentId);
        return { resolved, fromCache: false };
      }
      const genOpt = yield* links.generation(environmentId);
      if (Option.isNone(genOpt)) {
        if (lastSeenGeneration.delete(environmentId)) noteNukoPeerReset(environmentId);
        invalidate(environmentId);
        unreachable.delete(environmentId);
        peerWaitingRetryAt.delete(environmentId);
        const resolved = yield* links.resolve(environmentId);
        return { resolved, fromCache: false };
      }
      const generation = genOpt.value;
      const prevGen = lastSeenGeneration.get(environmentId);
      if (prevGen !== undefined && prevGen !== generation) {
        noteNukoPeerReset(environmentId);
      }
      lastSeenGeneration.set(environmentId, generation);
      const isIdleProbe = yield* NukoPeerIdleProbe;

      for (;;) {
        const now = yield* Clock.currentTimeMillis;
        if (!bypassCache) {
          const cached = readFreshRoute(environmentId, generation, now);
          if (cached !== undefined) {
            return { resolved: cached, fromCache: true };
          }
          const blocked = readUnreachableBlock(environmentId, generation, now, isIdleProbe);
          if (blocked !== undefined) {
            return yield* blocked;
          }
        }

        const settled: SettledFlight = yield* Effect.uninterruptibleMask<
          SettledFlight,
          PeerLinkError,
          never
        >((restore) => {
          const existing = inFlight.get(environmentId);
          if (
            existing !== undefined &&
            existing.generation === generation &&
            (!bypassCache || existing.bypassCache)
          ) {
            return restore(Deferred.await(existing.deferred)).pipe(
              Effect.map((result): SettledFlight => ({ kind: "waited", result })),
            );
          }

          const startEpoch = currentEpoch(environmentId);
          const probeStartedAt = now;
          const flight: ResolveFlight = {
            generation,
            bypassCache,
            deferred: Deferred.makeUnsafe<FlightResult>(),
          };
          inFlight.set(environmentId, flight);

          const downBefore = isManagedBox(environmentId)
            ? undefined
            : unreachable.get(environmentId);
          const probeEffect: Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError> =
            downBefore !== undefined && downBefore.generation === generation
              ? (() => {
                  const waiting = !isIdleProbe || hasNukoPeerWaiting(environmentId);
                  const timeoutMs =
                    waiting && (downBefore.failures + 1) % NUKO_PEER_DOWN_PROBE_SLOW_EVERY === 0
                      ? NUKO_PEER_DOWN_PROBE_SLOW_TIMEOUT_MS
                      : NUKO_PEER_DOWN_PROBE_TIMEOUT_MS;
                  return links.resolve(environmentId).pipe(
                    Effect.timeoutOption(Duration.millis(timeoutMs)),
                    Effect.flatMap(
                      Option.match({
                        onNone: () => Effect.fail(downBefore.error),
                        onSome: Effect.succeed,
                      }),
                    ),
                  );
                })()
              : links.resolve(environmentId);

          return restore(probeEffect).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                const stillCurrent = inFlight.get(environmentId) === flight;
                if (stillCurrent) inFlight.delete(environmentId);
                if (Exit.isSuccess(exit)) {
                  const finishedAt = yield* Clock.currentTimeMillis;
                  unreachable.delete(environmentId);
                  peerWaitingRetryAt.delete(environmentId);
                  if (stillCurrent && currentEpoch(environmentId) === startEpoch) {
                    routes.set(environmentId, {
                      resolved: exit.value,
                      generation,
                      cachedAt: finishedAt,
                      expiresAtMs: DateTime.toEpochMillis(exit.value.link.expiresAt),
                    });
                  }
                  yield* Deferred.succeed(flight.deferred, { kind: "done", exit });
                  return;
                }
                if (exit.cause.reasons.every((reason) => reason._tag === "Interrupt")) {
                  yield* Deferred.succeed(flight.deferred, { kind: "cancelled" });
                  return;
                }
                const finishedAt = yield* Clock.currentTimeMillis;
                const failReason = exit.cause.reasons.find((reason) => reason._tag === "Fail");
                const err = failReason?._tag === "Fail" ? failReason.error : undefined;
                routes.delete(environmentId);
                if (isUnreachableError(err) && !isManagedBox(environmentId)) {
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
                    error: err,
                  });
                  peerWaitingRetryAt.set(environmentId, failedAt + NUKO_PEER_WAITING_RETRY_MS);
                } else {
                  unreachable.delete(environmentId);
                  peerWaitingRetryAt.delete(environmentId);
                }
                yield* Deferred.succeed(flight.deferred, { kind: "done", exit });
              }),
            ),
            Effect.map((resolved): SettledFlight => ({ kind: "led", resolved })),
          );
        });

        if (settled.kind === "led") {
          return { resolved: settled.resolved, fromCache: false };
        }
        if (settled.result.kind === "cancelled") {
          continue;
        }
        if (Exit.isSuccess(settled.result.exit)) {
          return { resolved: settled.result.exit.value, fromCache: false };
        }
        return yield* Effect.failCause(settled.result.exit.cause);
      }
    },
  );

  return { resolve, invalidate };
};
