import {
  type NukoBotChatEvent,
  OrchestratorMcpFailure,
  type Routine,
  type RoutineError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { nukoClip } from "../botChat/clip.ts";
import * as WatcherService from "../watchers/WatcherService.ts";
import * as RoutineService from "./RoutineService.ts";
import { type RoutineSummary, RoutineToolkit } from "./tools.ts";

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

const watcherFailure = (error: WatcherService.WatcherError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

const summarize = Effect.fn("RoutineTools.summarize")(function* (routine: Routine) {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const watchers = yield* WatcherService.WatcherService;
  const { task } = routine;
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
    lastRunStatus: task.lastRunStatus,
    lastResult: routine.lastResult,
    waitingForUser: routine.pendingChange !== null,
    ...(routine.disabledReason !== null
      ? { note: routine.disabledReason }
      : routine.lastSkip !== null &&
          (task.lastRunAt === null || routine.lastSkip.at >= task.lastRunAt)
        ? { note: `Last occurrence skipped: ${routine.lastSkip.reason}` }
        : {}),
    ...(task.webhook?.url == null ? {} : { webhookUrl: task.webhook.url }),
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
  };
  return summary;
});

export const layer = McpToolAccess.toLayer(RoutineToolkit, {
  t3_bot_routine_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const botThreadId = yield* callerBot;
      const routines = yield* RoutineService.RoutineService;
      const { routines: all } = yield* routines.list().pipe(Effect.mapError(routineFailure));
      const own = all.filter((routine) => routine.botThreadId === botThreadId);
      return { routines: yield* Effect.forEach(own, summarize) };
    }),
  ),
  t3_bot_routine_save: McpToolAccess.actsAsCaller(({ routineId, paused, heartbeat, ...fields }) =>
    Effect.gen(function* () {
      const botThreadId = yield* callerBot;
      const routines = yield* RoutineService.RoutineService;
      const before =
        routineId === undefined
          ? undefined
          : (yield* routines
              .list()
              .pipe(Effect.orElseSucceed(() => ({ routines: [] })))).routines.find(
              (routine) => routine.task.id === routineId,
            );
      const routine = yield* routines
        .save(
          {
            ...fields,
            id: routineId,
            botThreadId,
            ...(paused === undefined ? {} : { enabled: !paused }),
            ...(heartbeat === true ? { kind: "heartbeat" as const } : {}),
          },
          { kind: "bot" },
        )
        .pipe(Effect.mapError(routineFailure));
      return { ...(yield* summarize(routine)), nukoChat: routineChatEvent(before, routine) };
    }),
  ),
  t3_bot_routine_watch: McpToolAccess.actsAsCaller(
    ({ routineId, source, filters, dailyCap, remove }) =>
      Effect.gen(function* () {
        const botThreadId = yield* callerBot;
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
});

/** The line the Bot's chat shows for a save: what changed, as Julio would ask about it. */
export const routineChatEvent = (
  before: Routine | undefined,
  after: Routine,
): Extract<NukoBotChatEvent, { readonly kind: "routine" }> => {
  const action =
    after.pendingChange !== null && before?.pendingChange === null
      ? "waiting"
      : before === undefined
        ? after.pendingChange !== null
          ? "waiting"
          : "created"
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
  };
};
