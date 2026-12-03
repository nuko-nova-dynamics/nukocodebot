import {
  CommandId,
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoBotToolsAfter,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { NUKO_TOOLS_CHANGE_REFUSED } from "../botHome.ts";

/** Names to add to or remove from a Bot's tools, waiting to be saved. */
export interface NukoQueuedToolChange {
  readonly change: NukoBotToolsChange;
  /** Set once the save refused it for good: why. */
  refused?: string;
}

type Dispatch<E> = (
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
) => Effect.Effect<unknown, E>;

/** Why the save refused the names for good; undefined when the Bot is busy or the save failed. */
const refusedForGood = (error: unknown) => {
  const cause =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return typeof cause === "string" && cause.startsWith(NUKO_TOOLS_CHANGE_REFUSED)
    ? cause.slice(NUKO_TOOLS_CHANGE_REFUSED.length)
    : undefined;
};

const make = () => {
  const queues = new Map<string, Array<NukoQueuedToolChange>>();
  // One save at a time per Bot, so two callers never send the same change twice. Kept per Bot
  // that ever changed its tools: a waiter must find the lock the current saver holds.
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (threadId: string) => {
    const existing = locks.get(threadId);
    if (existing !== undefined) return existing;
    const lock = Semaphore.makeUnsafe(1);
    locks.set(threadId, lock);
    return lock;
  };
  const queued = (threadId: string): ReadonlyArray<NukoQueuedToolChange> =>
    queues.get(threadId) ?? [];
  const done = (threadId: string, item: NukoQueuedToolChange) => {
    const left = queued(threadId).filter((other) => other !== item);
    if (left.length === 0) queues.delete(threadId);
    else queues.set(threadId, left);
  };
  return {
    queued,
    /** `saved` with every waiting change applied, as the Bot's tools will be. */
    preview: (threadId: string, saved: NukoBotTools | undefined): NukoBotTools =>
      queued(threadId).reduce((tools, item) => nukoBotToolsAfter(tools, item.change), saved ?? {}),
    add: (threadId: string, change: NukoBotToolsChange): NukoQueuedToolChange => {
      const item: NukoQueuedToolChange = { change };
      queues.set(threadId, [...queued(threadId), item]);
      return item;
    },
    /**
     * Saves the Bot's waiting changes in order, as names the orchestrator applies to the set saved
     * at that moment. A change stays queued until it is saved or refused for good, so a turn that
     * ends between a caller's queueing and its save still finds it.
     */
    save: Effect.fn("Nuko.saveQueuedTools")(function* <E>(
      threadId: ThreadId,
      dispatch: Dispatch<E>,
    ) {
      yield* lockOf(threadId).withPermits(1)(
        Effect.gen(function* () {
          for (let item = queued(threadId)[0]; item !== undefined; item = queued(threadId)[0]) {
            const current = item;
            // A refused command id stays refused, so each try gets its own.
            const unique = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
              Effect.provide(SecureRandom.layerWebCrypto),
            );
            const outcome = yield* dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`nuko-tools:${threadId}:${unique}`),
              threadId,
              nukoBotChain: { toolsChange: current.change },
            }).pipe(
              Effect.as({ saved: true } as const),
              Effect.catch((error) => Effect.succeed({ saved: false, error } as const)),
            );
            if (!outcome.saved) {
              const refused = refusedForGood(outcome.error);
              yield* Effect.logInfo("A Bot's tool change was not saved.", {
                threadId,
                waits: refused === undefined,
                error: outcome.error,
              });
              // Busy, or a failure another try may pass: it waits for the Bot's next turn end.
              if (refused === undefined) return;
              current.refused = refused;
            }
            done(threadId, current);
          }
        }).pipe(Effect.uninterruptible),
      );
    }),
  };
};

/**
 * Tool changes waiting for a Bot to have no turn running, by thread id: a session keeps the tools
 * it opened with, so a change is refused while the Bot is in a turn and saved when that turn ends
 * (nuko/botHomeMoves.ts). In memory: a restart ends every session, and a change not yet saved is
 * lost with it.
 */
export const NukoDeferredBotTools = Context.Reference<ReturnType<typeof make>>(
  "t3/nuko/botTools/deferred/NukoDeferredBotTools",
  { defaultValue: make },
);

/** A queue of its own, for a test. */
export const makeNukoDeferredBotTools = make;
