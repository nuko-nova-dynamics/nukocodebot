import type { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot, nukoReportsUpTo } from "@t3tools/contracts/nuko";
import type { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import type { Routine, RoutineError } from "@t3tools/contracts/nuko/routines";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { PullRequestService } from "../../pullRequest/PullRequestService.ts";
import { nukoClip } from "../botChat/clip.ts";
import { nukoAttestedTurn, nukoCallerRunFor, nukoOpenAnswersOwnTurn } from "../botTurnNote.ts";
import { nukoBotCheckBackHandler } from "../checkBacks/tool.ts";
import { heartbeatMaintenanceView } from "../maintenanceStatus.ts";
import { nukoBotHistorySearchHandler } from "../memory/historySearch.ts";
import { isMorningBrief, nukoBriefForBots } from "../morningBrief.ts";
import { isVoiceCheck } from "../voice/check.ts";
import { nukoBotKnowledgeHandler, nukoBotRecipeHandler, nukoBotRsiHandler } from "../rsi/tools.ts";
import { nukoBotRoutineProgramHandler } from "../script/tool.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import { readingBotOf } from "./heartbeatCaller.ts";
import * as RoutineService from "./RoutineService.ts";
import { type RoutineSummary, RoutineToolCatalog, RoutineToolkit } from "./tools.ts";

const notABot = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Only a Bot has routines.",
});

const routineFailure = (error: RoutineError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

/** The calling thread, while it is a live Bot. Checked on every call; listing only hides. */
const callerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = scope.thread;
  if (thread === undefined || thread.subagent === true) return yield* notABot;
  const bots = yield* BotService.BotService;
  if (!(yield* bots.isBot(thread.threadId))) return yield* notABot;
  return thread.threadId;
});

/** The live Bot a read answers for: the calling Bot, or the Bot whose heartbeat calls. */
const readerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const botThreadId = readingBotOf(scope.thread);
  if (botThreadId === undefined) return yield* notABot;
  const bots = yield* BotService.BotService;
  if (!(yield* bots.isBot(botThreadId))) return yield* notABot;
  return botThreadId;
});

/** Whether `botId` reports to live Bot `managerId`, directly or through other Bots. */
const reportsUpTo = Effect.fn("RoutineTools.reportsUpTo")(function* (
  botId: ThreadId,
  managerId: ThreadId,
  bots: BotService.BotService["Service"],
  threads: ThreadManagementService.ThreadManagementService["Service"],
) {
  if (managerId === botId) return false;
  const others = yield* bots.otherBots(managerId);
  if (!others.some((other) => other.threadId === botId)) return false;
  const shells = yield* Effect.forEach(
    [managerId, ...others.map((other) => other.threadId)],
    (id) => threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null)),
    { concurrency: 8 },
  );
  const roster = shells.filter(
    (shell): shell is NonNullable<typeof shell> =>
      shell !== null && shell.deletedAt === null && shell.archivedAt === null && nukoIsBot(shell),
  );
  return nukoReportsUpTo(botId, managerId, roster);
});

/**
 * A Bot's save: applies a faster rate or enables a nightly dream at once only in a turn the owner's
 * own message started.
 */
const botActor = Effect.fn("RoutineTools.botActor")(function* (botThreadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const run = yield* nukoCallerRunFor(threads, botThreadId);
  const turn = run === null ? undefined : yield* nukoAttestedTurn(threads, botThreadId, run);
  const ownerMessageId = turn?.ownerMessageId ?? null;
  return ownerMessageId === null
    ? {
        kind: "bot" as const,
        answerCountsNext: nukoOpenAnswersOwnTurn(threads, botThreadId, run).pipe(
          Effect.provideContext(yield* Effect.context<never>()),
        ),
      }
    : { kind: "bot" as const, ownerMessageId };
});

const routineById = Effect.fn("RoutineTools.routineById")(function* (id: ScheduledTaskId) {
  const routines = yield* RoutineService.RoutineService;
  return (yield* routines
    .list()
    .pipe(Effect.orElseSucceed(() => ({ routines: [] })))).routines.find(
    (routine) => routine.task.id === id,
  );
});

