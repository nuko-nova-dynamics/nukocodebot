import { NukoBoxSizeSchema } from "@t3tools/contracts/nuko/boxOption";
import {
  NUKO_BOX_WS_METHODS,
  NukoBoxSwitchError,
  type NukoBoxSwitchSetInput,
} from "@t3tools/contracts/nuko/boxes";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { boxRuntime, type BoxRuntime } from "./runtime.ts";
import { effectiveSwitch, listSwitches, readSwitch, switchStore, writeSwitch } from "./switches.ts";

export const BoxSwitchInput = Schema.Struct({
  action: Schema.Literals(["on", "off", "status"]),
  scope: Schema.optional(
    Schema.Literals(["thread", "project"]).annotate({
      description:
        "Default 'thread': this thread and what it starts. 'project': its whole project.",
    }),
  ),
  size: Schema.optional(NukoBoxSizeSchema),
});
export type BoxSwitchInput = typeof BoxSwitchInput.Type;

export const BoxSwitchResult = Schema.Struct({
  on: Schema.Boolean,
  size: Schema.Int,
  /** Where the switch that applies to this thread is set: thread, parent, project, box, or null. */
  from: Schema.NullOr(Schema.String),
  message: Schema.String,
});

export const NukoBoxSwitch = Tool.make("t3_box_switch", {
  description:
    "Instabox switch. While on, every new thread and subagent from this thread (or its project) runs on its own instabox box. 'on' when the user says to keep using instaboxes, 'off' when they say to stop.",
  parameters: BoxSwitchInput,
  success: BoxSwitchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients)
  .annotate(Tool.Destructive, false);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const describe = (on: boolean, size: number, from: string | null) =>
  !on
    ? "Off: new threads and subagents run where they would without a box."
    : `On (${size} vCPU) from the ${from} switch: new threads and subagents get their own instabox box. box: false skips it once.`;

const readEffective = (runtime: BoxRuntime, threadId: string, projectId: string | undefined) =>
  effectiveSwitch(runtime.sql, { threadId, projectId, parentOf: runtime.parentOf });

export const nukoBoxSwitchHandler = McpToolAccess.actsAsCaller(
  Effect.fn("Nuko.boxSwitch")(function* (input: BoxSwitchInput) {
    const runtime = boxRuntime();
    if (runtime === undefined) return yield* failure("Boxes are not available on this server.");
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined)
      return yield* failure("The instabox switch is set by a thread.");
    const threadId = scope.thread.threadId;
    const caller = yield* runtime.callerThread(threadId);
    const projectId = caller?.projectId;
    const wrap = Effect.mapError(() => failure("The instabox switch could not be saved."));
    if (input.action !== "status") {
      const target = input.scope ?? "thread";
      if (target === "project" && projectId === undefined)
        return yield* failure("This thread has no project; use scope thread.");
      const id = target === "thread" ? threadId : (projectId as string);
      const previous = yield* readSwitch(runtime.sql, target, id).pipe(wrap);
      yield* writeSwitch(runtime.sql, {
        scope: target,
        id,
        on: input.action === "on",
        size: input.size ?? previous?.size ?? 4,
        setBy: `thread:${threadId}`,
        setAt: iso(yield* Clock.currentTimeMillis),
      }).pipe(wrap);
    }
    const effective = yield* readEffective(runtime, threadId, projectId).pipe(wrap);
    let message = describe(effective.on, effective.size, effective.from);
    // Turning a thread off while its project is on still stops it for this thread.
    if (input.action === "off" && input.scope === "project" && effective.on)
      message += ` This thread still has it on through its ${effective.from} switch.`;
    return { on: effective.on, size: effective.size, from: effective.from, message };
  }),
);

/** The web app's thread and project menu items read and set the switch here. */
export const nukoBoxSwitchRpcHandlers = Effect.gen(function* () {
  const sql = yield* switchStore;
  const failed = (message: string) => new NukoBoxSwitchError({ message });
  const list = listSwitches(sql).pipe(
    Effect.map((switches) => ({ switches })),
    Effect.mapError(() => failed("Could not read the instabox switches.")),
  );
  return {
    [NUKO_BOX_WS_METHODS.switchesList]: () => list,
    [NUKO_BOX_WS_METHODS.switchSet]: Effect.fn("Nuko.boxSwitchSet")(
      function* (input: NukoBoxSwitchSetInput) {
        const previous = yield* readSwitch(sql, input.scope, input.id);
        yield* writeSwitch(sql, {
          scope: input.scope,
          id: input.id,
          on: input.on,
          size: input.size ?? previous?.size ?? 4,
          setBy: "app",
          setAt: iso(yield* Clock.currentTimeMillis),
        });
        return yield* list;
      },
      Effect.mapError(() => failed("Could not save the instabox switch.")),
    ),
  };
});
