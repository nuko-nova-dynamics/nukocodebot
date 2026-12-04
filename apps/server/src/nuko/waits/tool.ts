import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoClip } from "../botChat/clip.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import { checkSafeFilePath, ensureFileProbeRuntime, probeSafeFile } from "../fileProbe.ts";
import { validatePublicHttpUrl } from "../httpSafety.ts";
import { holdsSecret } from "../memory/secrets.ts";
import {
  type BotWaitRecord,
  cancelWait,
  ensureWaitsTable,
  insertWaitIfUnderCap,
  isThreadBusyInSql,
  listBotWaits,
  MAX_ARMED_WAITS_PER_BOT,
  WAIT_DEFAULT_TTL_MINUTES,
  WAIT_MAX_TTL_MINUTES,
  WAIT_MIN_TTL_MINUTES,
  type WaitBaseline,
  WaitCondition,
} from "./store.ts";

const Parameters = Schema.Struct({
  action: Schema.Literals(["create", "list", "cancel"]),
  condition: Schema.optional(
    WaitCondition.annotate({
      description:
        "create: zero-LLM condition to watch (url_contains, url_missing, file_exists, file_missing, file_changed, process_running, process_gone, bot_idle).",
    }),
  ),
  label: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "create: short human-readable description of what you are waiting for.",
    }),
  ),
  onMatch: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
      description: "create: brief note reminding yourself what to do when the condition matches.",
    }),
  ),
  ttlMinutes: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: WAIT_MIN_TTL_MINUTES, maximum: WAIT_MAX_TTL_MINUTES }),
    ).annotate({
      description: `create: how long to keep watching (${WAIT_MIN_TTL_MINUTES} to ${WAIT_MAX_TTL_MINUTES} minutes, default ${WAIT_DEFAULT_TTL_MINUTES}).`,
    }),
  ),
  notifyOnExpiry: Schema.optional(
    Schema.Boolean.annotate({
      description: "create: true to wake you if the wait expires without matching (default false).",
    }),
  ),
  waitId: Schema.optional(Schema.String.annotate({ description: "cancel: waitId from list." })),
  includeSettled: Schema.optional(
    Schema.Boolean.annotate({
      description: "list: include recent matched/expired/cancelled waits.",
    }),
  ),
});

const WaitView = Schema.Struct({
  waitId: Schema.String,
  label: Schema.String,
  onMatch: Schema.String,
  condition: WaitCondition,
  state: Schema.Literals(["armed", "matched", "expired", "cancelled"]),
  setBy: Schema.Literals(["julio", "bot"]),
  notifyOnExpiry: Schema.Boolean,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  lastCheckedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});

