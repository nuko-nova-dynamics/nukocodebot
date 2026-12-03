import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** How long a Bot's next turn waits for the last run's calls to finish before it starts. */
const NUKO_DRAIN_CAP_MS = 2_000;

type InFlight = { readonly runId: RunId | null; readonly done: Deferred.Deferred<void> };

// Provider MCP clients live for the whole session, so a call says nothing about its run but the
// run that was active when it arrived.
const calls = new Map<ThreadId, Set<InFlight>>();

/** Runs a Bot's MCP call as in flight for the run that was active when it arrived. */
export const nukoTrackBotCall = <A, E, R>(
  threadId: ThreadId,
  runId: RunId | null,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const call: InFlight = { runId, done: Deferred.makeUnsafe<void>() };
      const set = calls.get(threadId) ?? new Set();
      set.add(call);
      calls.set(threadId, set);
      return call;
    }),
    () => effect,
    (call) =>
      Effect.sync(() => {
        const set = calls.get(threadId);
        set?.delete(call);
        if (set?.size === 0) calls.delete(threadId);
      }).pipe(Effect.andThen(Deferred.succeed(call.done, undefined))),
  );

/**
 * Before a Bot's run starts, waits up to the cap for calls an earlier run started. One still in
 * flight after it straddles the turn change, so its attestation fails.
 */
export const nukoDrainBotCalls = Effect.fn("Nuko.drainBotCalls")(function* (
  threadId: ThreadId,
  runId: RunId,
  capMs = NUKO_DRAIN_CAP_MS,
) {
  const earlier = [...(calls.get(threadId) ?? [])].filter((call) => call.runId !== runId);
  if (earlier.length === 0) return;
  yield* Effect.forEach(earlier, (call) => Deferred.await(call.done), { discard: true }).pipe(
    Effect.timeout(capMs),
    Effect.ignore,
  );
});
