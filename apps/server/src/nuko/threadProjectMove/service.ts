import {
  CommandId,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
  ThreadMoveError,
  type ThreadMoveFailure,
  type ThreadMoveToProjectInput,
  type ThreadMoveToProjectResult,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";

const isDispatchError = Schema.is(OrchestratorDispatchError);

// The orchestrator's string refusals are written for people; anything else is not.
const reasonOf = (cause: unknown) =>
  isDispatchError(cause) && typeof cause.cause === "string"
    ? cause.cause
    : "The server could not complete the move. Try again.";

const isNested = (thread: OrchestrationV2ThreadShell) =>
  thread.lineage.parentThreadId !== null &&
  (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true);

/**
 * Moves threads between projects on this server with `thread.project.move`, then their scheduled
 * tasks, and archives them when asked. Running it again finishes a partial move.
 */
export const makeThreadProjectMove = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const random = yield* SecureRandom.SecureRandom;

  const fail = (message: string) => () => new ThreadMoveError({ message });
  const newCommandId = (kind: string) =>
    random.uuidV4().pipe(
      Effect.map((id) => CommandId.make(`nuko-thread-move:${kind}:${id}`)),
      Effect.mapError(fail("Could not start the move. Try again.")),
    );

  const requireProject = Effect.fn("ThreadProjectMove.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(fail(`Could not read project ${projectId}.`)));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new ThreadMoveError({
        message: `Project ${projectId} is not on this server. Both projects must be on the same server.`,
      });
    }
    return project.value;
  });

  /** The threads the move rewrote: the thread, its side chats and subagents. */
  const moveOne = Effect.fn("ThreadProjectMove.moveOne")(function* (
    threadId: ThreadId,
    projectId: ProjectId,
  ) {
    const result = yield* threads.dispatch({
      type: "thread.project.move",
      commandId: yield* newCommandId("move"),
      threadId,
      projectId,
    });
    return result.storedEvents.flatMap((stored) =>
      stored.event.type === "thread.metadata-updated" ? [stored.event.threadId] : [],
    );
  });

  const unarchivedAmong = (threadIds: ReadonlyArray<ThreadId>) =>
    threadIds.length === 0
      ? Effect.succeed(new Set<ThreadId>())
      : threads.getShellSnapshot({ threadIds }).pipe(
          Effect.map(
            (snapshot) =>
              new Set(
                snapshot.threads
                  .filter((thread) => threadIds.includes(thread.id) && thread.deletedAt === null)
                  .map((thread) => thread.id),
              ),
          ),
          Effect.mapError(fail("Could not read the moved threads.")),
        );

  /** Archives each moved thread still active. A parent's archive also takes its side chats. */
  const archiveMoved = Effect.fn("ThreadProjectMove.archiveMoved")(function* (
    moved: ReadonlyArray<{ readonly id: ThreadId; readonly title: string }>,
    failed: Array<ThreadMoveFailure>,
  ) {
    const ids = moved.map((thread) => thread.id);
    const before = yield* unarchivedAmong(ids);
    for (const thread of moved) {
      const current = yield* threads
        .getThreadShell(thread.id)
        .pipe(Effect.mapError(fail(`Could not read "${thread.title}".`)));
      if (current === null || current.deletedAt !== null || current.archivedAt !== null) continue;
      const archived = yield* Effect.result(
        threads.dispatch({
          type: "thread.archive",
          commandId: yield* newCommandId("archive"),
          threadId: thread.id,
        }),
      );
      if (archived._tag === "Failure") {
        failed.push({
          threadId: thread.id,
          title: thread.title,
          reason: reasonOf(archived.failure),
        });
      }
    }
    const after = yield* unarchivedAmong(ids);
    return [...before].filter((id) => !after.has(id)).length;
  });

  const moveScheduledTasks = (threadIds: ReadonlyArray<ThreadId>, projectId: ProjectId) =>
    scheduledTasks
      .moveThreadTasks({ threadIds, projectId })
      .pipe(
        Effect.mapError(
          fail("The threads moved, but their scheduled tasks did not. Run the move again."),
        ),
      );

  const moveThread = Effect.fn("ThreadProjectMove.moveThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly archive: boolean;
  }) {
    yield* requireProject(input.projectId);
    const thread = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError(fail("Could not read the thread.")));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new ThreadMoveError({ message: `Thread ${input.threadId} was not found.` });
    }
    const movedIds = yield* moveOne(input.threadId, input.projectId).pipe(
      Effect.mapError((cause) => new ThreadMoveError({ message: reasonOf(cause) })),
    );
    yield* moveScheduledTasks(movedIds, input.projectId);
    const failed: Array<ThreadMoveFailure> = [];
    const family = input.archive
      ? yield* threads
          .getShellSnapshot({ threadIds: [input.threadId, ...movedIds] })
          .pipe(Effect.mapError(fail("Could not read the moved threads.")))
      : undefined;
    const archived =
      family === undefined
        ? 0
        : yield* archiveMoved(
            [...family.threads, ...family.archivedThreads].filter(
              (candidate) => candidate.projectId === input.projectId,
            ),
            failed,
          );
    return {
      projectId: input.projectId,
      moved: movedIds.length,
      archived,
      failed,
    } satisfies ThreadMoveToProjectResult;
  });

  const projectThreads = (projectId: ProjectId) =>
    threads.getShellSnapshot({ projectId }).pipe(
      Effect.map((snapshot) =>
        [...snapshot.threads, ...snapshot.archivedThreads].filter(
          // A shell snapshot also carries fork sources from other projects.
          (thread) => thread.projectId === projectId && thread.deletedAt === null,
        ),
      ),
      Effect.mapError(fail(`Could not read the threads of project ${projectId}.`)),
    );

  const moveProjectThreads = Effect.fn("ThreadProjectMove.moveProjectThreads")(function* (input: {
    readonly fromProjectId: ProjectId;
    readonly projectId: ProjectId;
    readonly archive: boolean;
  }) {
    if (input.fromProjectId === input.projectId) {
      return yield* new ThreadMoveError({ message: "The two projects are the same." });
    }
    yield* requireProject(input.fromProjectId);
    yield* requireProject(input.projectId);
    const source = yield* projectThreads(input.fromProjectId);
    const inSource = new Set(source.map((thread) => thread.id));
    // Parents first: each move carries its side chats and subagents, so most children need none.
    const ordered = [
      ...source.filter(
        (thread) => !isNested(thread) || !inSource.has(thread.lineage.parentThreadId!),
      ),
      ...source.filter(
        (thread) => isNested(thread) && inSource.has(thread.lineage.parentThreadId!),
      ),
    ];
    const movedIds = new Set<ThreadId>();
    const refusedIds = new Set<ThreadId>();
    const failed: Array<ThreadMoveFailure> = [];
    for (const thread of ordered) {
      if (movedIds.has(thread.id)) continue;
      // The parent's refusal already names why its children stay.
      if (isNested(thread) && refusedIds.has(thread.lineage.parentThreadId!)) {
        refusedIds.add(thread.id);
        continue;
      }
      const moved = yield* Effect.result(moveOne(thread.id, input.projectId));
      if (moved._tag === "Failure") {
        refusedIds.add(thread.id);
        failed.push({ threadId: thread.id, title: thread.title, reason: reasonOf(moved.failure) });
        continue;
      }
      for (const id of moved.success) movedIds.add(id);
    }
    yield* moveScheduledTasks([...movedIds], input.projectId);
    const archived = input.archive
      ? yield* archiveMoved(
          ordered.filter((thread) => movedIds.has(thread.id)),
          failed,
        )
      : 0;
    const left = yield* projectThreads(input.fromProjectId);
    return {
      projectId: input.projectId,
      moved: movedIds.size,
      archived,
      leftInSource: left.length,
      failed,
    } satisfies ThreadMoveToProjectResult;
  });

  const move = (
    input: ThreadMoveToProjectInput,
  ): Effect.Effect<ThreadMoveToProjectResult, ThreadMoveError> => {
    const archive = input.archive === true;
    if (input.threadId !== undefined && input.fromProjectId === undefined) {
      return moveThread({ threadId: input.threadId, projectId: input.projectId, archive });
    }
    if (input.fromProjectId !== undefined && input.threadId === undefined) {
      return moveProjectThreads({
        fromProjectId: input.fromProjectId,
        projectId: input.projectId,
        archive,
      });
    }
    return Effect.fail(
      new ThreadMoveError({ message: "Pass exactly one of threadId or fromProjectId." }),
    );
  };

  return { move };
});
