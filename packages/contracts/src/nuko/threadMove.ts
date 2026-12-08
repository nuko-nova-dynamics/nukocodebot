import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, EnvironmentAuthorizationError } from "../auth.ts";
import { NonNegativeInt, ProjectId, ThreadId } from "../baseSchemas.ts";

export const NUKO_THREAD_MOVE_WS_METHODS = {
  threadsMoveToProject: "nuko.threads.moveToProject",
} as const;

/**
 * Moves one thread, or every thread of `fromProjectId`, to project `projectId` on the same
 * server. Side chats and subagents move with their thread. Folders, branches, archive state and
 * history stay; `archive` also archives every moved thread.
 */
export const ThreadMoveToProjectInput = Schema.Struct({
  projectId: ProjectId.annotate({ description: "The project the threads move to." }),
  threadId: Schema.optional(
    ThreadId.annotate({ description: "One thread to move, with its subagents and side chats." }),
  ),
  fromProjectId: Schema.optional(
    ProjectId.annotate({ description: "Move every thread of this project instead." }),
  ),
  archive: Schema.optional(
    Schema.Boolean.annotate({ description: "Also archive every moved thread." }),
  ),
});
export type ThreadMoveToProjectInput = typeof ThreadMoveToProjectInput.Type;

export const ThreadMoveFailure = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  reason: Schema.String,
});
export type ThreadMoveFailure = typeof ThreadMoveFailure.Type;

export const ThreadMoveToProjectResult = Schema.Struct({
  projectId: ProjectId,
  /** Threads now in `projectId` that were elsewhere, subagents and side chats included. */
  moved: NonNegativeInt,
  /** Moved threads this call archived. */
  archived: NonNegativeInt,
  /** With `fromProjectId`: threads still in that project, which a delete without force refuses. */
  leftInSource: Schema.optional(NonNegativeInt),
  failed: Schema.Array(ThreadMoveFailure),
});
export type ThreadMoveToProjectResult = typeof ThreadMoveToProjectResult.Type;

export class ThreadMoveError extends Schema.TaggedError<ThreadMoveError>()("ThreadMoveError", {
  message: Schema.String,
}) {}

export const NUKO_THREAD_MOVE_RPCS = [
  Rpc.make(NUKO_THREAD_MOVE_WS_METHODS.threadsMoveToProject, {
    payload: ThreadMoveToProjectInput,
    success: ThreadMoveToProjectResult,
    error: Schema.Union([ThreadMoveError, EnvironmentAuthorizationError]),
  }),
] as const;

export const NUKO_THREAD_MOVE_RPC_SCOPES = {
  [NUKO_THREAD_MOVE_WS_METHODS.threadsMoveToProject]: AuthOrchestrationOperateScope,
} as const;

export const NUKO_THREAD_MOVE_RPC_AGGREGATES = {
  [NUKO_THREAD_MOVE_WS_METHODS.threadsMoveToProject]: "orchestration",
} as const;
