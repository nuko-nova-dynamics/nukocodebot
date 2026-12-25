import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import { nukoIsBot, nukoReportsUpTo } from "@t3tools/contracts/nuko";
import { nukoSameProject } from "@t3tools/contracts/nuko/botProjects";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { nukoBotRoster } from "./botRoster.ts";
import {
  NukoDeferredBotTools,
  nukoHomeSkillsHere,
  type NukoToolsSaveTarget,
} from "./botTools/deferred.ts";
import * as ReadOutcome from "./readOutcome.ts";

/**
 * The project whose folders an event moves: deleted, or given a new root or tracked folders. A
 * Bot homed there keeps its provider session's folder until that session ends, so it must end.
 */
const nukoMovedHomeProject = (
  event: ApplicationStoredEvent,
): { readonly projectId: ProjectId; readonly eventId: string } | undefined => {
  if (!("aggregateKind" in event) || event.aggregateKind !== "project") return undefined;
  const moved =
    event.type === "project.deleted" ||
    (event.type === "project.meta-updated" &&
      (event.payload.workspaceRoot !== undefined || event.payload.trackedFolders !== undefined));
  return moved ? { projectId: event.aggregateId, eventId: event.eventId } : undefined;
};

type Dispatch = Orchestrator.OrchestratorV2["Service"]["dispatch"];

/**
 * Ends the provider sessions of every Bot homed in a moved project, or of one Bot through
 * `endSessions`. A Bot mid-turn refuses, so it is retried when that turn ends. Optional
 * services, so test layers built without them still start the Bot reactor.
 */
export const nukoFollowHomeMoves = Effect.fn("Nuko.followHomeMoves")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots" | "findThread">,
  dispatch: Dispatch,
  /**
   * How a waiting tool change reaches the Bot that asked when refused (logged only without it),
   * and how an add's names are placed again before it saves.
   */
  tools: {
    readonly tell: NukoToolsSaveTarget<unknown>["tell"];
    readonly place?: (
      threadId: ThreadId,
      ...rest: Parameters<NonNullable<NukoToolsSaveTarget<unknown>["place"]>>
    ) => ReturnType<NonNullable<NukoToolsSaveTarget<unknown>["place"]>>;
  } = { tell: (refusal) => Effect.logWarning("A waiting tool change was refused.", { refusal }) },
) {
  // In memory: a restart ends every provider session anyway.
  const pending = new Set<ThreadId>();
  const endSessions = (threadId: ThreadId, key: string) =>
    dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-home-moved:${threadId}:${key}`),
      threadId,
      nukoBotChain: { homeMoved: true },
    }).pipe(
      Effect.tap(() => Effect.sync(() => pending.delete(threadId))),
      Effect.catchCause((cause) =>
        Effect.sync(() => pending.add(threadId)).pipe(
          Effect.andThen(
            Effect.logInfo("A Bot's home project moved during its turn; retrying after it.", {
              threadId,
              cause,
            }),
          ),
        ),
      ),
    );
  // A tool change made while a Bot was in a turn is saved once it has none.
  const deferredTools = yield* NukoDeferredBotTools;
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const homeSkills = yield* nukoHomeSkillsHere(
    Option.isSome(environment) ? yield* environment.value.getEnvironmentId : undefined,
  );
  // A save reads sources that can be slow, such as a stalled mount, so it runs off the wake
  // stream: other Bots' wakes never wait on it. One runs per Bot at a time; an event while it runs
  // makes it save once more when done, so no fibers pile up and no change is passed over.
  const saving = new Map<ThreadId, Fiber.Fiber<void>>();
  const again = new Set<ThreadId>();
  const saveTools = (threadId: ThreadId): Effect.Effect<void> =>
    deferredTools
      .save(threadId, {
        dispatch,
        read: ReadOutcome.fromNullable(
          projections
            .findThread(threadId)
            .pipe(
              Effect.map((thread) =>
                !nukoIsBot(thread, true) || thread.deletedAt !== null
                  ? null
                  : { tools: thread.botConfig.tools, home: thread.botConfig.homeProject },
              ),
            ),
        ),
        homeSkills,
        tell: tools.tell,
        canChange: (requestedBy) =>
          nukoBotRoster(projections).pipe(
            Effect.map((roster) => nukoReportsUpTo(threadId, requestedBy, roster)),
            Effect.orElseSucceed(() => true),
          ),
        ...(tools.place === undefined
          ? {}
          : { place: (given, home, saved) => tools.place!(threadId, given, home, saved) }),
      })
      .pipe(
        Effect.ignoreCause({ log: true }),
        Effect.andThen(
          Effect.suspend(() => (again.delete(threadId) ? saveTools(threadId) : Effect.void)),
        ),
      );
  const applyTools = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (deferredTools.queued(threadId).length === 0) return Effect.void;
      if (saving.has(threadId)) {
        again.add(threadId);
        return Effect.void;
      }
      return saveTools(threadId).pipe(
        Effect.forkDetach,
        Effect.flatMap((fiber) =>
          Effect.sync(() => {
            saving.set(threadId, fiber);
            fiber.addObserver(() => {
              if (saving.get(threadId) === fiber) saving.delete(threadId);
            });
          }),
        ),
      );
    });
  /** Waits for the tool saves started so far. */
  const toolSaves = Effect.suspend(() => Fiber.awaitAll([...saving.values()])).pipe(Effect.asVoid);
  const onRunSettled = (event: MilestoneEvent) =>
    event.type !== "thread.run_settled" || event.threadId === null
      ? Effect.void
      : (pending.has(event.threadId)
          ? endSessions(event.threadId, `settled:${event.runId}`)
          : Effect.void
        ).pipe(Effect.andThen(applyTools(event.threadId)));
  // Background work can outlive the turn and ends without another settle; each try gets its own id.
  const canEndWork = (event: OrchestrationV2DomainEvent) =>
    event.type === "run.updated" ||
    event.type === "subagent.updated" ||
    event.type === "provider-thread.updated" ||
    (event.type === "turn-item.updated" && turnItemUpdateCanEndBackgroundWork(event.payload));
  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    !canEndWork(event)
      ? Effect.void
      : (pending.has(event.threadId)
          ? endSessions(event.threadId, `event:${event.id}`)
          : Effect.void
        ).pipe(Effect.andThen(applyTools(event.threadId)));

  const events = yield* Effect.serviceOption(OrchestrationEventStore.OrchestrationEventStore);
  if (Option.isNone(events) || Option.isNone(environment))
    return { follow: Effect.void, onRunSettled, onDomainEvent, endSessions, toolSaves };
  const here = yield* environment.value.getEnvironmentId;
  const afterSequence = yield* events.value.latestApplicationSequence.pipe(
    Effect.orElseSucceed(() => 0),
  );
  const onEvent = Effect.fn("Nuko.endHomedSessions")(function* (event: ApplicationStoredEvent) {
    const moved = nukoMovedHomeProject(event);
    if (moved === undefined) return;
    const home = { environmentId: here, projectId: moved.projectId };
    for (const bot of yield* nukoBotRoster(projections)) {
      const current = nukoIsBot(bot) ? bot.botConfig.homeProject : undefined;
      if (current !== undefined && nukoSameProject(current, home))
        yield* endSessions(bot.id, moved.eventId);
    }
  });
  const follow = Stream.runForEach(
    events.value.streamApplicationEvents({ afterSequence }),
    (event) => onEvent(event).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.ignoreCause({ log: true }));
  return { follow, onRunSettled, onDomainEvent, endSessions, toolSaves };
});
