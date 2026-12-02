import {
  type NukoBotCandidate,
  nukoIsBot,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { NukoBotToolsService } from "./tag.ts";

type Caller = (NukoBotCandidate<object> & { readonly id: ThreadId }) | undefined;

const launchGates = new Map<ThreadId, { readonly gate: Semaphore.Semaphore; pending: number }>();

// Register on the Bot's gate atomically so concurrent launches share it and its entry always goes.
// The wait stays interruptible even under an uninterruptible caller; once a launch holds the gate,
// its recheck, grant and dispatch run to the end.
const oneLaunchAtATime =
  (botThreadId: ThreadId) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = launchGates.get(botThreadId) ?? { gate: Semaphore.makeUnsafe(1), pending: 0 };
        launchGates.set(botThreadId, entry);
        entry.pending += 1;
        return entry;
      }),
      (entry) =>
        Effect.interruptible(entry.gate.takeScoped(1)).pipe(
          Effect.andThen(Effect.uninterruptible(effect)),
          Effect.scoped,
        ),
      (entry) =>
        Effect.sync(() => {
          entry.pending -= 1;
          if (entry.pending === 0) launchGates.delete(botThreadId);
        }),
    );

/**
 * `botTools` on `t3_thread_launch` and `delegate_task`: records the Bot's entries before the worker
 * starts, one launch per Bot at a time. A replay of an accepted launch, known before or found once
 * the turn comes, keeps that launch's grant; a fresh attempt replaces it and drops it on failure.
 */
export const nukoHandToolsAroundLaunch =
  <E2, R2>(
    caller: Caller,
    workerThreadId: ThreadId,
    names: ReadonlyArray<string> | undefined,
    replaying: boolean,
    acceptedMeanwhile: Effect.Effect<boolean, E2, R2>,
  ) =>
  <A, E, R>(
    launch: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | E2 | OrchestratorMcpFailure, R | R2> =>
    Effect.gen(function* () {
      if (replaying) return yield* launch;
      const handing = names !== undefined && names.length > 0;
      if (!nukoIsBot(caller, true)) {
        if (!handing) return yield* launch;
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "botTools is for a Bot handing its own tools to a worker on the Bot's machine. Omit botTools. No thread was created.",
        });
      }
      const service = yield* Effect.serviceOption(NukoBotToolsService);
      if (Option.isNone(service)) {
        if (!handing) return yield* launch;
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This server can't hand a Bot's tools to a worker. No thread was created.",
        });
      }
      const tools = service.value;
      return yield* Effect.gen(function* () {
        if (yield* acceptedMeanwhile) return yield* launch;
        return yield* tools
          .handToWorker({ botThreadId: caller.id, workerThreadId, names: names ?? [] })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
            ),
            Effect.andThen(launch),
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ? Effect.void : tools.forgetUnlaunchedWorker(workerThreadId),
            ),
          );
      }).pipe(oneLaunchAtATime(caller.id));
    }).pipe(Effect.withSpan("Nuko.handToolsAroundLaunch"));
