import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";

/**
 * Signals between the routine parts the scheduled tasks build (launches) and the parts the Bots
 * build (the list, wakes, reconcile). One instance, shared through the scheduled-task layer.
 */
export class RoutineEvents extends Context.Service<
  RoutineEvents,
  {
    /** Something a client shows changed: an occurrence started, was skipped or settled. */
    readonly changed: PubSub.PubSub<void>;
    /** A launch found a routine's Bot or project gone, so routines need reconciling. */
    readonly ownersChanged: PubSub.PubSub<void>;
    /** A failed launch recorded a wake for its Bot: the occurrence id to deliver. */
    readonly launchFailureWakes: PubSub.PubSub<string>;
    readonly launchesOfThisProcess: Set<string>;
    /**
     * Held by every change to a routine's settings or waiting request: saves, decisions and page
     * pause or resume. Never held while taking it again.
     */
    readonly lock: Semaphore.Semaphore;
  }
>()("t3/nuko/routines/RoutineEvents") {}

export const layer = Layer.effect(
  RoutineEvents,
  Effect.gen(function* () {
    // Only the newest signal matters: every listener rereads the whole state.
    return RoutineEvents.of({
      changed: yield* PubSub.sliding<void>(1),
      ownersChanged: yield* PubSub.sliding<void>(1),
      // Every wake matters here; a restart delivers any still pending.
      launchFailureWakes: yield* PubSub.unbounded<string>(),
      launchesOfThisProcess: new Set(),
      lock: yield* Semaphore.make(1),
    });
  }),
);

/** Marks a scheduled-task save as coming from the routine service, which owns routine tasks. */
export class RoutineSaveScope extends Context.Service<
  RoutineSaveScope,
  { readonly from: "routines" }
>()("t3/nuko/routines/RoutineEvents/RoutineSaveScope") {}
