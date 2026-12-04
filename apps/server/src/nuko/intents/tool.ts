import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import * as IntentService from "./IntentService.ts";
import {
  INTENT_DEFAULT_COOLDOWN_SECONDS,
  INTENT_DEFAULT_MAX_FIRES,
  INTENT_DEFAULT_TTL_DAYS,
  INTENT_MAX_COOLDOWN_SECONDS,
  INTENT_MAX_FIRES_LIMIT,
  INTENT_MAX_TRIGGERS,
  INTENT_MAX_TTL_DAYS,
  INTENT_MIN_COOLDOWN_SECONDS,
  INTENT_MIN_TTL_DAYS,
  type StandingIntentRecord,
} from "./store.ts";

const Parameters = Schema.Struct({
  action: Schema.Literals(["add", "list", "done", "cancel"]),
  triggers: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(80)))
      .check(Schema.isMinLength(1), Schema.isMaxLength(INTENT_MAX_TRIGGERS))
      .annotate({
        description:
          'add: 1-6 keywords or phrases that surface this intent on future Julio turns (e.g. ["stripe", "billing"]).',
      }),
  ),
  actionNote: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(400)).annotate({
      description: "add: what to remember or bring up when any trigger matches.",
    }),
  ),
  maxFires: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: INTENT_MAX_FIRES_LIMIT })).annotate({
      description: `add: max times this intent may surface before auto-completing (1-${INTENT_MAX_FIRES_LIMIT}, default ${INTENT_DEFAULT_MAX_FIRES}).`,
    }),
  ),
  cooldownSeconds: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({
        minimum: INTENT_MIN_COOLDOWN_SECONDS,
        maximum: INTENT_MAX_COOLDOWN_SECONDS,
      }),
    ).annotate({
      description: `add: minimum seconds between surfacings (default ${INTENT_DEFAULT_COOLDOWN_SECONDS}, i.e. 24h).`,
    }),
  ),
  ttlDays: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: INTENT_MIN_TTL_DAYS, maximum: INTENT_MAX_TTL_DAYS }),
    ).annotate({
      description: `add: days until this intent expires (${INTENT_MIN_TTL_DAYS}-${INTENT_MAX_TTL_DAYS}, default ${INTENT_DEFAULT_TTL_DAYS}).`,
    }),
  ),
  intentId: Schema.optional(
    Schema.String.annotate({ description: "done, cancel: intentId from list." }),
  ),
  includeSettled: Schema.optional(
    Schema.Boolean.annotate({ description: "list: include fired/done/cancelled/expired intents." }),
  ),
});

const IntentView = Schema.Struct({
  intentId: Schema.String,
  triggers: Schema.Array(Schema.String),
  actionNote: Schema.String,
  state: Schema.Literals(["armed", "fired", "done", "cancelled", "expired"]),
  setBy: Schema.Literals(["julio", "bot"]),
  fireCount: Schema.Number,
  maxFires: Schema.Number,
  cooldownSeconds: Schema.Number,
  lastFiredAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});

export const NukoBotIntent = Tool.make("t3_bot_intent", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    IntentService.IntentService,
  ],
  description:
    'Save a context-triggered standing intent ("next time we touch X, remember to Y") that surfaces automatically when Julio mentions any of its trigger phrases. Bounded by cooldown (default 24h), max fires (default 3), 90-day expiry, and 20 armed intents per Bot. Intents Julio set can only be cancelled in a turn his own message started.',
  parameters: Parameters,
  success: Schema.Struct({
    intents: Schema.Array(IntentView),
    intentId: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Manage standing intents")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toView = (row: StandingIntentRecord) => ({
  intentId: row.intentId,
  triggers: [...row.triggers],
  actionNote: row.actionNote,
  state: row.state,
  setBy: row.setBy,
  fireCount: row.fireCount,
  maxFires: row.maxFires,
  cooldownSeconds: row.cooldownSeconds,
  lastFiredAt: row.lastFiredAt,
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
});

const nukoBotIntentAction = Effect.fn("Nuko.botIntent")(function* (input: typeof Parameters.Type) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const intents = yield* IntentService.IntentService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can manage standing intents.",
    });
  }
  const mapIntentError = (error: IntentService.IntentError) => invalid(error.message);

  if (input.action === "list") {
    const rows = yield* intents
      .list(callerId, input.includeSettled === true)
      .pipe(Effect.mapError(mapIntentError));
    return { intents: rows.map(toView) };
  }

  if (input.action === "done") {
    if (input.intentId === undefined || input.intentId.trim() === "") {
      return yield* invalid("done requires intentId.");
    }
    const turn = yield* nukoCallerTurn(threads, callerId);
    const result = yield* intents
      .complete(callerId, input.intentId, turn.byJulio)
      .pipe(Effect.mapError(mapIntentError));
    return { intents: result.intents.map(toView), intentId: result.intentId };
  }

  if (input.action === "cancel") {
    if (input.intentId === undefined || input.intentId.trim() === "") {
      return yield* invalid("cancel requires intentId.");
    }
    const turn = yield* nukoCallerTurn(threads, callerId);
    const result = yield* intents
      .cancel(callerId, input.intentId, turn.byJulio)
      .pipe(Effect.mapError(mapIntentError));
    return { intents: result.intents.map(toView), intentId: result.intentId };
  }

  if (input.triggers === undefined || input.actionNote === undefined) {
    return yield* invalid("add requires triggers and actionNote.");
  }
  const turn = yield* nukoCallerTurn(threads, callerId);
  if (turn.someByJulio && !turn.byJulio) {
    return yield* invalid(
      "This turn holds Julio's message and another thread's, so it cannot tell who set the intent.",
    );
  }
  const result = yield* intents
    .add({
      botThreadId: callerId,
      triggers: input.triggers,
      actionNote: input.actionNote,
      setBy: turn.byJulio ? "julio" : "bot",
      maxFires: input.maxFires,
      cooldownSeconds: input.cooldownSeconds,
      ttlDays: input.ttlDays,
    })
    .pipe(Effect.mapError(mapIntentError));
  return { intents: result.intents.map(toView), intentId: result.intentId };
});

export const nukoBotIntentHandler = McpToolAccess.either(
  (input: typeof Parameters.Type) => input.action === "list",
  McpToolAccess.readsAsCaller(nukoBotIntentAction),
  McpToolAccess.actsAsCaller(nukoBotIntentAction),
);
