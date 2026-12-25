import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { nameOrderOfTurn } from "../jobStatus/launchCard.ts";
import { enabledForThreadOrLinked } from "../mcpHelpers.ts";
import * as OpenWork from "./OpenWorkService.ts";
import {
  OPEN_WORK_TASK_BRIDGE_PATH,
  OPEN_WORK_TASK_BRIDGE_REPLY_PATH,
  OPEN_WORK_TASK_CALLBACK_PATH,
  OpenWorkTaskBridge,
  OpenWorkTaskReturnExecutor,
  decodeBridgeReplyBody,
  verifyIncomingOpenWorkTaskCallback,
  type OpenWorkTaskReturnToolName,
} from "./taskCallback.ts";
import {
  OPEN_WORK_TASK_BATCH_MAX,
  OPEN_WORK_TASK_FROM_MAX,
  OPEN_WORK_TASK_LEASE_MAX_SECONDS,
  OPEN_WORK_TASK_LEASE_MIN_SECONDS,
  OPEN_WORK_TASK_NEEDS_MAX,
  type OpenWorkTaskErrorCode,
} from "./openWorkStore.ts";

const CloseParameters = Schema.Struct({
  id: TrimmedNonEmptyString.annotate({ description: "The item's id from t3_bot_memory_read." }),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
    description: "Why it needs no report, in one line.",
  }),
});

// The `t3_bot_` prefix lists it to Bots without a tool search, like upstream's Bot tools.
export const NukoBotOpenWorkClose = Tool.make("t3_bot_open_work_close", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Close one item of your open work (listed by t3_bot_memory_read) that needs no report to {{owner}}, with the reason. {{Owner}} sees what you closed and why.",
  parameters: CloseParameters,
  success: Schema.Struct({ closed: Schema.Boolean }),
})
  .annotate(Tool.Title, "Close open work")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotOpenWorkCloseHandler = McpToolAccess.actsAsCaller(
  ({ id, reason }: typeof CloseParameters.Type) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
      if (callerId === undefined || !(yield* bots.isBot(callerId)))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a Bot has open work.",
        });
      const openWork = yield* Effect.serviceOption(OpenWork.OpenWork);
      if (Option.isNone(openWork))
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Open work is not available on this server.",
        });
      const closed = yield* openWork.value.close({ botThreadId: callerId, id, reason, by: "bot" });
      if (!closed)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `You have no open item "${id}". t3_bot_memory_read lists your open work.`,
        });
      return { closed };
    }),
);

export const NukoBotOrderName = Tool.make("t3_bot_order_name", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Name the order of {{owner}} you are handling, once, for {{their}} status card: what {{they}} asked for, in {{their}} words, at most 45 characters, nothing technical.",
  parameters: Schema.Struct({
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
    worker: Schema.optional(TrimmedNonEmptyString).annotate({
      description:
        "Only if a launch's `filedUnder` is the wrong order: that worker's threadId. Moves it to what {{owner}} wrote in this turn, and `name` names that.",
    }),
  }),
  success: Schema.Struct({ named: Schema.Boolean }),
})
  .annotate(Tool.Title, "Name an order")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotOrderNameHandler = McpToolAccess.actsAsCaller(
  ({ name, worker }: { readonly name: string; readonly worker?: string | undefined }) =>
    nameOrderOfTurn(name, worker).pipe(
      Effect.map((named) => ({ named })),
      Effect.tapError((cause) => Effect.logWarning("Could not name an order.", { cause })),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The name could not be saved.",
          }),
      ),
    ),
);

const ReportedParameters = Schema.Struct({
  id: TrimmedNonEmptyString.annotate({ description: "The item's id from t3_bot_memory_read." }),
});

