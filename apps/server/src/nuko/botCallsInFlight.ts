import type { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";

/** How long a Bot's next turn waits for the last run's calls to finish before it starts. */
const NUKO_DRAIN_CAP_MS = 2_000;

type InFlight = { readonly runId: RunId | null; readonly done: Deferred.Deferred<void> };

// Calls in flight by thread, with the run each was credited to.
const calls = new Map<ThreadId, Set<InFlight>>();
// A call counts for a Bot's run only on proof: the provider's own turn id bound to the run, or,
// unstamped, arrival after the run went live. Each live mark takes the next number, and a call
// notes the latest before it awaits anything, so arrival order, not check time, decides its run.
let marks = 0;
const live = new Map<
  ThreadId,
  { readonly runId: RunId; readonly since: number; readonly runOrdinal?: number }
>();

/** When a Bot's call arrived, among the live marks. Read it before the call awaits anything. */
export const nukoCallArrival = () => marks;

/** The run's unstamped calls from now on are its own. */
export const nukoRunLive = (threadId: ThreadId, runId: RunId) =>
  Effect.sync(() => goLive(threadId, runId));

const goLive = (threadId: ThreadId, runId: RunId, runOrdinal?: number) => {
  if (live.get(threadId)?.runId !== runId)
    live.set(threadId, {
      runId,
      since: ++marks,
      ...(runOrdinal === undefined ? {} : { runOrdinal }),
    });
};

/** A provider session, from its open until its scope, the adapter's process included, has closed. */
export type NukoSession = number;
let sessions = 0;
const sessionsById = new Map<string, NukoSession>();
export const nukoOpenSession = (providerSessionId: string): NukoSession => {
  const session = ++sessions;
  sessionsById.set(providerSessionId, session);
  return session;
};

// Turns a provider may still run, by app thread: the ones handed to it that it has not ended (a
// Force stop, a Stop settled on a timer, or a turn an adapter finalized alone leaves one here), and
// the ones it started by itself, which belong to no run (`runOrdinal` -1).
type OpenTurn = {
  readonly session: NukoSession;
  readonly providerThreadId: ProviderThreadId;
  readonly runOrdinal: number;
  count: number;
};
const handed = new Map<ThreadId, Map<string, OpenTurn>>();
const turnKey = (session: NukoSession, providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${session}\u0000${providerThreadId}\u0000${runOrdinal}`;
const OWN_TURN = -1;
// The run whose turn the adapter has taken, waiting for its provider to start it and for the
// thread's other turns to end.
const waiting = new Map<ThreadId, { readonly runId: RunId; readonly runOrdinal: number }>();
// The run whose turn its provider said it opened with that run's own message, by thread.
const started = new Map<ThreadId, RunId>();

const recheck = (threadId: ThreadId) => {
  const turns = [...(handed.get(threadId)?.values() ?? [])];
  const current = live.get(threadId);
  // A run whose turn is over has no calls left to make.
  if (
    current?.runOrdinal !== undefined &&
    !turns.some((turn) => turn.runOrdinal === current.runOrdinal)
  )
    live.delete(threadId);
  const run = waiting.get(threadId);
  if (run === undefined) return;
  // Its own turn ended or its session closed: it has nothing left to put live.
  if (!turns.some((turn) => turn.runOrdinal === run.runOrdinal)) {
    waiting.delete(threadId);
    return;
  }
  if (started.get(threadId) !== run.runId) return;
  if (turns.some((turn) => turn.runOrdinal !== run.runOrdinal)) return;
  waiting.delete(threadId);
  goLive(threadId, run.runId, run.runOrdinal);
};

const openTurn = (
  session: NukoSession,
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  runOrdinal: number,
) => {
  const turns = handed.get(threadId) ?? new Map<string, OpenTurn>();
  const key = turnKey(session, providerThreadId, runOrdinal);
  const turn = turns.get(key);
  if (turn === undefined) turns.set(key, { session, providerThreadId, runOrdinal, count: 1 });
  else if (runOrdinal !== OWN_TURN) turn.count += 1;
  handed.set(threadId, turns);
};

const closeTurn = (key: string, all: boolean) => {
  for (const [threadId, turns] of handed) {
    const turn = turns.get(key);
    if (turn === undefined) continue;
    turn.count -= 1;
    if (turn.count > 0 && !all) return;
    turns.delete(key);
    if (turns.size === 0) handed.delete(threadId);
    recheck(threadId);
    return;
  }
};

/** The adapter is handing a Bot run's turn to the provider, which may queue it behind another. */
export const nukoTurnHanded = (
  session: NukoSession,
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  runOrdinal: number,
) => Effect.sync(() => openTurn(session, threadId, providerThreadId, runOrdinal));

/**
 * The adapter has handed the provider a Bot run's turn. It goes live once the provider says it
 * opened a turn with the run's message and the thread's other turns have ended.
 */
export const nukoTurnTaken = (threadId: ThreadId, runId: RunId, runOrdinal: number) =>
  Effect.sync(() => {
    // A start that returns late must not take the place of a newer run's.
    if ((waiting.get(threadId)?.runOrdinal ?? -Infinity) > runOrdinal) return;
    waiting.set(threadId, { runId, runOrdinal });
    recheck(threadId);
  });

/**
 * The provider opened a turn with this run's own message, not one it started by itself or folded
 * the message into. Without this word from the provider, a run never goes live.
 */
export const nukoProviderStartedRun = (threadId: ThreadId, runId: RunId) =>
  Effect.sync(() => {
    started.set(threadId, runId);
    recheck(threadId);
  });

/** The provider itself ended a turn: its own end message, or its process exited. */
export const nukoProviderEndedTurn = (
  session: NukoSession,
  providerThreadId: ProviderThreadId,
  runOrdinal: number,
) => Effect.sync(() => closeTurn(turnKey(session, providerThreadId, runOrdinal), false));

/** A handed turn the adapter failed to start before anything reached the provider ran no turn. */
export const nukoTurnNotDelivered = (
  providerSessionId: string,
  providerThreadId: ProviderThreadId,
  runOrdinal: number,
) =>
  Effect.sync(() => {
    const session = sessionsById.get(providerSessionId);
    if (session !== undefined) closeTurn(turnKey(session, providerThreadId, runOrdinal), false);
  });

/**
 * The provider works on a turn no run handed it, as Claude does to report a finished background
 * task, or (`working` false) has itself ended that turn. Until then no run of the thread goes
 * live, and the one that was live no longer is.
 */
export const nukoProviderOwnTurn = (
  providerSessionId: string,
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  working: boolean,
) =>
  Effect.sync(() => {
    const session = sessionsById.get(providerSessionId);
    if (session === undefined) return;
    if (!working) return closeTurn(turnKey(session, providerThreadId, OWN_TURN), true);
    openTurn(session, threadId, providerThreadId, OWN_TURN);
    live.delete(threadId);
  });

/** The session's scope has closed, its adapter's process with it, so none of its turns runs on. */
export const nukoSessionClosed = (session: NukoSession) =>
  Effect.sync(() => {
    for (const [id, open] of sessionsById) if (open === session) sessionsById.delete(id);
    for (const [threadId, turns] of handed) {
      for (const [key, turn] of turns) if (turn.session === session) turns.delete(key);
      if (turns.size === 0) handed.delete(threadId);
      recheck(threadId);
    }
  });

// The provider turn ids a Bot's active run was given, by app thread.
const providerTurns = new Map<ThreadId, { readonly runId: RunId; readonly ids: Set<string> }>();
// The run each provider turn of a Bot thread first served, newest last, so an id never moves.
const turnOwners = new Map<ThreadId, Map<string, RunId>>();
const MAX_TURN_OWNERS = 256;

const ownerOf = (threadId: ThreadId, providerTurnId: string, runId: RunId) => {
  const owners = turnOwners.get(threadId) ?? new Map<string, RunId>();
  turnOwners.set(threadId, owners);
  const owner = owners.get(providerTurnId);
  if (owner !== undefined) return owner;
  owners.set(providerTurnId, runId);
  if (owners.size > MAX_TURN_OWNERS) owners.delete(owners.keys().next().value!);
  return runId;
};

/** The adapter registered a turn of a Bot's run, however it started: its id stays that run's. */
export const nukoProviderTurnSeen = (threadId: ThreadId, runId: RunId, providerTurnId: string) =>
  Effect.sync(() => void ownerOf(threadId, providerTurnId, runId));

/**
 * The provider answered the request that started a Bot run's turn with this turn id. Only that
 * answer binds an id: a turn the provider starts by itself, as a goal continuation does, is no
 * run's. Codex can answer with a turn it already runs for an earlier run, which binds to none.
 */
export const nukoBindProviderTurn = (threadId: ThreadId, runId: RunId, providerTurnId: string) =>
  Effect.sync(() => {
    const current = providerTurns.get(threadId);
    if (ownerOf(threadId, providerTurnId, runId) !== runId) {
      current?.ids.delete(providerTurnId);
      return;
    }
    if (current?.runId === runId) current.ids.add(providerTurnId);
    else providerTurns.set(threadId, { runId, ids: new Set([providerTurnId]) });
  });

const TURN_METADATA_KEY = "x-codex-turn-metadata";

/** The provider's own turn id in a call's `_meta`: Codex sends it as `x-codex-turn-metadata`. */
export const nukoProviderTurnStamp = (meta: unknown): string | undefined => {
  const turn = Predicate.isReadonlyObject(meta) ? meta[TURN_METADATA_KEY] : undefined;
  const id = Predicate.isReadonlyObject(turn) ? turn.turn_id : undefined;
  return typeof id === "string" && id !== "" ? id : undefined;
};

/** The stamp on a raw MCP `tools/call` body, parsed only when it can hold one. */
export const nukoProviderTurnStampOf = (text: string): string | undefined => {
  if (!text.includes(TURN_METADATA_KEY)) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Predicate.isReadonlyObject(body) || body.method !== "tools/call") return undefined;
  const params = body.params;
  return nukoProviderTurnStamp(Predicate.isReadonlyObject(params) ? params._meta : undefined);
};

/**
 * The run a call belongs to, or null: by its stamp when its provider stamped it, else the run live
 * when it arrived at `arrival`. Either way only while that run is the thread's active one.
 */
export const nukoCallRun = (
  threadId: ThreadId,
  arrival: number,
  activeRunId: RunId | null | undefined,
  stamp?: string,
) => {
  if (activeRunId == null) return null;
  if (stamp !== undefined) {
    const bound = providerTurns.get(threadId);
    return bound?.runId === activeRunId && bound.ids.has(stamp) ? activeRunId : null;
  }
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
