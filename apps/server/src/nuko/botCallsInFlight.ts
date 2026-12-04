import type { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

/** How long a Bot's next turn waits for the last run's calls to finish before it starts. */
const NUKO_DRAIN_CAP_MS = 2_000;

type InFlight = { readonly runId: RunId | null; readonly done: Deferred.Deferred<void> };

// Provider MCP clients live for the whole session, so a call says nothing about its run but when
// it arrived.
const calls = new Map<ThreadId, Set<InFlight>>();
// Each live mark takes the next number, and a call notes the latest one before it awaits anything:
// the order of the two, not when the call gets around to checking, decides its run.
let marks = 0;
const live = new Map<ThreadId, { readonly runId: RunId; readonly since: number }>();

/** When a Bot's call arrived, among the live marks. Read it before the call awaits anything. */
export const nukoCallArrival = () => marks;

/**
 * The provider has taken the run's turn, so calls from now on can be its own. Until then a call is
 * an earlier run's, even once this run is the thread's active one.
 */
export const nukoRunLive = (threadId: ThreadId, runId: RunId) =>
  Effect.sync(() => {
    if (live.get(threadId)?.runId !== runId) live.set(threadId, { runId, since: ++marks });
  });

type TakenRun = { readonly threadId: ThreadId; readonly runId: RunId; readonly runOrdinal: number };
// A provider queues a turn behind one it has not ended, as after a Stop the server settled before
// the provider did, so a Bot run whose adapter took the turn then waits here by provider thread.
const waiting = new Map<ProviderThreadId, TakenRun>();

const goLiveUnlessQueued = Effect.fn("Nuko.goLiveUnlessQueued")(function* (
  providerThreadId: ProviderThreadId,
  earlierTurnRunning: (runOrdinal: number) => Effect.Effect<boolean>,
) {
  const run = waiting.get(providerThreadId);
  if (run === undefined || (yield* earlierTurnRunning(run.runOrdinal))) return;
  if (waiting.get(providerThreadId) === run) waiting.delete(providerThreadId);
  yield* nukoRunLive(run.threadId, run.runId);
});

/**
 * The adapter has taken a Bot run's turn. It goes live now, or once its provider has ended every
 * earlier turn on the provider thread, which `earlierTurnRunning` reads.
 */
export const nukoTurnTaken = (
  providerThreadId: ProviderThreadId,
  run: TakenRun,
  earlierTurnRunning: (runOrdinal: number) => Effect.Effect<boolean>,
) =>
  Effect.sync(() => waiting.set(providerThreadId, run)).pipe(
    Effect.andThen(goLiveUnlessQueued(providerThreadId, earlierTurnRunning)),
  );

/** A provider turn ended: the run waiting behind it on its provider thread may now be live. */
export const nukoProviderTurnEnded = (
  providerThreadId: ProviderThreadId,
  runOrdinal: number,
  earlierTurnRunning: (runOrdinal: number) => Effect.Effect<boolean>,
) =>
  Effect.suspend(() => {
    if (waiting.get(providerThreadId)?.runOrdinal !== runOrdinal)
      return goLiveUnlessQueued(providerThreadId, earlierTurnRunning);
    waiting.delete(providerThreadId);
    return Effect.void;
  });

// Only the model's own turn produces these. A provider runs one turn at a time on a thread, so once
// a waiting run's own output comes, every earlier turn there is over, even one whose end the
// session never heard, as after a Force stop that detached the thread from a shared session.
const MODEL_OUTPUT = new Set([
  "assistant_message",
  "reasoning",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);

/** A turn item from the provider: a waiting run's own model output puts it live. */
export const nukoProviderOutput = (item: {
  readonly type: string;
  readonly runId?: RunId | null | undefined;
  readonly providerThreadId?: ProviderThreadId | null | undefined;
  readonly parentItemId?: string | null | undefined;
}) =>
  Effect.suspend(() => {
    if (waiting.size === 0 || item.providerThreadId == null || item.parentItemId != null)
      return Effect.void;
    const run = waiting.get(item.providerThreadId);
    if (run === undefined || run.runId !== item.runId || !MODEL_OUTPUT.has(item.type))
      return Effect.void;
    waiting.delete(item.providerThreadId);
    return nukoRunLive(run.threadId, run.runId);
  });

/** The run a call that arrived at `arrival` belongs to: the one live then, while it is the active one. */
export const nukoCallRun = (
  threadId: ThreadId,
  arrival: number,
  activeRunId: RunId | null | undefined,
) => {
  const current = live.get(threadId);
  return current !== undefined && current.since <= arrival && current.runId === activeRunId
    ? current.runId
    : null;
};

/** Marks a Bot's MCP call in flight for its run; the returned release may run more than once. */
export const nukoBeginBotCall = (threadId: ThreadId, runId: RunId | null) =>
  Effect.sync(() => {
    const call: InFlight = { runId, done: Deferred.makeUnsafe<void>() };
    const set = calls.get(threadId) ?? new Set();
    set.add(call);
    calls.set(threadId, set);
    return Effect.sync(() => {
      const current = calls.get(threadId);
      current?.delete(call);
      if (current?.size === 0) calls.delete(threadId);
    }).pipe(Effect.andThen(Deferred.succeed(call.done, undefined)), Effect.asVoid);
  });

/** Runs a Bot's MCP call as in flight for the run it arrived in. */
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
 * Keeps a call in flight until its streamed answer ends, or `limit` at most, since a body nobody
 * reads never ends. An answer that ends first stops the timer.
 */
export const nukoReleaseAfterStream = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
  release: Effect.Effect<void>,
  limit: Duration.Input,
) =>
  Effect.forkDetach(Effect.andThen(Effect.sleep(limit), release)).pipe(
    Effect.map((fallback) =>
      stream.pipe(Stream.ensuring(Effect.andThen(Fiber.interrupt(fallback), release))),
    ),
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
