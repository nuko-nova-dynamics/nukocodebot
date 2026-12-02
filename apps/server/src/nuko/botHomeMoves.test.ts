import { assert, it } from "@effect/vitest";
import {
  type ApplicationStoredEvent,
  EnvironmentId,
  EventId,
  type MilestoneEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Command,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { nukoFollowHomeMoves } from "./botHomeMoves.ts";
import { NukoDeferredBotTools } from "./botTools/deferred.ts";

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
    const isTools = (command: OrchestrationV2Command) =>
      command.type === "thread.metadata.update" && command.nukoBotChain?.tools !== undefined;
    const ended = () =>
      sent
        .filter((command) => !isTools(command))
        .map((command) =>
          command.type === "thread.metadata.update" && command.nukoBotChain?.homeMoved === true
            ? command.threadId
            : `unexpected ${command.type}`,
        );
    const applied = () =>
      sent.flatMap((command) =>
        command.type === "thread.metadata.update" && command.nukoBotChain?.tools !== undefined
          ? [{ threadId: command.threadId, tools: command.nukoBotChain.tools }]
          : [],
      );
    const ids = () => sent.map((command) => command.commandId);
    return {
      ended,
      applied,
      ids,
      onRunSettled: moves.onRunSettled,
      onDomainEvent: moves.onDomainEvent,
      endSessions: moves.endSessions,
    };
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

it.effect("retries a Bot that was mid-turn when its home moved, once that turn ends", () =>
  Effect.gen(function* () {
    const busy = new Set(["bot:mwa"]);
    const { ended, onRunSettled } = yield* follow([event(1, "project.deleted", mwa)], busy);
    assert.deepEqual(ended(), []);
    yield* onRunSettled(settled("bot:docs"));
    assert.deepEqual(ended(), []);
    busy.clear();
    yield* onRunSettled(settled("bot:mwa"));
    assert.deepEqual(ended(), ["bot:mwa"]);
    // Done once: a later turn of the same Bot sends nothing more.
    yield* onRunSettled(settled("bot:mwa"));
    assert.deepEqual(ended(), ["bot:mwa"]);
  }),
);

it.effect("ends one Bot's sessions on request, after the turn it is in", () =>
  Effect.gen(function* () {
    const busy = new Set(["bot:scratch"]);
    const moves = yield* follow([], busy);
    yield* moves.endSessions(ThreadId.make("bot:scratch"), "try-again:1");
    assert.deepEqual(moves.ended(), []);
    busy.clear();
    yield* moves.onRunSettled(settled("bot:scratch"));
    assert.deepEqual(moves.ended(), ["bot:scratch"]);
  }),
);

const commandDone = (threadId: string, id: string, status: "running" | "completed") =>
  ({
    id: EventId.make(id),
    type: "turn-item.updated",
    threadId: ThreadId.make(threadId),
    payload: { type: "command_execution", status },
  }) as unknown as OrchestrationV2DomainEvent;

it.effect("retries when background work ends after the turn, with a fresh command each try", () =>
  Effect.gen(function* () {
    const busy = new Set(["bot:mwa"]);
    const moves = yield* follow([event(1, "project.deleted", mwa)], busy);
    // The turn settles while its background command still runs, so the retry is refused again.
    yield* moves.onRunSettled(settled("bot:mwa"));
    yield* moves.onDomainEvent(commandDone("bot:mwa", "item:still-running", "running"));
    assert.deepEqual(moves.ended(), []);
    busy.clear();
    yield* moves.onDomainEvent(commandDone("bot:docs", "item:other-bot", "completed"));
    assert.deepEqual(moves.ended(), []);
    yield* moves.onDomainEvent(commandDone("bot:mwa", "item:done", "completed"));
    assert.deepEqual(moves.ended(), ["bot:mwa"]);
    assert.deepEqual(moves.ids(), ["nuko-home-moved:bot:mwa:event:item:done"]);
  }),
);

it.effect("applies a Bot's own tool change once its turn settles", () =>
  Effect.gen(function* () {
    const deferred = yield* NukoDeferredBotTools;
    const tools = { skills: [{ name: "land", from: { kind: "machine" as const } }] };
    deferred.set("bot:scratch", { base: null, next: tools });
    const busy = new Set(["bot:scratch"]);
    const moves = yield* follow([], busy);
    yield* moves.onRunSettled(settled("bot:scratch"));
    // Still in a turn: it waits.
    assert.isTrue(deferred.has("bot:scratch"));
    busy.delete("bot:scratch");
    yield* moves.onRunSettled(settled("bot:scratch"));
    assert.isFalse(deferred.has("bot:scratch"));
    assert.deepStrictEqual(moves.applied(), [{ threadId: ThreadId.make("bot:scratch"), tools }]);
  }),
);

it.effect("drops a Bot's queued tool change when Julio saved its tools since", () =>
  Effect.gen(function* () {
    const deferred = yield* NukoDeferredBotTools;
    const land = { skills: [{ name: "land", from: { kind: "machine" as const } }] };
    // Saved before Julio's edit, which left the Bot with no tools.
    deferred.set("bot:docs", { base: land, next: null });
    const moves = yield* follow([]);
    yield* moves.onRunSettled(settled("bot:docs"));
    assert.isFalse(deferred.has("bot:docs"));
    assert.deepStrictEqual(moves.applied(), []);
  }),
);