export const NukoBotWait = Tool.make("t3_bot_wait", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    ServerConfig.ServerConfig,
    SqlClient.SqlClient,
  ],
  description:
    "Set a one-shot zero-LLM condition wait that wakes you once the condition becomes true, without creating a recurring routine or burning tokens while waiting. Supports url_contains, url_missing (requires seeing the text first), file_exists, file_missing, file_changed, process_running, process_gone, and bot_idle (watches another Bot finish its active run). Up to 10 armed waits per Bot, TTL 1 minute to 7 days. Use t3_bot_check_back for a pure time delay instead.",
  parameters: Parameters,
  success: Schema.Struct({
    waits: Schema.Array(WaitView),
    waitId: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "Wait for a condition")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toView = (record: BotWaitRecord) => ({
  waitId: record.waitId,
  label: record.label,
  onMatch: record.onMatch,
  condition: record.condition,
  state: record.state,
  setBy: record.setBy,
  notifyOnExpiry: record.notifyOnExpiry,
  createdAt: record.createdAt,
  expiresAt: record.expiresAt,
  lastCheckedAt: record.lastCheckedAt,
  lastError: record.lastError,
});

export const nukoBotWaitAction = Effect.fn("Nuko.botWait")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const config = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot can manage condition waits.",
    });
  }
  const storageFail = () => invalid("Condition waits could not be read or saved.");
  yield* ensureWaitsTable(sql).pipe(Effect.mapError(storageFail));

  if (input.action === "list") {
    const rows = yield* listBotWaits(sql, callerId, input.includeSettled === true).pipe(
      Effect.mapError(storageFail),
    );
    return { waits: rows.map(toView) };
  }

  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);

  if (input.action === "cancel") {
    if (input.waitId === undefined || input.waitId.trim() === "") {
      return yield* invalid("cancel requires waitId.");
    }
    const cancelled = yield* cancelWait(sql, callerId, input.waitId, nowIso).pipe(
      Effect.mapError(storageFail),
    );
    if (!cancelled) {
      return yield* invalid(`No armed wait ${input.waitId} found.`);
    }
    const rows = yield* listBotWaits(sql, callerId).pipe(Effect.mapError(storageFail));
    return { waits: rows.map(toView), waitId: input.waitId };
  }

  if (input.condition === undefined || input.label === undefined || input.onMatch === undefined) {
    return yield* invalid("create requires condition, label, and onMatch.");
  }
  if (holdsSecret(input.label) || holdsSecret(input.onMatch)) {
    return yield* invalid("Wait labels and notes must not contain secrets or credentials.");
  }

  const extraRefusedFolders = [config.secretsDir];
  let baseline: WaitBaseline = {};
  const { condition } = input;
  if (condition.type === "url_contains" || condition.type === "url_missing") {
    if (holdsSecret(condition.url) || holdsSecret(condition.text)) {
      return yield* invalid("Wait URL and text must not contain secrets or credentials.");
    }
    const checked = validatePublicHttpUrl(condition.url);
    if (typeof checked === "string") return yield* invalid(checked);
  } else if (
    condition.type === "file_exists" ||
    condition.type === "file_missing" ||
    condition.type === "file_changed"
  ) {
    yield* ensureFileProbeRuntime().pipe(Effect.mapError((error) => invalid(error.message)));
    yield* checkSafeFilePath(condition.path, { extraRefusedFolders }).pipe(
      Effect.mapError((error) => invalid(error.message)),
    );
    if (condition.type === "file_changed" || condition.type === "file_missing") {
      const initial = yield* probeSafeFile(condition.path, { extraRefusedFolders }).pipe(
        Effect.mapError((error) => invalid(error.message)),
      );
      baseline =
        condition.type === "file_missing"
          ? { sawFile: initial.exists }
          : {
              fileSha256: initial.sha256,
              fileMtimeMs: initial.mtimeMs,
              fileSize: initial.size,
            };
    }
  } else if (condition.type === "bot_idle") {
    if (condition.targetBotThreadId === callerId) {
      return yield* invalid("Cannot wait for yourself to become idle; target another Bot.");
    }
    if (!(yield* bots.isBot(condition.targetBotThreadId))) {
      return yield* invalid("targetBotThreadId must be an existing Bot.");
    }
    const busy = yield* isThreadBusyInSql(sql, condition.targetBotThreadId).pipe(
      Effect.mapError(storageFail),
    );
    baseline = { sawBusy: busy };
  }

  const turn = yield* nukoCallerTurn(threads, callerId);
  const setBy = turn.byJulio ? ("julio" as const) : ("bot" as const);
  const ttlMinutes = input.ttlMinutes ?? WAIT_DEFAULT_TTL_MINUTES;
  const expiresAt = DateTime.formatIso(
    DateTime.makeUnsafe(DateTime.toEpochMillis(now) + ttlMinutes * 60_000),
  );
  const uuid = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
  );
  const waitId = `wait_${uuid.slice(0, 8)}`;
  const wakeId = `nuko:wait:${waitId}`;

  const inserted = yield* insertWaitIfUnderCap(sql, {
    waitId,
    botThreadId: callerId,
    condition,
    label: nukoClip(input.label, 200),
    onMatch: nukoClip(input.onMatch, 500),
    setBy,
    notifyOnExpiry: input.notifyOnExpiry === true,
    createdAt: nowIso,
    expiresAt,
    baseline,
    wakeId,
  }).pipe(Effect.mapError(storageFail));
  if (!inserted) {
    return yield* invalid(
      `At most ${MAX_ARMED_WAITS_PER_BOT} armed waits per Bot. Cancel an existing wait first.`,
    );
  }

  const rows = yield* listBotWaits(sql, callerId).pipe(Effect.mapError(storageFail));
  return { waits: rows.map(toView), waitId };
});

export const nukoBotWaitHandler = McpToolAccess.actsAsCaller(nukoBotWaitAction);
