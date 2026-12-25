import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { NUKO_HEARTBEAT_CHECKLIST } from "@t3tools/contracts/nuko/routines";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { mcpFailure, requireBotCaller } from "../mcpHelpers.ts";
import { findRoutineOwner } from "../routines/routineStore.ts";
import { heartbeatProgramCode, SCRIPT_AUDIT_ONE_IN } from "./heartbeatTick.ts";
import { nukoScriptEnabled } from "./switch.ts";
import { runScript } from "./sandbox.ts";
import {
  deleteScriptProgram,
  findScriptProgram,
  isPromoted,
  saveScriptProgram,
  SCRIPT_MAX_CONSECUTIVE_FAILURES,
  SCRIPT_PROMOTION_TICKS,
  scriptEvidence,
  scriptPromptHash,
} from "./store.ts";

/** Longest program source a Bot may save. */
const SCRIPT_MAX_SOURCE_CHARS = 32_000;

const Parameters = Schema.Struct({
  action: Schema.Literals(["status", "set", "clear"]),
  routineId: ScheduledTaskId.annotate({
    description: "Your heartbeat routine's scheduledTaskId (t3_bot_routine_list).",
  }),
  source: Schema.optional(
    Schema.String.check(Schema.isMaxLength(SCRIPT_MAX_SOURCE_CHARS)).annotate({
      description:
        "set: the program, the body of an async JavaScript function. `nuko.snapshot()` returns the heartbeat snapshot as data; `nuko.state.get()` and `nuko.state.set(json)` keep up to 64 KB between ticks. Return null when nothing in the snapshot needs your checklist's attention, or any other value (such as a short reason) to run the model. Ending without a return runs the model.",
    }),
  ),
});

const Status = Schema.Struct({
  routineId: Schema.String,
  /** Whether this Bot's programs run at all on this server. */
  switchedOn: Schema.Boolean,
  program: Schema.NullOr(
    Schema.Struct({
      version: Schema.Number,
      source: Schema.String,
      /** False once the routine's checklist changed after the program was saved. */
      matchesChecklist: Schema.Boolean,
      disabledReason: Schema.NullOr(Schema.String),
    }),
  ),
  /** Ticks where this version and the model both ran. */
  compared: Schema.Number,
  /** Of those, ticks where both found nothing; 10 with no miss let the program skip the model. */
  agreements: Schema.Number,
  /** The program said nothing; the model reported something. Any miss keeps the model running. */
  misses: Schema.Number,
  /** The program asked for the model; the model found nothing. */
  extraModelRuns: Schema.Number,
  /** The program's "nothing" now skips the model (1 in 12 still runs it as a check). */
  skipsModel: Schema.Boolean,
});

export const NukoBotRoutineProgram = Tool.make("t3_bot_routine_program", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ThreadManagementService.ThreadManagementService,
    SqlClient.SqlClient,
  ],
  description: `Give your heartbeat a program that runs on every tick with no model. It reads the snapshot and returns null when nothing needs your checklist, which skips the model for that tick, or any other value to run the model as today. It cannot report, send or change anything. A new program runs next to the model and only starts skipping it after ${SCRIPT_PROMOTION_TICKS} ticks where it and the model both found nothing, with no miss (the model reported something the program called nothing). It stops after ${SCRIPT_MAX_CONSECUTIVE_FAILURES} failures in a row, or when the checklist changes. With a custom checklist it only runs next to the model, because the snapshot may lack what the checklist asks for. 1 in ${SCRIPT_AUDIT_ONE_IN} skipped ticks still runs the model as a check. Write it once; do not use this on ordinary turns.`,
  parameters: Parameters,
  success: Status,
})
  .annotate(Tool.Title, "Program a heartbeat")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonScriptBots);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const routinePrompt = (sql: SqlClient.SqlClient, taskId: ScheduledTaskId) =>
  sql<{ readonly prompt: string }>`
    SELECT prompt FROM scheduled_tasks WHERE task_id = ${taskId}
  `.pipe(Effect.map((rows) => rows[0]?.prompt ?? null));

/** What the tool does for a Bot already checked to be the caller. */
export const routineProgramFor = Effect.fn("Nuko.routineProgramFor")(
  function* (callerId: string, input: typeof Parameters.Type) {
    const sql = yield* SqlClient.SqlClient;
    const env = yield* HostProcess.Environment;
    const owner = yield* findRoutineOwner(sql, input.routineId);
    if (owner === null || owner.botThreadId !== callerId) {
      return yield* mcpFailure("You have no routine with that id.");
    }
    if (owner.kind !== "heartbeat") {
      return yield* mcpFailure("Only a heartbeat can have a program for now.");
    }
    const prompt = yield* routinePrompt(sql, input.routineId);
    if (prompt === null) return yield* mcpFailure("That routine has no checklist to program.");

    if (input.action === "set") {
      const source = input.source?.trim() ?? "";
      if (source === "") return yield* mcpFailure("set needs source.");
      const compiled = yield* runScript({
        code: heartbeatProgramCode(source),
        body: source,
        compileOnly: true,
        functions: [],
        state: null,
      });
      if (compiled._tag === "Failed") {
        return yield* mcpFailure(`The program does not compile: ${compiled.message.slice(0, 500)}`);
      }
      yield* saveScriptProgram(sql, {
        taskId: input.routineId,
        botThreadId: callerId,
        source,
        promptHash: scriptPromptHash(prompt),
        at: DateTime.formatIso(yield* DateTime.now),
      });
    } else if (input.action === "clear") {
      yield* deleteScriptProgram(sql, input.routineId);
    }

    const program = yield* findScriptProgram(sql, input.routineId);
    const evidence =
      program === null
        ? { compared: 0, agreements: 0, misses: 0, extraModelRuns: 0 }
        : yield* scriptEvidence(sql, input.routineId, program.version);
    const matchesChecklist = program !== null && program.promptHash === scriptPromptHash(prompt);
    const switchedOn = nukoScriptEnabled(env, callerId);
    return {
      routineId: input.routineId,
      switchedOn,
      program:
        program === null
          ? null
          : {
              version: program.version,
              source: program.source,
              matchesChecklist,
              disabledReason: program.disabledReason,
            },
      ...evidence,
      skipsModel:
        switchedOn &&
        program !== null &&
        matchesChecklist &&
        program.disabledReason === null &&
        prompt.trim() === NUKO_HEARTBEAT_CHECKLIST.trim() &&
        isPromoted(evidence),
    };
  },
  Effect.mapError((error) => (isMcpFailure(error) ? error : mcpFailure(String(error)))),
);

const nukoBotRoutineProgramAction = Effect.fn("Nuko.botRoutineProgram")(function* (
  input: typeof Parameters.Type,
) {
  const { callerId } = yield* requireBotCaller("Only a Bot can program its heartbeat.");
  return yield* routineProgramFor(callerId, input);
});

export const nukoBotRoutineProgramHandler = McpToolAccess.actsAsCaller(nukoBotRoutineProgramAction);