const watcherFailure = (error: WatcherService.WatcherError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const summarize = Effect.fn("RoutineTools.summarize")(function* (
  routine: Routine,
  options?: { readonly includeWebhookUrl?: boolean | undefined },
) {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const watchers = yield* WatcherService.WatcherService;
  const { task } = routine;
  const brief = yield* isMorningBrief(yield* SqlClient.SqlClient, task.id).pipe(
    Effect.orElseSucceed(() => true),
  );
  const watcher = (yield* watchers.list().pipe(Effect.orElseSucceed(() => []))).find(
    (candidate) => candidate.taskId === task.id,
  );
  const summary: RoutineSummary = {
    routineId: task.id,
    title: task.title,
    prompt: task.prompt,
    paused: !task.enabled,
    schedule: task.schedule,
    projectId: (yield* folders.isScratchProject(task.projectId)) ? null : task.projectId,
    nextRunAt: task.nextRunAt,
    lastRunAt: task.lastRunAt,
    lastRunStatus: routine.recentRuns?.[0]?.state === "skipped" ? "skipped" : task.lastRunStatus,
    lastResult:
      brief && routine.lastResult !== null
        ? nukoBriefForBots(routine.lastResult)
        : routine.lastResult,
    waitingForUser: routine.pendingChange !== null,
    memoryTools: routine.memoryTools ?? false,
    pauseWhenAway: routine.pauseWhenAway ?? false,
    pauseWhenAwayIsDefault: routine.pauseWhenAwayIsDefault ?? true,
    pausedWhileAway: routine.pausedWhileAway ?? false,
    ...(routine.webhookEveryMs === undefined
      ? {}
      : {
          minIntervalMinutes:
            routine.webhookEveryMs === null ? null : Math.round(routine.webhookEveryMs / 60_000),
        }),
    ...(routine.approval == null || !routine.fastApproved ? {} : { approval: routine.approval }),
    ...(routine.disabledReason !== null
      ? { note: routine.disabledReason }
      : routine.lastSkip !== null &&
          (task.lastRunAt === null || routine.lastSkip.at >= task.lastRunAt)
        ? { note: `Last occurrence skipped: ${routine.lastSkip.reason}` }
        : {}),
    ...(options?.includeWebhookUrl === false || task.webhook?.url == null
      ? {}
      : { webhookUrl: task.webhook.url }),
    ...(watcher === undefined
      ? {}
      : {
          watcher: {
            source: watcher.source,
            filters: watcher.filters,
            dailyCap: watcher.dailyCap,
            runsToday: watcher.runsToday,
            lastPollAt: watcher.lastPollAt,
            lastDeliveryAt: watcher.lastDeliveryAt,
            lastError: watcher.lastError,
          },
        }),
    ...(routine.kind === "heartbeat" ? { heartbeat: true as const } : {}),
    ...(routine.kind === "dream" ? { dream: true as const } : {}),
    ...(routine.ownModel === true ? { ownModel: task.modelSelection } : {}),
    ...(routine.fallbackModel === undefined ? {} : { fallbackModel: routine.fallbackModel }),
  };
  return summary;
});

/** Check the actual registrations as the worker, including deferred tools. */
const promptWarning = Effect.fn("RoutineTools.promptWarning")(function* (routine: Routine) {
  const pending = routine.pendingChange;
  const prompt = pending?.prompt ?? routine.task.prompt;
  const names = new Set(
    prompt.replace(/\bmcp__t3[-_]code__/gu, "").match(/\b[a-z][a-z0-9]*_[a-z0-9_]+\b/gu),
  );
  if (names.size === 0) return;
  const mentioned = (yield* RoutineToolCatalog)().filter(({ name }) => names.has(name));
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (!scope.thread) return;
  const sql = yield* SqlClient.SqlClient;
  const toolFree =
    routine.kind === "dream" ||
    (yield* isMorningBrief(sql, routine.task.id).pipe(Effect.orElseSucceed(() => true))) ||
    (yield* isVoiceCheck(sql, routine.task.id).pipe(Effect.orElseSucceed(() => true)));
  const memoryTools = pending?.memoryTools ?? routine.memoryTools;
  const pullRequests = yield* Effect.serviceOption(PullRequestService);
  const forge =
    Option.isSome(pullRequests) && !toolFree && mentioned.some(({ needsForge }) => needsForge)
      ? pending?.projectId === null
        ? false
        : yield* pullRequests.value
            .servesProject(pending?.projectId ?? routine.task.projectId)
            .pipe(
              // Match MCP discovery. An unanswered lookup must not hold up a completed save.
              Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(true) }),
            )
      : true;
  const unavailable = yield* Effect.sync(() => {
    const missing = new Set([...names].filter((name) => name.startsWith("t3_")));
    for (const { name, enabled } of mentioned) {
      if (toolFree || !enabled()) missing.add(name);
      else missing.delete(name);
    }
    return [...missing];
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      ...scope,
      forge,
      thread: {
        ...scope.thread,
        bot: false,
        heartbeatOf: routine.kind === "heartbeat" ? routine.botThreadId : undefined,
        routineMemoryOf: memoryTools ? routine.botThreadId : undefined,
      },
    }),
  );
  return unavailable.length === 0
    ? undefined
    : `Runs won't have these tools: ${unavailable.join(", ")}.`;
});

