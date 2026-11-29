import { OrchestratorMcpFailure, type Routine, type RoutineError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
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

const summarize = Effect.fn("RoutineTools.summarize")(function* (routine: Routine) {
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const { task } = routine;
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
  t3_bot_routine_save: McpToolAccess.actsAsCaller(({ routineId, paused, ...fields }) =>
    Effect.gen(function* () {
      const botThreadId = yield* callerBot;
      const routines = yield* RoutineService.RoutineService;
      const routine = yield* routines
        .save(
          {
            ...fields,
            id: routineId,
            botThreadId,
            ...(paused === undefined ? {} : { enabled: !paused }),
          },
          { kind: "bot" },
        )
        .pipe(Effect.mapError(routineFailure));
      return yield* summarize(routine);
    }),
  ),
});
