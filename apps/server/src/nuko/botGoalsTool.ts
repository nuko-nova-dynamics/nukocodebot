import {
  CommandId,
  type NukoBotChainUpdate,
  type NukoBotGoal,
  NukoBotGoal as NukoBotGoalSchema,
  type NukoBotGoalChange,
  NukoBotGoalDue,
  NukoBotGoalId,
  NukoBotGoalPriority,
  NukoBotGoalText,
  nukoBotGoalsInOrder,
  nukoIsBot,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerTurn } from "./callerTurn.ts";

const GoalsUpdateParameters = Schema.Struct({
  action: Schema.Literals(["add", "update", "complete", "remove"]),
  goalId: Schema.optional(
    NukoBotGoalId.annotate({ description: "For update, complete and remove: the goal's id." }),
  ),
  text: Schema.optional(
    NukoBotGoalText.annotate({ description: "What the goal is, in one line." }),
  ),
  priority: Schema.optional(NukoBotGoalPriority.annotate({ description: "Default normal." })),
  due: Schema.optional(
    Schema.NullOr(NukoBotGoalDue).annotate({ description: "YYYY-MM-DD; null clears it." }),
  ),
  state: Schema.optional(
    Schema.Literals(["open", "dropped"]).annotate({
      description: "For update: dropped gives a goal up, open reopens it.",
    }),
  ),
});
type GoalsUpdateInput = typeof GoalsUpdateParameters.Type;

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotGoalsUpdate = Tool.make("t3_bot_goals_update", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Add, update, complete or remove one of your standing goals (listed by t3_bot_memory_read). Add a goal when Julio gives you a lasting aim, not for work you are about to do now. Complete it once it is met. Remove clears a done or dropped goal from the list. A goal Julio set changes, drops or is removed only in a turn his own message started.",
  parameters: GoalsUpdateParameters,
  success: Schema.Struct({ goals: Schema.Array(NukoBotGoalSchema) }),
})
  .annotate(Tool.Title, "Change a Bot's goals")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/**
 * The chain update one call makes, or why it is refused. A turn Julio's own message did not start
 * may complete a goal he set, but not reword, reschedule, drop, reopen or remove it.
 */
export function nukoBotGoalToolEdit(input: {
  readonly params: GoalsUpdateInput;
  readonly goals: ReadonlyArray<NukoBotGoal>;
  readonly byJulio: boolean;
  /** Julio's message and another thread's share the turn, so who asked is unclear. */
  readonly mixed?: boolean;
  readonly at: string;
  readonly newId: string;
}): NukoBotChainUpdate | string {
  const { params, at } = input;
  if (params.action === "add") {
    if (params.text === undefined) return "Give the goal's text.";
    if (params.state !== undefined) return "A new goal is open. Leave out state.";
    if (input.mixed === true)
      return "This turn holds Julio's message and another thread's, so it cannot tell who set the goal. Ask Julio to add it on your page or in a message of his own.";
    return {
      addGoal: {
        id: input.newId,
        text: params.text,
        priority: params.priority ?? "normal",
        ...(params.due == null ? {} : { due: params.due }),
        state: "open",
        setBy: input.byJulio ? "julio" : "bot",
        createdAt: at,
        changedAt: at,
      },
    };
  }
  if (params.goalId === undefined) return "Give the goalId from t3_bot_memory_read.";
  const goal = input.goals.find((candidate) => candidate.id === params.goalId);
  if (goal === undefined) return `No goal ${params.goalId}. See t3_bot_memory_read.`;
  if (params.action === "remove") {
    if (goal.state === "open")
      return "This goal is still open. Complete or drop it first, then remove it.";
    if (goal.setBy === "julio" && !input.byJulio)
      return "Julio set this goal, so only a turn his own message started can remove it.";
    return { removeGoal: goal.id };
  }
  const change: NukoBotGoalChange =
    params.action === "complete"
      ? { id: goal.id, state: "done", changedAt: at }
      : {
          id: goal.id,
          ...(params.text === undefined ? {} : { text: params.text }),
          ...(params.priority === undefined ? {} : { priority: params.priority }),
          ...(params.due === undefined ? {} : { due: params.due }),
          ...(params.state === undefined ? {} : { state: params.state }),
          changedAt: at,
        };
  if (params.action === "update" && Object.keys(change).length === 2)
    return "Say what to change: text, priority, due or state.";
  if (goal.setBy === "julio" && !input.byJulio && params.action !== "complete") {
    return "Julio set this goal, so only a turn his own message started can change, drop or reopen it. You may complete it once it is met.";
  }
  return { changeGoal: change };
}

export const nukoBotGoalsUpdateAction = Effect.fn("Nuko.botGoalsUpdate")(function* (
  params: GoalsUpdateInput,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId)))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot has goals.",
    });
  const unreadable = () => failure("The Bot could not be read.");
  const shell = yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unreadable));
  if (!nukoIsBot(shell)) return yield* unreadable();
  const turn = yield* nukoCallerTurn(threads, callerId);
  const at = DateTime.formatIso(yield* DateTime.now);
  const uuid = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
  );
  const newId = uuid.slice(0, 8);
  const edit = nukoBotGoalToolEdit({
    params,
    goals: shell.botConfig.goals ?? [],
    byJulio: turn.byJulio,
    mixed: turn.someByJulio && !turn.byJulio,
    at,
    newId,
  });
  if (typeof edit === "string") return yield* failure(edit);
  yield* threads
    .dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-goals:${callerId}:${turn.runId ?? "idle"}:${newId}`),
      threadId: callerId,
      nukoBotChain: edit,
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  const after = yield* threads.getThreadShell(callerId).pipe(Effect.mapError(unreadable));
  return { goals: nukoBotGoalsInOrder(nukoIsBot(after) ? after.botConfig.goals : []) };
});

export const nukoBotGoalsUpdateHandler = McpToolAccess.actsAsCaller(nukoBotGoalsUpdateAction);
