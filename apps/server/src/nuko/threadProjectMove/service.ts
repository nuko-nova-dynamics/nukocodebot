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

  /** Archives the threads still active. A parent's archive also takes its side chats. */
  const archiveAll = Effect.fn("ThreadProjectMove.archiveAll")(function* (
    threadIds: ReadonlyArray<ThreadId>,
    failed: Array<ThreadMoveFailure>,
  ) {
    for (const threadId of threadIds) {
      const current = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(fail(`Could not read thread ${threadId}.`)));
      if (current === null || current.deletedAt !== null || current.archivedAt !== null) continue;
      const archived = yield* Effect.result(
        threads.dispatch({
          type: "thread.archive",
          commandId: yield* newCommandId("archive"),
          threadId,
        }),
      );
      if (archived._tag === "Failure") {
        failed.push({ threadId, title: current.title, reason: reasonOf(archived.failure) });
      }
    }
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

  /** The thread, then its side chats and subagents among `threads`, nested ones too. */
  const familyOf = (
    root: OrchestrationV2ThreadShell,
    among: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const family = [root];
    const ids = new Set([root.id]);
    for (let index = 0; index < family.length; index += 1) {
      for (const thread of among) {
        if (isNested(thread) && thread.lineage.parentThreadId === family[index]!.id) {
          if (ids.has(thread.id)) continue;
          ids.add(thread.id);
          family.push(thread);
        }
      }
    }
    return family;
  };

  const unarchivedCount = (threadIds: ReadonlyArray<ThreadId>) =>
    unarchivedAmong(threadIds).pipe(Effect.map((ids) => ids.size));

  /** Moves one family, then archives it before the next one starts. */
  const moveFamily = Effect.fn("ThreadProjectMove.moveFamily")(function* (
    family: readonly [OrchestrationV2ThreadShell, ...ReadonlyArray<OrchestrationV2ThreadShell>],
    projectId: ProjectId,
    archive: boolean,
    failed: Array<ThreadMoveFailure>,
  ) {
    const root = family[0];
    const moved = yield* Effect.result(moveOne(root.id, projectId));
    if (moved._tag === "Failure") {
      return {
        moved: [] as ReadonlyArray<ThreadId>,
        archived: 0,
        refused: reasonOf(moved.failure),
      };
    }
    // The move may also carry a child created after the family was read.
    const ids = [...new Set([...family.map((thread) => thread.id), ...moved.success])];
    // Reported, not thrown: the threads have moved, and a retry would not find them in the source.
    const tasks = yield* Effect.result(
      scheduledTasks.moveThreadTasks({ threadIds: ids, projectId }),
    );
    if (tasks._tag === "Failure") {
      failed.push({
        threadId: root.id,
        title: root.title,
        reason: "Moved, but its scheduled tasks still belong to the old project.",
      });
    }
    if (!archive) return { moved: moved.success, archived: 0 };
    const active = yield* unarchivedCount(ids);
    yield* archiveAll(ids, failed);
    return { moved: moved.success, archived: active - (yield* unarchivedCount(ids)) };
  });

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
    const family = familyOf(thread, yield* projectThreads(thread.projectId));
    const failed: Array<ThreadMoveFailure> = [];
    const result = yield* moveFamily(
      family as [OrchestrationV2ThreadShell, ...OrchestrationV2ThreadShell[]],
      input.projectId,
      input.archive,
      failed,
    );
    if (result.refused !== undefined) {
      return yield* new ThreadMoveError({ message: result.refused });
    }
    return {
      projectId: input.projectId,
      moved: result.moved.length,
      archived: result.archived,
      failed,
    } satisfies ThreadMoveToProjectResult;
  });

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
    // Each move carries its side chats and subagents, so only the top of each family moves.
    const roots = source.filter(
      (thread) => !isNested(thread) || !inSource.has(thread.lineage.parentThreadId!),
    );
    const failed: Array<ThreadMoveFailure> = [];
    let moved = 0;
    let archived = 0;
    for (const root of roots) {
      const result = yield* moveFamily(
        familyOf(root, source) as [OrchestrationV2ThreadShell, ...OrchestrationV2ThreadShell[]],
        input.projectId,
        input.archive,
        failed,
      );
      if (result.refused !== undefined) {
        failed.push({ threadId: root.id, title: root.title, reason: result.refused });
      }
      moved += result.moved.length;
      archived += result.archived;
    }
    const left = yield* projectThreads(input.fromProjectId);
    return {
      projectId: input.projectId,
      moved,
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
