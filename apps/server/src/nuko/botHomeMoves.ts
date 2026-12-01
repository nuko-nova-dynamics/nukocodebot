import {
  type ApplicationStoredEvent,
  type NukoChainConfig,
  CommandId,
  type MilestoneEvent,
  type OrchestrationV2DomainEvent,
  nukoIsBot,
  nukoSameProject,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { nukoBotRoster } from "./botRoster.ts";
import { NukoDeferredBotTools } from "./botTools/deferred.ts";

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

const encodeTools = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Follows committed project events from now on, and ends the provider sessions of every Bot
 * homed in a moved project, as changing its home does. A Bot in the middle of a turn refuses,
 * so it is retried when that turn ends. Optional services, so test layers built without them
 * still start the Bot reactor.
 */
export const nukoFollowHomeMoves = Effect.fn("Nuko.followHomeMoves")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots" | "findThread">,
  dispatch: Dispatch,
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
  // A Bot's own tool changes wait for its turn, then apply like an edit on its page.
  const deferredTools = yield* NukoDeferredBotTools;
  const applyTools = Effect.fn("Nuko.applyDeferredTools")(function* (
    threadId: ThreadId,
    key: string,
  ) {
    const change = deferredTools.get(threadId);
    if (change === undefined) return;
    const bot = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
    const saved = nukoIsBot<NukoChainConfig>(bot, true) ? (bot.botConfig.tools ?? null) : null;
    if (encodeTools(saved) !== encodeTools(change.base)) {
      // Julio saved the Bot's tools on its page since; his edit wins.
      deferredTools.delete(threadId);
      yield* Effect.logInfo("Dropped a Bot's tool change made before a newer edit.", { threadId });
      return;
    }
    yield* dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-tools:${threadId}:${key}`),
      threadId,
      // Checked again under the chain lock, so a page save that lands first still wins.
      nukoBotChain: { tools: change.next, toolsBase: change.base },
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (deferredTools.get(threadId) === change) deferredTools.delete(threadId);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logInfo("A Bot's tool change waits for its current turn.", { threadId, cause }),
      ),
    );
  });
  const onRunSettled = (event: MilestoneEvent) =>
    event.type !== "thread.run_settled" || event.threadId === null
      ? Effect.void
      : (pending.has(event.threadId)
          ? endSessions(event.threadId, `settled:${event.runId}`)
          : Effect.void
        ).pipe(Effect.andThen(applyTools(event.threadId, `settled:${event.runId}`)));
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
        ).pipe(
          Effect.andThen(
            deferredTools.has(event.threadId)
              ? applyTools(event.threadId, `event:${event.id}`)
              : Effect.void,
          ),
        );

  const events = yield* Effect.serviceOption(OrchestrationEventStore.OrchestrationEventStore);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  if (Option.isNone(events) || Option.isNone(environment))
    return { follow: Effect.void, onRunSettled, onDomainEvent };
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
  return { follow, onRunSettled, onDomainEvent };
});
