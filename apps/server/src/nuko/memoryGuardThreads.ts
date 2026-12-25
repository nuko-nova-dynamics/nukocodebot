import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerTurn } from "./callerTurn.ts";
import type { MemoryGuardThreads } from "./memoryGuard.ts";

export const memoryStopNote = Effect.fn("MemoryGuard.stopNote")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadShell">,
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  return shell?.lastErrorCode === "oom_kill" && shell.lastError ? ` ${shell.lastError}` : "";
});

export const makeMemoryGuardThreads = (
  threads: Pick<
    ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "sendToThread"
  >,
): MemoryGuardThreads => ({
  rank: Effect.fn("MemoryGuard.rank")(
    function* (threadId) {
      const id = ThreadId.make(threadId);
      let readFailed = false;
      const noteFailure = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        Effect.tapError(read, () =>
          Effect.sync(() => {
            readFailed = true;
          }),
        );
      const { shell, turn } = yield* Effect.all(
        {
          shell: threads.getThreadShell(id).pipe(Effect.timeout("2 seconds")),
          turn: nukoCallerTurn(
            {
              getThreadShell: (...args) => threads.getThreadShell(...args).pipe(noteFailure),
              getThreadRecords: (...args) => threads.getThreadRecords(...args).pipe(noteFailure),
            },
            id,
          ).pipe(
            Effect.timeout("2 seconds"),
            Effect.orElseSucceed(() => undefined),
          ),
        },
        { concurrency: "unbounded" },
      );
      if (turn?.someByOwner) return "owner" as const;
      const isBot = shell === null || nukoIsBot(shell);
      const originUnread =
        shell !== null && shell.activeRunId !== null && (readFailed || turn?.runId == null);
      if (originUnread) return isBot ? ("owner" as const) : ("unread worker" as const);
      return isBot ? ("bot" as const) : ("worker" as const);
    },
    Effect.orElseSucceed(() => "owner" as const),
  ),
  waitsOnBackgroundWork: Effect.fn("MemoryGuard.waitsOnBackgroundWork")(
    function* (threadId) {
      const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
      return (
        shell !== null &&
        shell.activeRunId === null &&
        (shell.pendingBackgroundTasks ?? []).length > 0
      );
    },
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => false),
  ),
  tell: Effect.fn("MemoryGuard.tell")(
    function* (threadId, stopped) {
      const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
      if (shell === null || shell.deletedAt !== null) return;
      const unique = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
        Effect.provide(SecureRandom.layerWebCrypto),
      );
      const send = (mode: "steer" | "queue") =>
        threads.sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`nuko-memory-guard:${unique}`),
          threadId: shell.id,
          messageId: MessageId.make(`nuko-memory-guard:${unique}`),
          text: `[Stopped to save memory]\n${stopped}`,
          notification: { source: { kind: "system" }, outcome: "failed", summary: stopped },
          attachments: [],
          mode,
          createdBy: "agent",
          creationSource: "server",
        });
      yield* send("steer").pipe(
        Effect.catchTags({ OrchestratorSteerBlockedByQuestionError: () => send("queue") }),
      );
    },
    Effect.ignoreCause({ log: true }),
  ),
});
