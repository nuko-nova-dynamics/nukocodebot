import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  nukoIsBot,
  type OrchestrationV2AppThread,
  type ProviderInstanceId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { nukoBotWakeRun } from "../nuko/botCompaction.ts"; // nuko:

/**
 * Beta: when a run completes on a Claude instance set to compact before the
 * cache expires, waits until shortly before its prompt cache expires and sends
 * `/compact` as a visible T3 Code turn. Timers live in
 * memory, so a server restart skips compactions that were still waiting.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const claudeInstanceOf = (
    current: Pick<ServerSettingsValue, "providerInstances">,
    providerInstanceId: ProviderInstanceId,
  ) =>
    Object.hasOwn(current.providerInstances, providerInstanceId)
      ? current.providerInstances[providerInstanceId]?.driver === "claudeAgent"
      : providerInstanceId === "claudeAgent";

  const readRecords = (
    thread: Pick<OrchestrationV2AppThread, "id" | "activeProviderThreadId">,
    runId: RunId,
  ) => {
    const activeProviderThreadIds =
      thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
    return projections.getThreadRecords(
      thread.id,
      [
        "runs",
        "messages",
        "providerThreads",
        "providerTurns",
        "runtimeRequests",
        "turnItems",
        "contextTransfers",
      ],
      {
        messageRunIds: [runId],
        turnItemStatuses: ["pending", "running", "waiting"],
        // The latest run, active runs that hold background work, and rolled-back runs whose
        // items it ignores.
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
        includeLatestRun: true,
        // Without an active provider thread there is no session to compact.
        providerThreadIds: activeProviderThreadIds,
        providerTurnThreadIds: activeProviderThreadIds,
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
    );
  };

  const dispatchCompaction = (threadId: ThreadId, runId: RunId) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      // One compaction per completed run, even across duplicate events.
      commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
      messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
      threadId,
      text: IDLE_COMPACTION_TEXT,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      idleCompaction: "beforeCacheExpires",
      dispatchMode: { type: "start_immediately" },
    });

  // nuko: a Bot's chat compacts as soon as a turn leaves it above the ceiling, busy or not.
  const compactAboveCeiling = Effect.fn("IdleCompactionService.compactAboveCeiling")(
    function* (threadId: ThreadId, runId: RunId) {
      const current = yield* settings.getSettings;
      const ceiling = current.nukoBotCompactAboveTokens;
      if (ceiling === 0) return;
      const thread = yield* projections.getThread(threadId);
      if (
        !nukoIsBot(thread, true) ||
        !claudeInstanceOf(current, thread.providerInstanceId) ||
        !resolveProjectProviderInstanceEnabled(current, thread.projectId, thread.providerInstanceId)
      )
        return;
      const window = idleCompactionWindow(
        yield* readRecords(thread, runId),
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      if (window?.runId !== runId || window.usedTokens <= ceiling) return;
      yield* dispatchCompaction(threadId, runId);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("ceiling compaction skipped", { threadId, cause }),
        ),
      ),
  );

  // nuko: a Bot's deadline from its last turn that was not a wake, kept while wake turns run.
  const deadlines = new Map<ThreadId, number>();

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId, inheritedDeadlineMs?: number) {
      let runId = completedRunId;
      let deadlineMs = inheritedDeadlineMs;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const claudeInstance = claudeInstanceOf(current, thread.providerInstanceId);
        if (
          !claudeInstance ||
          resolveIdleCompaction(current, thread.providerInstanceId) !== "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const records = yield* readRecords(thread, runId);
        if (
          resolveIdleCompaction(current, records.thread.providerInstanceId) !==
            "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== runId) return;
        deadlineMs = Math.min(deadlineMs ?? window.startMs, window.startMs);
        deadlines.set(threadId, deadlineMs);
        if (nowMs < deadlineMs) {
          yield* Effect.sleep(Duration.millis(deadlineMs - nowMs));
          continue;
        }
        deadlines.delete(threadId);
        yield* dispatchCompaction(threadId, runId);
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? compactAboveCeiling(event.threadId, event.payload.id).pipe(
              Effect.andThen(nukoBotWakeRun(projections, event.threadId, event.payload)),
              // nuko: a wake turn's end checks the kept deadline at once instead of restarting it.
              Effect.flatMap((wake) => {
                if (!wake) deadlines.delete(event.threadId);
                return FiberMap.run(
                  timers,
                  event.threadId,
                  compactWhenDue(
                    event.threadId,
                    event.payload.id,
                    wake ? deadlines.get(event.threadId) : undefined,
                  ),
                );
              }),
            )
          : Effect.void,
      ),
    );
    // nuko: Recovery arms the same timer as a live completion, so a restart no longer skips them.
    return (threadId: ThreadId, runId: RunId) =>
      FiberMap.run(timers, threadId, compactWhenDue(threadId, runId));
  });
  return { start };
});