// The `t3_bot_` prefix lists it to Bots without a tool search, like upstream's Bot tools.
export const NukoBotOpenWorkReported = Tool.make("t3_bot_open_work_reported", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Mark one ended item of your open work as reported once {{owner}} has its outcome from you (with send_to_user, or in your reply when {{they}} wrote to you), in this turn or an earlier one. Refused when nothing from you reached {{them}} since it ended.",
  parameters: ReportedParameters,
  success: Schema.Struct({ status: Schema.Literals(["reported", "pending"]) }),
})
  .annotate(Tool.Title, "Mark open work reported")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const nukoBotOpenWorkReportedHandler = McpToolAccess.actsAsCaller(
  ({ id }: typeof ReportedParameters.Type) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const bots = yield* BotService.BotService;
      const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
      if (callerId === undefined || !(yield* bots.isBot(callerId)))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a Bot has open work.",
        });
      const openWork = yield* Effect.serviceOption(OpenWork.OpenWork);
      if (Option.isNone(openWork))
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Open work is not available on this server.",
        });
      const result = yield* openWork.value.markReported({
        botThreadId: callerId,
        id,
        callerRun: scope.nukoCallerRun ?? null,
      });
      if ("refused" in result)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: result.refused,
        });
      return result;
    }),
);

const TaskStateSchema = Schema.Literals([
  "waiting",
  "ready",
  "claimed",
  "blocked",
  "completed",
  "failed",
  "canceled",
]);

const TaskLabelsSchema = Schema.Record(
  TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  Schema.String.check(Schema.isMaxLength(128)),
);

const TaskProfileSchema = TrimmedNonEmptyString.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/));

const TaskHoldKindSchema = TrimmedNonEmptyString.check(Schema.isPattern(/^[a-z0-9_.-]{1,64}$/));

const TaskLeaseSecondsSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(OPEN_WORK_TASK_LEASE_MIN_SECONDS),
  Schema.isLessThanOrEqualTo(OPEN_WORK_TASK_LEASE_MAX_SECONDS),
);

const TaskViewSchema = Schema.Struct({
  id: Schema.String,
  botThreadId: Schema.String,
  owner: Schema.String,
  title: Schema.String,
  text: Schema.String,
  state: TaskStateSchema,
  labels: Schema.Record(Schema.String, Schema.String),
  needs: Schema.Array(Schema.String),
  for: Schema.NullOr(Schema.String),
  epoch: Schema.Int,
  claimedBy: Schema.NullOr(Schema.String),
  claimedMachine: Schema.NullOr(Schema.String),
  leaseUntil: Schema.NullOr(Schema.String),
  blockKind: Schema.NullOr(Schema.String),
  blockReason: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.String),
  closeReason: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  changedAt: Schema.String,
  endedAt: Schema.NullOr(Schema.String),
});

const TaskClaimSchema = Schema.Struct({
  epoch: Schema.Int,
  token: Schema.String,
  until: Schema.String,
});

const ACCEPTED_TASK_SPEC_KEYS = new Set(["key", "title", "text", "labels", "needs", "for"]);

const TaskSpecSchema = Schema.StructWithRest(
  Schema.Struct({
    key: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
    labels: Schema.optional(TaskLabelsSchema),
    needs: Schema.optional(
      Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(OPEN_WORK_TASK_NEEDS_MAX)),
    ),
    for: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(160)))),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
).check(
  Schema.makeFilter((spec) => {
    const unknown = Object.keys(spec).filter((key) => !ACCEPTED_TASK_SPEC_KEYS.has(key));
    if (unknown.length === 0) return undefined;
    return `Unknown task field${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => JSON.stringify(key)).join(", ")}. Accepted fields: key, title, text, labels, needs, for.`;
  }),
);

const TaskErrorToMcpCode = (code: OpenWorkTaskErrorCode): OrchestratorMcpFailure["code"] => {
  switch (code) {
    case "not_a_task":
      return "task_not_found";
    case "task_not_owned":
    case "task_not_trusted":
      return "capability_denied";
    default:
      return "invalid_request";
  }
};

const mapTaskError = (error: { readonly code: OpenWorkTaskErrorCode; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code: TaskErrorToMcpCode(error.code),
    message: `${error.code}: ${error.message}`,
  });

const requireOpenWork = Effect.gen(function* () {
  const openWork = yield* Effect.serviceOption(OpenWork.OpenWork);
  if (Option.isNone(openWork)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Open work is not available on this server.",
    });
  }
  return openWork.value;
});

