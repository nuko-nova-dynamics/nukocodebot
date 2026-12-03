import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** How long a Bot's next turn waits for the last run's calls to finish before it starts. */
const NUKO_DRAIN_CAP_MS = 2_000;
// A streamed answer nobody read never releases its call; past this age the drain ignores it.
const STALE_CALL_MS = 10 * 60_000;

type InFlight = {
  readonly runId: RunId | null;
  readonly enteredAt: number;
  readonly done: Deferred.Deferred<void>;
};

// Provider MCP clients live for the whole session, so a call says nothing about its run but the
// run that was active when it arrived.
const calls = new Map<ThreadId, Set<InFlight>>();
// A run between its drain and its provider turn: the active run already, but its provider has not
// been asked anything, so a call that arrives now is a late one from an earlier run.
const starting = new Map<ThreadId, RunId>();

/** Whether a call stamped with `runId` arrived before that run's provider turn was sent. */
export const nukoRunNotLive = (threadId: ThreadId, runId: RunId) =>
  starting.get(threadId) === runId;

/** The provider is about to get the run's turn: calls from now on can be its own. */
export const nukoRunLive = (threadId: ThreadId, runId: RunId) =>
  Effect.sync(() => {
    if (starting.get(threadId) === runId) starting.delete(threadId);
  });

/** Marks a Bot's MCP call in flight for its run; the returned release may run more than once. */
export const nukoBeginBotCall = (threadId: ThreadId, runId: RunId | null) =>
  Effect.map(Clock.currentTimeMillis, (enteredAt) => {
    const call: InFlight = { runId, enteredAt, done: Deferred.makeUnsafe<void>() };
    const set = calls.get(threadId) ?? new Set();
    set.add(call);
    calls.set(threadId, set);
    return Effect.sync(() => {
      const current = calls.get(threadId);
      current?.delete(call);
      if (current?.size === 0) calls.delete(threadId);
    }).pipe(Effect.andThen(Deferred.succeed(call.done, undefined)), Effect.asVoid);
  });

/** Runs a Bot's MCP call as in flight for the run that was active when it arrived. */
export const nukoTrackBotCall = <A, E, R>(
  threadId: ThreadId,
  runId: RunId | null,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    nukoBeginBotCall(threadId, runId),
    () => effect,
    (release) => release,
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
  starting.set(threadId, runId);
  const now = yield* Clock.currentTimeMillis;
  const earlier = [...(calls.get(threadId) ?? [])].filter(
    (call) => call.runId !== runId && now - call.enteredAt < STALE_CALL_MS,
  );
  if (earlier.length === 0) return;
  yield* Effect.forEach(earlier, (call) => Deferred.await(call.done), { discard: true }).pipe(
    Effect.timeout(capMs),
    Effect.ignore,
  );
});
