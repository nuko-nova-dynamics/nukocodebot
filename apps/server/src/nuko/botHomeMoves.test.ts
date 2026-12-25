import { assert, it } from "@effect/vitest";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import { EnvironmentId, EventId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MilestoneEvent } from "@t3tools/contracts/milestones";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { nukoFollowHomeMoves } from "./botHomeMoves.ts";

const here = EnvironmentId.make("env:laptop");
const studio = ProjectId.make("project:studio");
const docs = ProjectId.make("project:docs");

const bot = (id: string, projectId?: ProjectId) =>
  ({
    id: ThreadId.make(id),
    lineage: { parentThreadId: null },
    deletedAt: null,
    botConfig: {
      enabled: true,
      muteChildren: false,
      ...(projectId === undefined ? {} : { homeProject: { environmentId: here, projectId } }),
    },
  }) as unknown as OrchestrationV2AppThread;
const bots = [bot("bot:studio", studio), bot("bot:docs", docs), bot("bot:scratch")];
const projections = {
  listBots: () => Effect.succeed(bots.map((thread) => ({ threadId: thread.id, title: "" }))),
  findThread: (threadId: ThreadId) =>
    Effect.succeed(bots.find((thread) => thread.id === threadId) ?? null),
};

const event = (
  sequence: number,
  type: "project.deleted" | "project.meta-updated",
  projectId: ProjectId,
  payload: Record<string, unknown> = {},
) =>
  ({
    sequence,
    eventId: EventId.make(`event:${sequence}`),
    aggregateKind: "project",
    aggregateId: projectId,
    type,
    payload: { projectId, ...payload },
  }) as unknown as ApplicationStoredEvent;

/** Follows `events`; `busy` Bots refuse, as one in the middle of a turn does. */
const follow = (events: ReadonlyArray<ApplicationStoredEvent>, busy = new Set<string>()) =>
  Effect.gen(function* () {
    const sent: Array<OrchestrationV2Command> = [];
    const dispatch = ((command: OrchestrationV2Command) =>
      command.type === "thread.metadata.update" && busy.has(command.threadId)
        ? Effect.fail("Stop the Bot's current turn, then change its home project.")
        : Effect.sync(() => {
            sent.push(command);
          })) as unknown as Orchestrator.OrchestratorV2["Service"]["dispatch"];
    const moves = yield* nukoFollowHomeMoves(projections, dispatch).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
            eventLogId: "test-event-log",
            holdsCursor: () => true,
            latestApplicationSequence: Effect.succeed(0),
            streamApplicationEvents: () => Stream.fromIterable(events),
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(here),
          }),
        ),
      ),
    );
    yield* moves.follow;
    const ended = () =>
      sent.map((command) =>
        command.type === "thread.metadata.update" && command.nukoBotChain?.homeMoved === true
          ? command.threadId
          : `unexpected ${command.type}`,
      );
    return { ended, onRunSettled: moves.onRunSettled };
  });

/** The Bots whose sessions end after these project events. */
const endedFor = (events: ReadonlyArray<ApplicationStoredEvent>) =>
  follow(events).pipe(Effect.map(({ ended }) => ended()));

const settled = (threadId: string) =>
  ({
    type: "thread.run_settled",
    threadId: ThreadId.make(threadId),
    runId: RunId.make(`run:${threadId}`),
  }) as unknown as MilestoneEvent;

it.effect("ends the session of a Bot whose home project is deleted", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* endedFor([event(1, "project.deleted", studio)]), ["bot:studio"]);
  }),
);

it.effect("ends it when the home's root or tracked folders change, and not for other edits", () =>
  Effect.gen(function* () {
    assert.deepEqual(
      yield* endedFor([
        event(1, "project.meta-updated", studio, { workspaceRoot: "/repos/studio-moved" }),
        event(2, "project.meta-updated", docs, { trackedFolders: [] }),
        event(3, "project.meta-updated", studio, { title: "Acme" }),
      ]),
      ["bot:studio", "bot:docs"],
    );
  }),
);

it.effect("retries a Bot that was mid-turn when its home moved, once that turn ends", () =>
  Effect.gen(function* () {
    const busy = new Set(["bot:studio"]);
    const { ended, onRunSettled } = yield* follow([event(1, "project.deleted", studio)], busy);
    assert.deepEqual(ended(), []);
    yield* onRunSettled(settled("bot:docs"));
    assert.deepEqual(ended(), []);
    busy.clear();
    yield* onRunSettled(settled("bot:studio"));
    assert.deepEqual(ended(), ["bot:studio"]);
    // Done once: a later turn of the same Bot sends nothing more.
    yield* onRunSettled(settled("bot:studio"));
    assert.deepEqual(ended(), ["bot:studio"]);
  }),
);