const resolveTaskCaller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread !== undefined) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads
      .getThreadShell(scope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const botThreadId = shell?.groupedUnderThreadId ?? scope.thread.threadId;
    return {
      callerId: scope.thread.threadId as string,
      botThreadId,
      machine: null as string | null,
    };
  }
  if (scope.client?.linked === true) {
    const peerEnv = scope.client.peerEnvironmentId ?? scope.client.senderThread?.environmentId;
    const senderThreadId = scope.client.senderThread?.threadId;
    if (peerEnv === undefined || senderThreadId === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Linked task calls must carry the calling worker thread identity.",
      });
    }
    const callerId = `${peerEnv}:${senderThreadId}`;
    return {
      callerId,
      botThreadId: ThreadId.make(callerId),
      machine: scope.client.label.trim() === "" ? null : scope.client.label.trim(),
    };
  }
  return yield* new OrchestratorMcpFailure({
    code: "thread_credential_required",
    message: "Open work tasks require a calling thread or linked worker.",
  });
});

const TaskCreateParameters = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8_000))),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  labels: Schema.optional(TaskLabelsSchema),
  needs: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(OPEN_WORK_TASK_NEEDS_MAX)),
  ),
  for: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(160)))),
  claim: Schema.optional(Schema.Boolean),
  leaseSeconds: Schema.optional(TaskLeaseSecondsSchema),
  profile: Schema.optional(TaskProfileSchema),
  tasks: Schema.optional(
    Schema.Array(TaskSpecSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(OPEN_WORK_TASK_BATCH_MAX),
    ),
  ),
});

export const NukoBotOpenWorkTaskCreate = Tool.make("t3_bot_open_work_task_create", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Create one ordered open-work task or an atomic step chain (`tasks` with `key` and `needs`, e.g. fix -> review -> merge -> deploy). Tasks with unmet `needs` start `waiting` and flip to `ready` automatically when prerequisites complete.",
  parameters: TaskCreateParameters,
  success: Schema.Struct({
    tasks: Schema.Array(TaskViewSchema),
    claim: Schema.optional(TaskClaimSchema),
  }),
})
  .annotate(Tool.Title, "Create ordered open-work tasks")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, enabledForThreadOrLinked);

export const nukoBotOpenWorkTaskCreateHandler = McpToolAccess.writes(
  (input: typeof TaskCreateParameters.Type) =>
    Effect.gen(function* () {
      const openWork = yield* requireOpenWork;
      const caller = yield* resolveTaskCaller;
      if (input.tasks !== undefined) {
        const singleTaskFields = (
          [
            ["text", input.text],
            ["title", input.title],
            ["labels", input.labels],
            ["needs", input.needs],
            ["for", input.for],
          ] as const
        )
          .filter(([, value]) => value !== undefined)
          .map(([name]) => name);
        if (singleTaskFields.length > 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Cannot combine single-task field${singleTaskFields.length === 1 ? "" : "s"} (${singleTaskFields.join(", ")}) with \`tasks\`. Put them on each step inside \`tasks\`.`,
          });
        }
      }
      const specs =
        input.tasks !== undefined
          ? input.tasks
          : input.text !== undefined
            ? [
                {
                  text: input.text,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.labels === undefined ? {} : { labels: input.labels }),
                  ...(input.needs === undefined ? {} : { needs: input.needs }),
                  ...(input.for === undefined ? {} : { for: input.for }),
                },
              ]
            : undefined;
      if (specs === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Provide `text` for a single task or `tasks` for a step chain.",
        });
      }
      const result = yield* openWork.createTasks({
        botThreadId: caller.botThreadId,
        owner: caller.callerId,
        tasks: specs,
        ...(input.claim === true
          ? {
              claim: {
                callerId: caller.callerId,
                ...(input.profile === undefined ? {} : { profile: input.profile }),
                machine: caller.machine,
                ...(input.leaseSeconds === undefined ? {} : { leaseSeconds: input.leaseSeconds }),
              },
            }
          : {}),
      });
      if (!result.ok) return yield* mapTaskError(result);
      return {
        tasks: [...result.tasks],
        ...(result.claim === undefined ? {} : { claim: result.claim }),
      };
    }),
  { linkedCallers: "allowed" },
);

