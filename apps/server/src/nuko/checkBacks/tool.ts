import { IsoDateTime, OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoClip } from "../botChat/clip.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import { holdsSecret } from "../memory/secrets.ts";
import {
  cancelCheckBack,
  CHECK_BACK_MAX_DELAY_MS,
  CHECK_BACK_MIN_DELAY_MS,
  type CheckBackRecord,
  ensureCheckBacksTable,
  insertCheckBackIfUnderCap,
  listBotCheckBacks,
  MAX_SCHEDULED_CHECK_BACKS_PER_BOT,
} from "./store.ts";

const MAX_DELAY_MINUTES = Math.floor(CHECK_BACK_MAX_DELAY_MS / 60_000);
const EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/iu;

const Parameters = Schema.Struct({
  action: Schema.Literals(["schedule", "list", "cancel"]),
  delayMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_DELAY_MINUTES })).annotate({
      description: `schedule: wake yourself after this many minutes (1 to ${MAX_DELAY_MINUTES}, i.e. 90 days). Provide either delayMinutes or runAt.`,
    }),
  ),
  runAt: Schema.optional(
    IsoDateTime.annotate({
      description:
        "schedule: ISO-8601 timestamp (between 1 minute and 90 days from now). Provide either runAt or delayMinutes.",
    }),
  ),
  note: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: "schedule: brief note reminding yourself what to check when you wake.",
    }),
  ),
  checkBackId: Schema.optional(
    Schema.String.annotate({ description: "cancel: checkBackId from list." }),
  ),
  includeSettled: Schema.optional(
    Schema.Boolean.annotate({ description: "list: include recent sent/cancelled check-backs." }),
  ),
});

const CheckBackView = Schema.Struct({
  checkBackId: Schema.String,
  runAt: Schema.String,
  note: Schema.String,
  state: Schema.Literals(["scheduled", "starting", "sent", "cancelled", "dropped"]),
  setBy: Schema.Literals(["julio", "bot"]),
  createdAt: Schema.String,
  sentAt: Schema.NullOr(Schema.String),
});

export const NukoBotCheckBack = Tool.make("t3_bot_check_back", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    SqlClient.SqlClient,
  ],
  description:
    "Schedule a one-shot delayed self-wake between 1 minute and 90 days from now, without creating a recurring routine. Fires at most once and discloses if the wake arrived more than 2 minutes late (e.g. after server downtime). Up to 20 scheduled check-backs per Bot. Use t3_bot_wait instead when waking on a URL, file, process, or Bot-idle condition.",
  parameters: Parameters,
  success: Schema.Struct({
    checkBacks: Schema.Array(CheckBackView),
    checkBackId: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Schedule a one-shot check-back")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toView = (row: CheckBackRecord) => ({
  checkBackId: row.checkBackId,
  runAt: row.runAt,
  note: row.note,
  state: row.state,
  setBy: row.setBy,
  createdAt: row.createdAt,
  sentAt: row.sentAt,
});

export const nukoBotCheckBackAction = Effect.fn("Nuko.botCheckBack")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can schedule check-backs.",
    });
  }
  const storageFail = () => invalid("Check-backs could not be read or saved.");
  yield* ensureCheckBacksTable(sql).pipe(Effect.mapError(storageFail));

  if (input.action === "list") {
    const rows = yield* listBotCheckBacks(sql, callerId, input.includeSettled === true).pipe(
      Effect.mapError(storageFail),
    );
    return { checkBacks: rows.map(toView) };
  }

  if (input.action === "cancel") {
    if (input.checkBackId === undefined || input.checkBackId.trim() === "") {
      return yield* invalid("cancel requires checkBackId.");
    }
    const cancelled = yield* cancelCheckBack(sql, callerId, input.checkBackId).pipe(
      Effect.mapError(storageFail),
    );
    if (!cancelled) {
      return yield* invalid(`No scheduled check-back ${input.checkBackId} found.`);
    }
    const rows = yield* listBotCheckBacks(sql, callerId).pipe(Effect.mapError(storageFail));
    return { checkBacks: rows.map(toView), checkBackId: input.checkBackId };
  }

  if (input.note === undefined) {
    return yield* invalid("schedule requires note.");
  }
  if (holdsSecret(input.note)) {
    return yield* invalid("Check-back notes must not contain secrets or credentials.");
  }
  if (
    (input.delayMinutes === undefined && input.runAt === undefined) ||
    (input.delayMinutes !== undefined && input.runAt !== undefined)
  ) {
    return yield* invalid("schedule requires exactly one of delayMinutes or runAt.");
  }

  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const nowIso = DateTime.formatIso(now);

  let targetMs: number;
  if (input.delayMinutes !== undefined) {
    targetMs = nowMs + input.delayMinutes * 60_000;
  } else {
    if (!EXPLICIT_OFFSET.test(input.runAt!)) {
      return yield* invalid("runAt must include an explicit timezone offset (e.g. Z or -05:00).");
    }
    targetMs = Date.parse(input.runAt!);
    if (Number.isNaN(targetMs)) {
      return yield* invalid("runAt must be a valid ISO-8601 timestamp.");
    }
  }
  const deltaMs = targetMs - nowMs;
  if (deltaMs < CHECK_BACK_MIN_DELAY_MS || deltaMs > CHECK_BACK_MAX_DELAY_MS) {
    return yield* invalid("Check-back time must be between 1 minute and 90 days from now.");
  }

  const turn = yield* nukoCallerTurn(threads, callerId);
  const setBy = turn.byJulio ? ("julio" as const) : ("bot" as const);
  const uuid = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
  );
  const checkBackId = `cb_${uuid.slice(0, 8)}`;
  const wakeId = `nuko:checkback:${checkBackId}`;
  const runAt = DateTime.formatIso(DateTime.makeUnsafe(targetMs));

  const inserted = yield* insertCheckBackIfUnderCap(sql, {
    checkBackId,
    botThreadId: callerId,
    runAt,
    note: nukoClip(input.note, 500),
    setBy,
    createdAt: nowIso,
    wakeId,
  }).pipe(Effect.mapError(storageFail));
  if (!inserted) {
    return yield* invalid(
      `At most ${MAX_SCHEDULED_CHECK_BACKS_PER_BOT} scheduled check-backs per Bot. Cancel one first.`,
    );
  }

  const rows = yield* listBotCheckBacks(sql, callerId).pipe(Effect.mapError(storageFail));
  return { checkBacks: rows.map(toView), checkBackId };
});

export const nukoBotCheckBackHandler = McpToolAccess.actsAsCaller(nukoBotCheckBackAction);
