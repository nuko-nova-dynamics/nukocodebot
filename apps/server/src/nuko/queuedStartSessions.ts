import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2ProviderSession,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

type NukoCheckpointScope = Pick<
  OrchestrationV2CheckpointScope,
  "createdAt" | "cwd" | "kind" | "providerThreadId" | "runId"
>;
type NukoStoredCheckpointScope = { readonly cwd: string };

export const nukoQueuedStartSessions = Effect.fn("Nuko.queuedStartSessions")(function* <
  E,
  R,
  F,
>(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "worktreePath">;
  readonly storedCheckpointScope: NukoStoredCheckpointScope | undefined;
  readonly providerThreadId: ProviderThreadId;
  readonly queuedRunId: RunId;
  readonly checkpointScopes: ReadonlyArray<NukoCheckpointScope>;
  readonly providerSessions: ReadonlyArray<OrchestrationV2ProviderSession>;
  readonly resolveCwd: Effect.Effect<string | null | undefined, E, R>;
  readonly mapError: (cause: E) => F;
}) {
  const executionCwd =
    input.storedCheckpointScope !== undefined &&
    input.storedCheckpointScope.cwd === input.thread.worktreePath
      ? input.storedCheckpointScope.cwd
      : yield* input.resolveCwd.pipe(
          Effect.map((cwd) => cwd ?? input.thread.worktreePath ?? process.cwd()),
          Effect.mapError(input.mapError),
        );
  const priorScopes = input.checkpointScopes.filter(
    (scope) =>
      scope.providerThreadId === input.providerThreadId &&
      scope.kind === "root_run" &&
      scope.runId !== input.queuedRunId,
  );
  const recordedWorkspace =
    priorScopes.length > 0
      ? priorScopes.reduce((latest, scope) =>
          DateTime.toEpochMillis(scope.createdAt) > DateTime.toEpochMillis(latest.createdAt)
            ? scope
            : latest,
        ).cwd
      : input.storedCheckpointScope?.cwd;
  const workspaceMoved = recordedWorkspace !== undefined && recordedWorkspace !== executionCwd;
  const staleSessions = input.providerSessions.filter((session) => {
    if (session.status === "stopped" || session.status === "error") return false;
    if (session.cwd === executionCwd) return false;
    return recordedWorkspace !== undefined
      ? workspaceMoved
      : !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession;
  });
  const staleSessionIds = new Set(staleSessions.map((session) => session.id));
  return {
    executionCwd: () => executionCwd,
    staleSessions: () => staleSessions,
    reuseProviderSessionId: (sessionId: ProviderSessionId | null) =>
      sessionId !== null && !staleSessionIds.has(sessionId) ? sessionId : null,
    detachReason: (sessionId: ProviderSessionId, fallback: string) =>
      staleSessionIds.has(sessionId) ? "Workspace changed." : fallback,
  };
});