export interface ResolvedOpenWorkTaskCaller {
  readonly callerId: string;
  readonly botThreadId: ThreadId;
  readonly machine: string | null;
}

export const TaskClaimParameters = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  id: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Specific task id to claim. Omit to pull-claim the oldest ready task.",
    }),
  ),
  from: Schema.optional(
    Schema.Array(TrimmedNonEmptyString)
      .check(Schema.isMaxLength(OPEN_WORK_TASK_FROM_MAX))
      .annotate({
        description:
          "Trusted owner IDs whose tasks this worker may claim. Only your own tasks are claimable unless the owner is listed here.",
      }),
  ),
  labels: Schema.optional(TaskLabelsSchema),
  profile: Schema.optional(TaskProfileSchema),
  leaseSeconds: Schema.optional(TaskLeaseSecondsSchema),
});

export const NukoBotOpenWorkTaskClaim = Tool.make("t3_bot_open_work_task_claim", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Claim a ready open-work task by `id` or pull-claim the oldest ready task matching `labels` and trusted `from` owners (assigned tasks first). Returns a fenced lease `(epoch, token, until)` required for all claim writes.",
  parameters: TaskClaimParameters,
  success: Schema.Struct({
    claimed: Schema.Boolean,
    task: Schema.NullOr(TaskViewSchema),
    claim: Schema.optional(TaskClaimSchema),
  }),
})
  .annotate(Tool.Title, "Claim an open-work task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, enabledForThreadOrLinked);

const runOpenWorkTaskClaim = Effect.fn("Nuko.runOpenWorkTaskClaim")(function* (
  openWork: OpenWork.OpenWork["Service"],
  caller: ResolvedOpenWorkTaskCaller,
  input: typeof TaskClaimParameters.Type,
) {
  const result = yield* openWork.claimTask({
    ...(input.id === undefined ? {} : { id: input.id }),
    callerId: caller.callerId,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    machine: caller.machine,
    ...(input.from === undefined ? {} : { from: input.from }),
    ...(input.labels === undefined ? {} : { labels: input.labels }),
    ...(input.leaseSeconds === undefined ? {} : { leaseSeconds: input.leaseSeconds }),
  });
  if (!result.ok) return yield* mapTaskError(result);
  return result.claimed
    ? { claimed: true, task: result.task, claim: result.claim }
    : { claimed: false, task: null };
});

export const nukoBotOpenWorkTaskClaimHandler = McpToolAccess.writes(
  (input: typeof TaskClaimParameters.Type) =>
    Effect.gen(function* () {
      const openWork = yield* requireOpenWork;
      const caller = yield* resolveTaskCaller;
      return yield* runOpenWorkTaskClaim(openWork, caller, input);
    }),
  { linkedCallers: "allowed" },
);

export const TaskClaimUpdateParameters = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  id: TrimmedNonEmptyString,
  action: Schema.Literals(["renew", "release", "complete", "fail", "block"]),
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  token: TrimmedNonEmptyString,
  leaseSeconds: Schema.optional(TaskLeaseSecondsSchema),
  result: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_000)))),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  kind: Schema.optional(
    TaskHoldKindSchema.annotate({
      description: "With block: awaiting_approval, needs_input, or another hold kind.",
    }),
  ),
});

