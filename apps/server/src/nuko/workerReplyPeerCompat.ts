import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
const refusesReplyCursor = (failure: OrchestratorMcpFailure) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_read': Unknown arguments? (?:"[^"]+", )*"nukoWatchAfter"(?:, "[^"]+")*\. Accepted arguments: /u.test(
    failure.message,
  );

const RETRY_CURSOR_MS = 60 * 60_000;

type ReadWithCursor = <A>(
  peer: EnvironmentId,
  read: (withCursor: boolean) => Effect.Effect<A, OrchestratorMcpFailure>,
) => Effect.Effect<A, OrchestratorMcpFailure>;

export const makeWorkerReplyCursor = (): ReadWithCursor => {
  const peers = new Map<
    EnvironmentId,
    {
      probe: Semaphore.Semaphore;
      retryAt: number | undefined;
    }
  >();
  return Effect.fnUntraced(function* <A>(
    peer: EnvironmentId,
    read: (withCursor: boolean) => Effect.Effect<A, OrchestratorMcpFailure>,
  ) {
    const state = peers.get(peer) ?? { probe: Semaphore.makeUnsafe(1), retryAt: undefined };
    peers.set(peer, state);
    const withCursor = Effect.suspend(() => read(true)).pipe(
      Effect.catchIf(refusesReplyCursor, () =>
        Effect.gen(function* () {
          state.retryAt = (yield* Clock.currentTimeMillis) + RETRY_CURSOR_MS;
          return yield* read(false);
        }),
      ),
    );
    if (state.retryAt === 0) return yield* withCursor;
    const now = yield* Clock.currentTimeMillis;
    if (state.retryAt !== undefined && now < state.retryAt) return yield* read(false);
    return yield* state.probe.withPermits(1)(
      Effect.gen(function* () {
        const before = state.retryAt;
        if (before !== undefined && before !== 0 && now < before) return yield* read(false);
        const result = yield* withCursor;
        if (state.retryAt === before) state.retryAt = 0;
        return result;
      }),
    );
  });
};
