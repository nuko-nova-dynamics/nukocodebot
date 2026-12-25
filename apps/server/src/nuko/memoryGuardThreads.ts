import { CommandId, MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { MemoryGuardThreads } from "./memoryGuard.ts";
import { nukoIsOwnerMessage } from "./ownerMessage.ts";

export const memoryStopNote = Effect.fn("MemoryGuard.stopNote")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadShell">,
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  return shell?.lastErrorCode === "oom_kill" && shell.lastError ? ` ${shell.lastError}` : "";
});

const continuedRunId = (run: OrchestrationV2Run) =>
  (run.restartBackgroundWorkOnly === true ? undefined : run.restartContinuationOfRunId) ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

const isAnsweringOwner = Effect.fn("MemoryGuard.isAnsweringOwner")(function* (
  threads: Pick<ThreadManagementService["Service"], "getThreadShell" | "getThreadRecords">,
  threadId: ThreadId,
) {
  const running = (yield* threads.getThreadShell(threadId))?.activeRunId;
  if (running === null) return false;
  const read = new Set<RunId>();
  let runId = running;
  while (runId !== undefined && !read.has(runId)) {
    read.add(runId);
    const { runs, messages } = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    });
    if (messages.some(nukoIsOwnerMessage)) return true;
    const run = runs.find(({ id }) => id === runId);
    if (run === undefined || !messages.some(({ id }) => id === run.userMessageId)) return undefined;
    runId = continuedRunId(run);
    if (runId === undefined) {
      const shell = yield* threads.getThreadShell(threadId);
      return shell?.activeRunId === running ? false : undefined;
    }
  }
  return undefined;
});

const orUnknown = <A, E, R>(lookup: Effect.Effect<A, E, R>) =>
  lookup.pipe(
    Effect.timeout("2 seconds"),
    Effect.catchCause(() => Effect.undefined),
  );

export const makeMemoryGuardThreads = (
  threads: Pick<
    ThreadManagementService["Service"],
    "getThreadShell" | "getThreadRecords" | "sendToThread"
  >,
): MemoryGuardThreads => ({
  rank: Effect.fn("MemoryGuard.rank")(function* (threadId) {
    const id = ThreadId.make(threadId);
    const isBot = Effect.map(threads.getThreadShell(id), (shell) =>
      shell === null ? undefined : nukoIsBot(shell),
    );
    const known = yield* Effect.all(
      { isBot: orUnknown(isBot), answersOwner: orUnknown(isAnsweringOwner(threads, id)) },
      { concurrency: "unbounded" },
    );
    if (known.answersOwner === false && known.isBot !== undefined) {
      return known.isBot ? "bot" : "worker";
    }
    return known.answersOwner === undefined && known.isBot === false ? "unread worker" : "owner";
  }),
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