export const NukoBotOpenWorkTaskClaimUpdate = Tool.make("t3_bot_open_work_task_claim_update", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    'Update a claimed open-work task using its fenced `(epoch, token)`: `renew` extends the lease, `release` returns it to ready, `complete` finishes it and unlocks waiting dependents, `fail` marks it failed, and `block` holds it (`awaiting_approval` or `needs_input`). Stale writers receive `{ ok: false, error: "claim_lost", message }`.',
  parameters: TaskClaimUpdateParameters,
  success: Schema.Union([
    Schema.Struct({
      ok: Schema.Literal(true),
      task: TaskViewSchema,
      until: Schema.optional(Schema.String),
      unlockedIds: Schema.optional(Schema.Array(Schema.String)),
    }),
    Schema.Struct({
      ok: Schema.Literal(false),
      error: Schema.Literal("claim_lost"),
      message: Schema.String,
    }),
  ]),
})
  .annotate(Tool.Title, "Update a claimed open-work task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, enabledForThreadOrLinked);

const runOpenWorkTaskClaimUpdate = Effect.fn("Nuko.runOpenWorkTaskClaimUpdate")(function* (
  openWork: OpenWork.OpenWork["Service"],
  input: typeof TaskClaimUpdateParameters.Type,
) {
  if (input.action === "fail" && input.reason === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "fail requires `reason`.",
    });
  }
  if (input.action === "block" && input.reason === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "block requires `reason`.",
    });
  }
  const action =
    input.action === "renew"
      ? ({
          kind: "renew",
          ...(input.leaseSeconds === undefined ? {} : { leaseSeconds: input.leaseSeconds }),
        } as const)
      : input.action === "release"
        ? ({ kind: "release" } as const)
        : input.action === "complete"
          ? ({
              kind: "complete",
              ...(input.result === undefined ? {} : { result: input.result }),
            } as const)
          : input.action === "fail"
            ? ({ kind: "fail", reason: input.reason! } as const)
            : ({
                kind: "block",
                blockKind: input.kind ?? "needs_input",
                reason: input.reason!,
              } as const);
  const result = yield* openWork.updateTaskClaim({
    id: input.id,
    epoch: input.epoch,
    token: input.token,
    action,
  });
  if (!result.ok) {
    if (result.code === "claim_lost") {
      return { ok: false as const, error: "claim_lost" as const, message: result.message };
    }
    return yield* mapTaskError(result);
  }
  return {
    ok: true as const,
    task: result.task,
    ...(result.until === undefined ? {} : { until: result.until }),
    ...(result.unlockedIds === undefined ? {} : { unlockedIds: [...result.unlockedIds] }),
  };
});

export const nukoBotOpenWorkTaskClaimUpdateHandler = McpToolAccess.writes(
  (input: typeof TaskClaimUpdateParameters.Type) =>
    Effect.gen(function* () {
      const openWork = yield* requireOpenWork;
      yield* resolveTaskCaller;
      return yield* runOpenWorkTaskClaimUpdate(openWork, input);
    }),
  { linkedCallers: "allowed" },
);

export const TaskManageParameters = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  action: Schema.Literals([
    "list",
    "get",
    "block",
    "unblock",
    "reopen",
    "cancel",
    "assign",
    "needs",
    "edit",
  ]),
  id: Schema.optional(TrimmedNonEmptyString),
  state: Schema.optional(
    Schema.Literals([
      "open",
      "all",
      "waiting",
      "ready",
      "claimed",
      "blocked",
      "completed",
      "failed",
      "canceled",
    ]),
  ),
  owner: Schema.optional(TrimmedNonEmptyString),
  for: Schema.optional(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(160)))),
  labels: Schema.optional(TaskLabelsSchema),
  needs: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(OPEN_WORK_TASK_NEEDS_MAX)),
  ),
  needsFilter: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)),
  ),
  kind: Schema.optional(TaskHoldKindSchema),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1_000))),
  text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(8_000))),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
});

export const NukoBotOpenWorkTaskManage = Tool.make("t3_bot_open_work_task_manage", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Inspect or manage ordered open-work tasks: `list`, `get`, owner lifecycle (`block`, `unblock`, `reopen`, `cancel`, `assign`, `needs`), and `edit` root text (a non-owner edit automatically blocks the task with kind `edited`).",
  parameters: TaskManageParameters,
  success: Schema.Union([
    Schema.Struct({ tasks: Schema.Array(TaskViewSchema) }),
    Schema.Struct({
      task: TaskViewSchema,
      autoBlocked: Schema.optional(Schema.Boolean),
    }),
  ]),
})
  .annotate(Tool.Title, "Inspect or manage open-work tasks")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, enabledForThreadOrLinked);

