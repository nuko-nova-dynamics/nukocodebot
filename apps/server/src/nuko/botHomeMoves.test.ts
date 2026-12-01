import { assert, it } from "@effect/vitest";
import {
  type ApplicationStoredEvent,
  EnvironmentId,
  EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { nukoFollowHomeMoves } from "./botHomeMoves.ts";

const here = EnvironmentId.make("env:laptop");
const mwa = ProjectId.make("project:mwa");
const docs = ProjectId.make("project:docs");

const bot = (id: string, projectId?: ProjectId) =>
  ({
    id: ThreadId.make(id),
    lineage: { parentThreadId: null },
    botConfig: {
      enabled: true,
      muteChildren: false,
      ...(projectId === undefined ? {} : { homeProject: { environmentId: here, projectId } }),
    },
  }) as unknown as OrchestrationV2AppThread;
const bots = [bot("bot:mwa", mwa), bot("bot:docs", docs), bot("bot:scratch")];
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

/** The Bots whose sessions end after these project events. */
const endedFor = (events: ReadonlyArray<ApplicationStoredEvent>) =>
  Effect.gen(function* () {
    const sent: Array<OrchestrationV2Command> = [];
    const dispatch = ((command: OrchestrationV2Command) =>
      Effect.sync(() => {
        sent.push(command);
      })) as unknown as Orchestrator.OrchestratorV2["Service"]["dispatch"];
    const follow = yield* nukoFollowHomeMoves(projections, dispatch).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
            latestApplicationSequence: Effect.succeed(0),
            streamApplicationEvents: () => Stream.fromIterable(events),
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(here),
          }),
        ),
      ),
    );
    yield* follow;
    return sent.map((command) =>
      command.type === "thread.metadata.update" && command.nukoBotChain?.homeMoved === true
        ? command.threadId
        : `unexpected ${command.type}`,
    );
  });

it.effect("ends the session of a Bot whose home project is deleted", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* endedFor([event(1, "project.deleted", mwa)]), ["bot:mwa"]);
  }),
);

it.effect("ends it when the home's root or tracked folders change, and not for other edits", () =>
  Effect.gen(function* () {
    assert.deepEqual(
      yield* endedFor([
        event(1, "project.meta-updated", mwa, { workspaceRoot: "/repos/mwa-moved" }),
        event(2, "project.meta-updated", docs, { trackedFolders: [] }),
        event(3, "project.meta-updated", mwa, { title: "Miami Web AI" }),
      ]),
      ["bot:mwa", "bot:docs"],
    );
  }),
);
