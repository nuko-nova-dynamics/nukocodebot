import {
  type ApplicationStoredEvent,
  CommandId,
  type EnvironmentId,
  nukoIsBot,
  nukoSameProject,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { nukoBotRoster } from "./botRoster.ts";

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

/** Ends the provider sessions of every Bot homed in `projectId`, as changing its home does. */
const nukoEndHomedSessions = Effect.fn("Nuko.endHomedSessions")(function* (input: {
  readonly projectId: ProjectId;
  readonly here: EnvironmentId;
  readonly eventId: string;
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "listBots" | "findThread"
  >;
  readonly dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"];
}) {
  const home = { environmentId: input.here, projectId: input.projectId };
  const bots = yield* nukoBotRoster(input.projections);
  for (const bot of bots) {
    const current = nukoIsBot(bot) ? bot.botConfig.homeProject : undefined;
    if (current === undefined || !nukoSameProject(current, home)) continue;
    yield* input
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`nuko-home-moved:${bot.id}:${input.eventId}`),
        threadId: bot.id,
        nukoBotChain: { homeMoved: true },
      })
      .pipe(
        // A Bot in the middle of a turn refuses; its session ends with that turn's next change.
        Effect.catchCause((cause) =>
          Effect.logWarning("A Bot's session was kept after its home project moved.", {
            threadId: bot.id,
            cause,
          }),
        ),
      );
  }
});

/**
 * Follows committed project events from now on. Optional services, so test layers built without
 * them still start the Bot reactor.
 */
export const nukoFollowHomeMoves = Effect.fn("Nuko.followHomeMoves")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "listBots" | "findThread">,
  dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"],
) {
  const events = yield* Effect.serviceOption(OrchestrationEventStore.OrchestrationEventStore);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  if (Option.isNone(events) || Option.isNone(environment)) return Effect.void;
  const here = yield* environment.value.getEnvironmentId;
  const afterSequence = yield* events.value.latestApplicationSequence.pipe(
    Effect.orElseSucceed(() => 0),
  );
  return Stream.runForEach(events.value.streamApplicationEvents({ afterSequence }), (event) => {
    const moved = nukoMovedHomeProject(event);
    return moved === undefined
      ? Effect.void
      : nukoEndHomedSessions({ ...moved, here, projections, dispatch }).pipe(
          Effect.ignoreCause({ log: true }),
        );
  }).pipe(Effect.ignoreCause({ log: true }));
});