const runOpenWorkTaskManageRead = Effect.fn("Nuko.runOpenWorkTaskManageRead")(function* (
  openWork: OpenWork.OpenWork["Service"],
  input: typeof TaskManageParameters.Type,
) {
  if (input.action === "list") {
    const tasks = yield* openWork.listTasks({
      ...(input.state === undefined ? {} : { state: input.state }),
      ...(input.owner === undefined ? {} : { owner: input.owner }),
      ...(typeof input.for === "string" ? { for: input.for } : {}),
      ...(input.labels === undefined ? {} : { labels: input.labels }),
      ...(input.needsFilter === undefined ? {} : { needs: input.needsFilter }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    });
    return { tasks: [...tasks] };
  }
  if (input.id === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "get requires `id`.",
    });
  }
  const task = yield* openWork.getTask(input.id);
  if (task === undefined) {
    return yield* mapTaskError({
      code: "not_a_task",
      message: `Task "${input.id}" was not found.`,
    });
  }
  return { task };
});

const handleManageRead = Effect.fn("Nuko.openWorkTaskManageRead")(function* (
  input: typeof TaskManageParameters.Type,
) {
  const openWork = yield* requireOpenWork;
  return yield* runOpenWorkTaskManageRead(openWork, input);
});

const runOpenWorkTaskManageWrite = Effect.fn("Nuko.runOpenWorkTaskManageWrite")(function* (
  openWork: OpenWork.OpenWork["Service"],
  caller: ResolvedOpenWorkTaskCaller,
  input: typeof TaskManageParameters.Type,
) {
  if (input.id === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${input.action} requires \`id\`.`,
    });
  }
  if (input.action === "block" && input.reason === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "block requires `reason`.",
    });
  }
  if (input.action === "cancel" && input.reason === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "cancel requires `reason`.",
    });
  }
  if (input.action === "assign" && input.for === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "assign requires `for` (a target id or null to return to the pool).",
    });
  }
  if (input.action === "needs" && input.needs === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "needs requires `needs` (an array of prerequisite task IDs, or [] to clear).",
    });
  }
  if (input.action === "edit" && input.text === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "edit requires `text`.",
    });
  }
  const action =
    input.action === "block"
      ? ({
          kind: "block",
          blockKind: input.kind ?? "needs_input",
          reason: input.reason!,
        } as const)
      : input.action === "unblock"
        ? ({ kind: "unblock" } as const)
        : input.action === "reopen"
          ? ({ kind: "reopen" } as const)
          : input.action === "cancel"
            ? ({ kind: "cancel", reason: input.reason! } as const)
            : input.action === "assign"
              ? ({ kind: "assign", for: input.for ?? null } as const)
              : input.action === "needs"
                ? ({ kind: "needs", needs: input.needs! } as const)
                : ({
                    kind: "edit",
                    text: input.text!,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    ...(input.reason === undefined ? {} : { reason: input.reason }),
                  } as const);
  const result = yield* openWork.manageTask({
    id: input.id,
    callerId: caller.callerId,
    action,
  });
  if (!result.ok) return yield* mapTaskError(result);
  return {
    task: result.task,
    ...(result.autoBlocked === undefined ? {} : { autoBlocked: result.autoBlocked }),
  };
});

const handleManageWrite = Effect.fn("Nuko.openWorkTaskManageWrite")(function* (
  input: typeof TaskManageParameters.Type,
) {
  const openWork = yield* requireOpenWork;
  const caller = yield* resolveTaskCaller;
  return yield* runOpenWorkTaskManageWrite(openWork, caller, input);
});

export const nukoBotOpenWorkTaskManageHandler = McpToolAccess.either(
  (input: typeof TaskManageParameters.Type) => input.action === "list" || input.action === "get",
  McpToolAccess.reads(handleManageRead),
  McpToolAccess.writes(handleManageWrite, { linkedCallers: "allowed" }),
);

const decodeCallbackClaimParams = Schema.decodeUnknownEffect(TaskClaimParameters);
const decodeCallbackClaimUpdateParams = Schema.decodeUnknownEffect(TaskClaimUpdateParameters);
const decodeCallbackManageParams = Schema.decodeUnknownEffect(TaskManageParameters);

const callbackFailureResponse = (failure: OrchestratorMcpFailure) =>
  HttpServerResponse.jsonUnsafe(
    { ok: false, failure: { code: failure.code, message: failure.message } },
    { status: 200, headers: { "cache-control": "no-store" } },
  );

