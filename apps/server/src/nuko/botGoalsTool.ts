import { CommandId } from "@t3tools/contracts/baseSchemas";
import { type NukoBotChainUpdate, nukoIsBot } from "@t3tools/contracts/nuko";
import {
  type NukoBotGoal,
  NukoBotGoal as NukoBotGoalSchema,
  NukoBotGoalCadence,
  type NukoBotGoalChange,
  NUKO_BOT_GOAL_CRITERIA_MAX_CHARS,
  NUKO_BOT_GOAL_TEXT_MAX_CHARS,
  NUKO_BOT_GOAL_WAITING_ON_MAX_CHARS,
  NukoBotGoalDue,
  NukoBotGoalId,
  NukoBotGoalPriority,
  NukoBotGoalVerifyCommand,
  nukoBotGoalsInOrder,
} from "@t3tools/contracts/nuko/botGoals";
import { nukoToolText } from "@t3tools/contracts/nuko/toolText";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoGoalSecretRefusal } from "./botGoals.ts";
import { nukoNeedsOwnersTurn } from "./answersOwnTurn.ts";
import { nukoCallerTurn } from "./callerTurn.ts";
import { renderOwnerText } from "./owner.ts";
import { resolveServerProtectedFolders } from "./fileRead/serverProtectedFolders.ts";

const GoalsUpdateParameters = Schema.Struct({
  action: Schema.Literals(["add", "update", "complete", "remove"]),
  goalId: Schema.optional(
    NukoBotGoalId.annotate({ description: "For update, complete and remove: the goal's id." }),
  ),
  // The tool's own limits, published to the model; the shared goal schemas keep trimming first.
  text: Schema.optional(
    nukoToolText(NUKO_BOT_GOAL_TEXT_MAX_CHARS, { description: "What the goal is, in one line." }),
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
  criteria: Schema.optional(
    Schema.NullOr(nukoToolText(NUKO_BOT_GOAL_CRITERIA_MAX_CHARS)).annotate({
      description: "What done looks like; null clears it.",
    }),
  ),
  verifyCommand: Schema.optional(
    Schema.NullOr(NukoBotGoalVerifyCommand).annotate({
      description:
        "Command a worker runs to verify completion before marking done; null clears it.",
    }),
  ),
  cadence: Schema.optional(
    Schema.NullOr(NukoBotGoalCadence).annotate({
      description: "manual, heartbeat, or active; null clears it.",
    }),
  ),
  waitingOn: Schema.optional(
    Schema.NullOr(nukoToolText(NUKO_BOT_GOAL_WAITING_ON_MAX_CHARS)).annotate({
      description: "External blocker (thread, wait, person) for an open goal; null clears it.",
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
    "Add, update, complete or remove one of your standing goals (listed by t3_bot_memory_read). Add a goal when {{owner}} gives you a lasting aim, not for work you are about to do now. Complete it once it is met. Remove clears a done or dropped goal from the list. A goal {{owner}} set changes, drops or is removed only in a turn {{their}} own message started.",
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
 * The chain update one call makes, or why it is refused. A turn the owner's own message did not start
 * may complete a goal he set, but not reword, reschedule, drop, reopen or remove it.
 */
export function nukoBotGoalToolEdit(input: {
  readonly params: GoalsUpdateInput;
  readonly goals: ReadonlyArray<NukoBotGoal>;
  readonly byOwner: boolean;
  /** the owner's message and another thread's share the turn, so who asked is unclear. */
  readonly mixed?: boolean;
  readonly at: string;
  readonly newId: string;
  readonly protectedPaths?: ReadonlyArray<string> | undefined;
}): NukoBotChainUpdate | string {
  const { params, at } = input;
  const protectedPaths = input.protectedPaths ?? [];
  if (params.action === "add") {
    if (params.text === undefined) return "Give the goal's text.";
    if (params.state !== undefined) return "A new goal is open. Leave out state.";
    const secretRefusal = nukoGoalSecretRefusal(params, protectedPaths);
    if (secretRefusal !== null) return secretRefusal;
    if (input.mixed === true)
      return renderOwnerText(
        "This turn holds {{owner's}} message and another thread's, so it cannot tell who set the goal. Ask {{owner}} to add it on your page or in a message of {{their}} own.",
      );
    return {
      addGoal: {
        id: input.newId,
        text: params.text,
        priority: params.priority ?? "normal",
        ...(params.due == null ? {} : { due: params.due }),
        ...(params.criteria == null ? {} : { criteria: params.criteria }),
        ...(params.verifyCommand == null ? {} : { verifyCommand: params.verifyCommand }),
        ...(params.cadence == null ? {} : { cadence: params.cadence }),
        ...(params.waitingOn == null ? {} : { waitingOn: params.waitingOn }),
        state: "open",
        setBy: input.byOwner ? "owner" : "bot",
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
    if (goal.setBy === "owner" && !input.byOwner)
      return renderOwnerText(
        "{{Owner}} set this goal, so only a turn {{their}} own message started can remove it.",
      );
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
          ...(params.criteria === undefined ? {} : { criteria: params.criteria }),
          ...(params.verifyCommand === undefined ? {} : { verifyCommand: params.verifyCommand }),
          ...(params.cadence === undefined ? {} : { cadence: params.cadence }),
          ...(params.waitingOn === undefined ? {} : { waitingOn: params.waitingOn }),
          changedAt: at,
        };
  if (params.action === "update") {
    if (Object.keys(change).length === 2) {
      return "Say what to change: text, priority, due, state, criteria, verifyCommand, cadence or waitingOn.";
    }
    const secretRefusal = nukoGoalSecretRefusal(change, protectedPaths);
    if (secretRefusal !== null) return secretRefusal;
    const nextState = change.state ?? goal.state;
    if (nextState !== "open" && change.waitingOn != null) {
      return "Only an open goal can have a blocker (waitingOn).";
    }
  }
  if (goal.setBy === "owner" && !input.byOwner && params.action !== "complete") {
    return renderOwnerText(
      "{{Owner}} set this goal, so only a turn {{their}} own message started can change, drop or reopen it. You may complete it once it is met.",
    );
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
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const protectedPaths = Option.isSome(serverConfig)
    ? yield* Effect.promise(() => resolveServerProtectedFolders(serverConfig.value))
    : [];
  const request = { params, goals: shell.botConfig.goals ?? [], at, newId, protectedPaths };
  const edit = nukoBotGoalToolEdit({
    ...request,
    byOwner: turn.byOwner,
    mixed: turn.someByOwner && !turn.byOwner,
  });
  if (typeof edit === "string") {
    const takesTheOwner = typeof nukoBotGoalToolEdit({ ...request, byOwner: true }) !== "string";
    return yield* failure(
      takesTheOwner ? yield* nukoNeedsOwnersTurn(threads, callerId, edit) : edit,
    );
  }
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
