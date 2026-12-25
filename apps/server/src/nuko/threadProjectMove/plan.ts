import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";

/** A thread the move would carry, and whether it still has unfinished runs or open requests. */
export interface ThreadProjectMoveMember {
  readonly thread: OrchestrationV2AppThread;
  readonly busy: boolean;
}

/**
 * The threads `thread.project.move` rewrites, as they are after the move, or why it refuses. `family` is the thread first,
 * then its live side chats and subagents, nested ones too. Members already in the project are
 * left alone, so a retry moves only what is left.
 */
export function nukoPlanThreadProjectMove(input: {
  readonly projectId: ProjectId;
  readonly target:
    | { readonly workspaceRoot: string; readonly deletedAt: unknown; readonly archivedAt?: unknown }
    | undefined;
  /** Each member's current project folder, where a thread without a worktree works. */
  readonly sourceRoots: ReadonlyMap<ProjectId, string>;
  readonly parent: OrchestrationV2AppThread | null;
  readonly family: readonly [ThreadProjectMoveMember, ...ReadonlyArray<ThreadProjectMoveMember>];
}): { readonly refused: string } | { readonly moved: ReadonlyArray<OrchestrationV2AppThread> } {
  const thread = input.family[0].thread;
  if (thread.deletedAt !== null) return { refused: "is deleted." };
  // Projects belong to one server, so a project from another server is not found here either.
  if (input.target === undefined || input.target.deletedAt !== null) {
    return {
      refused: `cannot move to project ${input.projectId}: no such project on this server.`,
    };
  }
  if (input.target.archivedAt != null) {
    return { refused: `cannot move to archived project ${input.projectId}. Unarchive it first.` };
  }
  if (nukoIsBot(thread, true)) {
    return { refused: "is a Bot, which keeps its project. Set its home project on its page." };
  }
  const nested = thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat;
  // A child moves with its parent, so the two never end up in different projects.
  if (
    nested &&
    input.parent !== null &&
    input.parent.deletedAt === null &&
    input.parent.projectId !== input.projectId
  ) {
    return {
      refused: `moves with its parent thread ${input.parent.id}. Move that thread instead.`,
    };
  }
  const moving = input.family.filter((member) => member.thread.projectId !== input.projectId);
  const busy = moving.find((member) => member.busy);
  if (busy !== undefined) {
    return {
      refused:
        busy.thread.id === thread.id
          ? "still has work in progress. Finish or stop it first."
          : `has a subagent or side chat (${busy.thread.id}) with work in progress. Finish or stop it first.`,
    };
  }
  const targetRoot = input.target.workspaceRoot;
  return {
    moved: moving.map(({ thread: member }) => {
      const root = input.sourceRoots.get(member.projectId);
      // A thread without a worktree works in its project's folder; it keeps working there.
      return member.worktreePath === null && root !== undefined && root !== targetRoot
        ? { ...member, worktreePath: root }
        : member;
    }),
  };
}