const executeReturnTool = Effect.fn("Nuko.executeOpenWorkTaskReturnTool")(function* (
  openWork: OpenWork.OpenWork["Service"],
  caller: ResolvedOpenWorkTaskCaller,
  tool: OpenWorkTaskReturnToolName,
  rawArgs: Record<string, unknown>,
): Effect.fn.Return<unknown, OrchestratorMcpFailure> {
  const { environmentId: _stripped, ...localArgs } = rawArgs;
  if (tool === "t3_bot_open_work_task_claim") {
    const params = yield* decodeCallbackClaimParams(localArgs).pipe(
      Effect.mapError(
        (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      ),
    );
    return yield* runOpenWorkTaskClaim(openWork, caller, params);
  }
  if (tool === "t3_bot_open_work_task_claim_update") {
    const params = yield* decodeCallbackClaimUpdateParams(localArgs).pipe(
      Effect.mapError(
        (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
      ),
    );
    return yield* runOpenWorkTaskClaimUpdate(openWork, params);
  }
  const params = yield* decodeCallbackManageParams(localArgs).pipe(
    Effect.mapError(
      (error) => new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
    ),
  );
  return params.action === "list" || params.action === "get"
    ? yield* runOpenWorkTaskManageRead(openWork, params)
    : yield* runOpenWorkTaskManageWrite(openWork, caller, params);
});

/** Runs open-work task return tools locally on the lead for the reverse callback bridge. */
export const openWorkTaskReturnExecutorLayer = Layer.effect(
  OpenWorkTaskReturnExecutor,
  Effect.gen(function* () {
    const openWorkOpt = yield* Effect.serviceOption(OpenWork.OpenWork);
    const execute: OpenWorkTaskReturnExecutor["Service"]["execute"] = Effect.fn(
      "OpenWorkTaskReturnExecutor.execute",
    )(function* (input) {
      if (Option.isNone(openWorkOpt)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Open work is not available on this server.",
        });
      }
      return yield* executeReturnTool(
        openWorkOpt.value,
        {
          callerId: input.callerId,
          botThreadId: ThreadId.make(input.callerId),
          machine: input.machine,
        },
        input.tool,
        input.arguments,
      );
    });
    const hasActiveTasks = Effect.fn("OpenWorkTaskReturnExecutor.hasActiveTasks")(function* () {
      if (Option.isNone(openWorkOpt)) return false;
      for (const state of ["claimed", "ready", "waiting"] as const) {
        const found = yield* openWorkOpt.value
          .listTasks({ state, limit: 1 })
          .pipe(Effect.orElseSucceed(() => []));
        if (found.length > 0) return true;
      }
      return false;
    });
    return OpenWorkTaskReturnExecutor.of({ execute, hasActiveTasks });
  }),
);

