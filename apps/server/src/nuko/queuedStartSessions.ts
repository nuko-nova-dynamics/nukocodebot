import type { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderSession,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

type NukoRun = Pick<
  OrchestrationV2Run,
  "completedAt" | "nukoExecutionCwd" | "ordinal" | "startedAt" | "status"
>;
type NukoStoredCheckpointScope = { readonly cwd: string };

const nukoLastExecutedWorkspace = (runs: ReadonlyArray<NukoRun>): string | undefined => {
  let latest: NukoRun | undefined;
  for (const run of runs) {
    if (run.status === "queued" || run.startedAt === null) continue;
    if (latest === undefined || runRanAfter(run, latest)) latest = run;
  }
  return latest?.nukoExecutionCwd;
};

export const nukoQueuedStartSessions = Effect.fn("Nuko.queuedStartSessions")(function* <
  E,
  R,
  F,
>(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "worktreePath">;
  readonly storedCheckpointScope: NukoStoredCheckpointScope | undefined;
  readonly runs: ReadonlyArray<NukoRun>;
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
  const recordedWorkspace = nukoLastExecutedWorkspace(input.runs);
  const staleSessions = input.providerSessions.filter((session) => {
    if (session.status === "stopped" || session.status === "error") return false;
    if (recordedWorkspace !== undefined) return recordedWorkspace !== executionCwd;
    return (
      session.cwd !== executionCwd &&
      !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
    );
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