export const layer = McpToolAccess.toLayer(
  RoutineToolkit,
  Effect.map(heartbeatMaintenanceView, (seenByHeartbeat) => ({
    t3_bot_routine_list: McpToolAccess.readsAsCaller(({ botThreadId: requestedBotId }) =>
      Effect.gen(function* () {
        const callerId = yield* readerBot;
        const targetBotId = requestedBotId ?? callerId;
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        if (targetBotId !== callerId) {
          if (thread?.heartbeatOf !== undefined || thread?.routineMemoryOf !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "A routine can only list its own Bot's routines.",
            });
          }
          const bots = yield* BotService.BotService;
          const threads = yield* ThreadManagementService.ThreadManagementService;
          if (!(yield* reportsUpTo(targetBotId, callerId, bots, threads))) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: `Bot ${targetBotId} does not report to you, so you can't list its routines.`,
            });
          }
        }
        const routines = yield* RoutineService.RoutineService;
        const { routines: all } = yield* routines.list().pipe(Effect.mapError(routineFailure));
        // A heartbeat does not get the catch-up result its snapshot leaves out; the routine stays,
        // since a change can still wait for the owner.
        const hidden =
          targetBotId === callerId ? (yield* seenByHeartbeat(thread))?.hiddenRuns : undefined;
        const own = all.filter((routine) => routine.botThreadId === targetBotId);
        const includeWebhookUrl = targetBotId === callerId && thread?.routineMemoryOf === undefined;
        return {
          routines: yield* Effect.forEach(own, (routine) =>
            summarize(routine, { includeWebhookUrl }).pipe(
              Effect.map((summary) =>
                routine.lastResult !== null && hidden?.has(routine.lastResult.threadId) === true
                  ? {
                      ...summary,
                      lastResult: null,
                      note: [summary.note, "Its last result was already reported."]
                        .filter((line) => line !== undefined)
                        .join(" "),
                    }
                  : summary,
              ),
            ),
          ),
        };
      }),
    ),
    t3_bot_routine_save: McpToolAccess.actsAsCaller(
      ({
        botThreadId: requestedBotId,
        routineId,
        paused,
        heartbeat,
        dream,
        minIntervalMinutes,
        ...fields
      }) =>
        Effect.gen(function* () {
          const callerId = yield* callerBot;
          const targetBotId = requestedBotId ?? callerId;
          const isOtherBot = targetBotId !== callerId;
          if (isOtherBot) {
            const bots = yield* BotService.BotService;
            const threads = yield* ThreadManagementService.ThreadManagementService;
            if (!(yield* reportsUpTo(targetBotId, callerId, bots, threads))) {
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: `Bot ${targetBotId} does not report to you, so you can't change its routines.`,
              });
            }
            const hasModelChange =
              fields.modelSelection !== undefined || fields.fallbackModelSelection !== undefined;
            const hasNonModelField =
              paused !== undefined ||
              heartbeat !== undefined ||
              dream !== undefined ||
              minIntervalMinutes !== undefined ||
              fields.title !== undefined ||
              fields.prompt !== undefined ||
              fields.schedule !== undefined ||
              fields.projectId !== undefined ||
              fields.memoryTools !== undefined ||
              fields.pauseWhenAway !== undefined;
            if (routineId === undefined || !hasModelChange || hasNonModelField) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "For another Bot's routine, pass routineId and only modelSelection or fallbackModelSelection.",
              });
            }
          }
          if (heartbeat === true && dream === true) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Choose either heartbeat or dream, not both.",
            });
          }
          const routines = yield* RoutineService.RoutineService;
          const before = routineId === undefined ? undefined : yield* routineById(routineId);
          const routine = yield* routines
            .save(
              {
                ...fields,
                id: routineId,
                botThreadId: targetBotId,
                ...(paused === undefined ? {} : { enabled: !paused }),
                ...(heartbeat === true
                  ? { kind: "heartbeat" as const }
                  : dream === true
                    ? { kind: "dream" as const }
                    : {}),
                ...(minIntervalMinutes === undefined
                  ? {}
                  : { webhookEveryMs: minIntervalMinutes * 60_000 }),
              },
              isOtherBot ? { kind: "bot" as const } : yield* botActor(callerId),
            )
            .pipe(Effect.mapError(routineFailure));
          const warning = yield* promptWarning(routine);
          return {
            ...(yield* summarize(routine, { includeWebhookUrl: !isOtherBot })),
            ...(warning === undefined ? {} : { warning }),
            nukoChat: routineChatEvent(before, routine),
          };
        }),
    ),
    t3_bot_routine_watch: McpToolAccess.actsAsCaller(
      ({ routineId, source, filters, dailyCap, remove, minIntervalMinutes }) =>
        Effect.gen(function* () {
          const botThreadId = yield* callerBot;
          // Read at entry: the watcher's source I/O can outlast this turn.
          const actor = yield* botActor(botThreadId);
          const before = yield* routineById(routineId);
          const watchers = yield* WatcherService.WatcherService;
          if (remove === true) {
            yield* watchers
              .remove({ taskId: routineId, botThreadId })
              .pipe(Effect.mapError(watcherFailure));
          } else {
            const current = (yield* watchers.list().pipe(Effect.mapError(watcherFailure))).find(
              (watcher) => watcher.taskId === routineId && watcher.botThreadId === botThreadId,
            );
            const chosen = source ?? current?.source;
            if (chosen === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Name a source to start watching.",
              });
            }
            yield* watchers
              .save({ taskId: routineId, botThreadId, source: chosen, filters, dailyCap })
              .pipe(Effect.mapError(watcherFailure));
          }
          const routines = yield* RoutineService.RoutineService;
          if (minIntervalMinutes !== undefined && remove !== true) {
            const routine = yield* routines
              .save(
                { id: routineId, botThreadId, webhookEveryMs: minIntervalMinutes * 60_000 },
                actor,
              )
              .pipe(Effect.mapError(routineFailure));
            return { ...(yield* summarize(routine)), nukoChat: routineChatEvent(before, routine) };
          }
          const routine = (yield* routines
            .list()
            .pipe(Effect.mapError(routineFailure))).routines.find(
            (candidate) => candidate.task.id === routineId,
          );
          if (routine === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "This Bot has no routine with that id.",
            });
          }
          return yield* summarize(routine);
        }),
    ),
    t3_bot_check_back: nukoBotCheckBackHandler,
    t3_bot_history_search: nukoBotHistorySearchHandler,
    t3_bot_rsi: nukoBotRsiHandler,
    t3_bot_knowledge: nukoBotKnowledgeHandler,
    t3_bot_recipe: nukoBotRecipeHandler,
    t3_bot_routine_program: nukoBotRoutineProgramHandler,
  })),
);

/** The line the Bot's chat shows for a save: what changed, as the owner would ask about it. */
export const routineChatEvent = (
  before: Routine | undefined,
  after: Routine & { readonly createdRequestId?: string },
): Extract<NukoBotChatEvent, { readonly kind: "routine" }> => {
  // Only the save that made a request shows its card, even when another save raced it.
  const waiting = after.pendingChange !== null && after.createdRequestId !== undefined;
  const action = waiting
    ? "waiting"
    : before === undefined
      ? "created"
      : before.task.enabled && !after.task.enabled
        ? "paused"
        : !before.task.enabled && after.task.enabled
          ? "resumed"
          : "changed";
  return {
    kind: "routine",
    action,
    routineId: after.task.id,
    title: nukoClip(after.pendingChange?.title ?? after.task.title, 300),
    ...(waiting && after.pendingChange !== null
      ? {
          requestedAt: after.pendingChange.requestedAt,
          ...(after.pendingChange.requestId === undefined
            ? {}
            : { requestId: after.pendingChange.requestId }),
        }
      : {}),
  };
};