const authenticateBridgePeer = Effect.fn("Nuko.authenticateOpenWorkBridgePeer")(function* (
  request: HttpServerRequest.HttpServerRequest,
  capturedAuth: EnvironmentAuth.EnvironmentAuth["Service"] | undefined,
) {
  if (request.headers.origin !== undefined) {
    return { ok: false as const, response: HttpServerResponse.empty({ status: 403 }) };
  }
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // A managed policy turns links off here: they wait until it no longer does.
  const linksDisabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  if (linksDisabled !== undefined) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        { error: "linked_environments_off", message: linksDisabled },
        { status: 403, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const environmentAuth =
    capturedAuth ??
    Option.getOrUndefined(yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth));
  if (environmentAuth === undefined) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        { error: "bridge_unavailable", message: "Authentication is not available on this server." },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const client = yield* environmentAuth
    .authenticateMcpClient(request)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (
    client === undefined ||
    client.peerLink !== true ||
    client.peerEnvironmentId === undefined ||
    client.access === "read-only"
  ) {
    return {
      ok: false as const,
      response: HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_peer_credential",
          message: "A valid non-read-only peer link is required.",
        },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  return {
    ok: true as const,
    originEnvironmentId: client.peerEnvironmentId,
    sessionId: client.sessionId,
  };
});

/** HTTP routes for direct origin callbacks and lead-initiated reverse bridge polling. */
export const openWorkTaskCallbackRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const capturedOpenWork = Option.getOrUndefined(yield* Effect.serviceOption(OpenWork.OpenWork));
    const capturedBridge = Option.getOrUndefined(yield* Effect.serviceOption(OpenWorkTaskBridge));
    const capturedAuth = Option.getOrUndefined(
      yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth),
    );
    const capturedLinks = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));

    return Layer.mergeAll(
      HttpRouter.add(
        "POST",
        OPEN_WORK_TASK_CALLBACK_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const verified = yield* verifyIncomingOpenWorkTaskCallback(request, capturedLinks);
          if (!verified.ok) return verified.response;
          const openWork =
            capturedOpenWork ??
            Option.getOrUndefined(yield* Effect.serviceOption(OpenWork.OpenWork));
          if (openWork === undefined) {
            return callbackFailureResponse(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Open work is not available on this server.",
              }),
            );
          }
          const { payload, body } = verified;
          const callerId = `${payload.workerEnv}:${body.sender.threadId}`;
          const caller: ResolvedOpenWorkTaskCaller = {
            callerId,
            botThreadId: ThreadId.make(callerId),
            machine: payload.label.trim() === "" ? null : payload.label.trim(),
          };
          return yield* executeReturnTool(openWork, caller, body.tool, body.arguments).pipe(
            Effect.map((result) =>
              HttpServerResponse.jsonUnsafe(
                { ok: true, result },
                { status: 200, headers: { "cache-control": "no-store" } },
              ),
            ),
            Effect.catch((failure) => Effect.succeed(callbackFailureResponse(failure))),
          );
        }),
      ),
      HttpRouter.add(
        "GET",
        OPEN_WORK_TASK_BRIDGE_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const peer = yield* authenticateBridgePeer(request, capturedAuth);
          if (!peer.ok) return peer.response;
          const bridge =
            capturedBridge ??
            Option.getOrUndefined(yield* Effect.serviceOption(OpenWorkTaskBridge));
          if (bridge === undefined) {
            return HttpServerResponse.empty({
              status: 404,
              headers: { "cache-control": "no-store" },
            });
          }
          const parsedUrl = URL.parse(request.url, "http://127.0.0.1");
          const rawWait = parsedUrl?.searchParams.get("waitMs");
          const waitMs =
            rawWait !== null && rawWait !== undefined && /^\d+$/.test(rawWait)
              ? Number.parseInt(rawWait, 10)
              : undefined;
          const requests = yield* bridge.poll({
            originEnvironmentId: peer.originEnvironmentId,
            sessionId: peer.sessionId,
            waitMs,
          });
          if (requests.length === 0) {
            return HttpServerResponse.empty({
              status: 204,
              headers: { "cache-control": "no-store" },
            });
          }
          return HttpServerResponse.jsonUnsafe(
            { requests },
            { status: 200, headers: { "cache-control": "no-store" } },
          );
        }),
      ),
      HttpRouter.add(
        "POST",
        OPEN_WORK_TASK_BRIDGE_REPLY_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const peer = yield* authenticateBridgePeer(request, capturedAuth);
          if (!peer.ok) return peer.response;
          const bridge =
            capturedBridge ??
            Option.getOrUndefined(yield* Effect.serviceOption(OpenWorkTaskBridge));
          if (bridge === undefined) {
            return HttpServerResponse.empty({
              status: 404,
              headers: { "cache-control": "no-store" },
            });
          }
          const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
          const parsed = decodeBridgeReplyBody(rawBody);
          if (Option.isNone(parsed)) {
            return HttpServerResponse.jsonUnsafe(
              { error: "invalid_request", message: "Malformed bridge reply payload." },
              { status: 400, headers: { "cache-control": "no-store" } },
            );
          }
          yield* bridge.deliverReply({
            originEnvironmentId: peer.originEnvironmentId,
            sessionId: peer.sessionId,
            reply: parsed.value,
          });
          return HttpServerResponse.empty({
            status: 204,
            headers: { "cache-control": "no-store" },
          });
        }),
      ),
    );
  }),
);
