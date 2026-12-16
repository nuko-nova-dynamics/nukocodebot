import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderSession,
  ProviderSessionId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

type NukoCheckpointScope = { readonly cwd: string };

export const nukoQueuedStartSessions = Effect.fn("Nuko.queuedStartSessions")(function* <
  E,
  R,
  F,
>(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "worktreePath">;
  readonly storedCheckpointScope: NukoCheckpointScope | undefined;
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
  const staleSessions = input.providerSessions.filter(
    (session) =>
      session.status !== "stopped" && session.status !== "error" && session.cwd !== executionCwd,
  );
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
