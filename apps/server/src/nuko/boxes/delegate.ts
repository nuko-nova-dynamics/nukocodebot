import type { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type NukoBoxSize, nukoIsBoxSize } from "@t3tools/contracts/nuko/boxOption";
import { type NukoBoxLaunchPending, nukoBoxSize } from "@t3tools/contracts/nuko/boxes";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type {
  McpInvocationScope,
  McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import { taskPrompt } from "../../mcp/delegatedTaskModes.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import type * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import { nukoGuardThreadLaunch } from "../constitution/preAction.ts";
import { usableOrderName } from "../jobStatus/orderName.ts";
import {
  askBoxToStart,
  type BoxDelegateInput,
  type BoxDelegateRequest,
  type BoxPlace,
} from "./controller.ts";
import { MAX_BOX_DEPTH } from "./limits.ts";
import { checkoutPublished, readCheckout } from "./repository.ts";
import { insertRequest, readRequest } from "./requests.ts";
import { boxRuntime, type BoxRuntime } from "./runtime.ts";
import { effectiveSwitch, readSelf } from "./switches.ts";

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const pad = (value: number) => String(value).padStart(2, "0");

/** `nuko-box-MMDD-HHMM-xxxx`, as the owner names the boxes it makes. */
const boxNameFor = (nowMs: number, requestId: string) => {
  const parts = DateTime.toParts(
    DateTime.makeZonedUnsafe(nowMs, { timeZone: DateTime.zoneMakeLocal() }),
  );
  const suffix = requestId
    .replace(/[^a-z0-9]/gi, "")
    .slice(-4)
    .toLowerCase();
  return `nuko-box-${pad(parts.month)}${pad(parts.day)}-${pad(parts.hour)}${pad(parts.minute)}-${suffix}`;
};

/** Stable for a retried call (its `clientRequestId`), else fresh. */
export const boxRequestId = Effect.fn("Nuko.boxRequestId")(function* (
  requestNamespace: string,
  clientRequestId: string | undefined,
) {
  if (clientRequestId === undefined)
    return `box-${yield* SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()))}`;
  const digest = yield* Digest.Digest.pipe(
    Effect.flatMap((service) =>
      service.digest(
        Digest.sha256,
        new TextEncoder().encode(`${requestNamespace}\n${clientRequestId}`),
      ),
    ),
  );
  return `box-${Hex.encode(digest).slice(0, 32)}`;
}, Effect.orDie);

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

type BoxSwitchCaller = Pick<BoxRuntime, "sql" | "parentOf">;

/** The caller thread's switch size when it is on, or null. */
export const switchSizeFor = (
  runtime: BoxSwitchCaller,
  threadId: string | undefined,
  projectId: string | undefined,
) =>
  effectiveSwitch(runtime.sql, { threadId, projectId, parentOf: runtime.parentOf }).pipe(
    Effect.map((value) => (value.on && nukoIsBoxSize(value.size) ? value.size : null)),
  );

/**
 * The box a `delegate_task` call gets: its own `target.box`, else the instabox switch of the
 * calling thread or its project. Undefined for none. An explicit box that cannot be made here is
 * refused; the switch never forces a box where none can go (a linked environment, past the depth).
 */
const boxFor = Effect.fn("Nuko.boxForDelegate")(function* (
  runtime: BoxRuntime,
  scope: McpInvocationScope,
  input: OrchestratorMcpDelegateTaskInput,
) {
  const asked = input.target?.box;
  if (asked === false) return undefined;
  const explicit = asked !== undefined;
  if (input.target?.environmentId !== undefined) {
    if (explicit)
      return yield* refuse(
        "A box is a new machine of its own: omit target.environmentId when you pass target.box.",
      );
    return undefined;
  }
  if (scope.thread === undefined || scope.client?.linked === true) {
    if (explicit)
      return yield* refuse(
        "A box child is asked for by a thread on the machine that owns the box, not over a link.",
      );
    return undefined;
  }
  let size: NukoBoxSize | null = explicit ? nukoBoxSize(asked) : null;
  if (!explicit) {
    const caller = yield* runtime.callerThread(scope.thread.threadId);
    const switched = yield* switchSizeFor(runtime, scope.thread.threadId, caller?.projectId).pipe(
      Effect.orElseSucceed(() => null),
    );
    size = switched === null ? null : (switched as NukoBoxSize);
  }
  if (size === null) return undefined;
  // Never quietly without a box: past the depth limit the call is refused, and box: false runs it here.
  const self = yield* readSelf(runtime.sql).pipe(Effect.orElseSucceed(() => undefined));
  if (self !== undefined && self.depth >= MAX_BOX_DEPTH)
    return yield* refuse(
      `No box was made. A box thread can start boxes only ${MAX_BOX_DEPTH} levels deep${explicit ? "" : ", and the instabox switch is on"}. Pass target.box: false to run it on this box.`,
    );
  return size;
});

/** The caller's checkout, which the box clones: its own worktree when it works in one. */
const callerRepository = Effect.fn("Nuko.boxCallerRepository")(function* (
  runtime: BoxRuntime,
  threadId: string,
) {
  const caller = yield* runtime.callerThread(threadId);
  if (caller === null) return yield* refuse("The calling thread was not found.");
  const project = yield* runtime.projectRoot(caller.projectId);
  if (project === null) return yield* refuse("This thread's project was not found.");
  const root = caller.worktreePath ?? project.root;
  const checkout = yield* readCheckout(root);
  if (checkout === null)
    return yield* refuse(
      "This thread's project has no HTTPS or SSH origin remote for the box to clone. Push it first, or delegate without a box (target.box: false).",
    );
  // The box clones what origin has: the child would work on other code than this thread's.
  const published =
    checkout.branch === null ? "unpublished" : yield* checkoutPublished(root, checkout.branch);
  if (published === "stale")
    return yield* refuse(
      "Origin's branch has commits this checkout has not fetched, so whether the box would get this thread's code is unknown. Run git fetch and try again, or pass target.box: false.",
    );
  if (published === "unpublished")
    return yield* refuse(
      "This thread's branch has commits origin does not have (or tracks no origin branch), and a box clones from origin. Push the branch first, or pass target.box: false.",
    );
  return { ...checkout, title: project.title };
});

const withoutBox = (
  input: OrchestratorMcpDelegateTaskInput,
): BoxDelegateInput & { readonly target?: OrchestratorMcpDelegateTaskInput["target"] } => {
  const { isolation: _isolation, botTools: _botTools, target, orderName, ...others } = input;
  const name = usableOrderName(orderName);
  const rest = name === undefined ? others : { ...others, orderName: name };
  if (target === undefined) return rest;
  const { box: _box, ...plainTarget } = target;
  return { ...rest, target: plainTarget };
};

/**
 * `delegate_task` with `target.box`, or with the switch on: answers at once while the box is made,
 * and the task starts there once it is ready. Undefined when the call gets no box. On a box, the
 * request waits in this box's ledger for its owner, which makes the child box and attaches it.
 */
export const nukoBoxDelegate = Effect.fn("Nuko.boxDelegateRequest")(function* (
  scope: McpInvocationScope,
  input: OrchestratorMcpDelegateTaskInput,
) {
  const runtime = boxRuntime();
  if (runtime === undefined) {
    if (input.target?.box !== undefined && input.target.box !== false)
      return yield* refuse("Boxes are not available on this server.");
    return undefined;
  }
  const size = yield* boxFor(runtime, scope, input);
  if (size === undefined || scope.thread === undefined) return undefined;
  const threadScope = scope as McpThreadInvocationScope;
  const named = input.target;
  if (
    named !== undefined &&
    (named.providerInstanceId !== undefined || named.driverKind !== undefined) &&
    named.model === undefined
  )
    return yield* refuse(
      "A box child on another provider needs target.model: pick one from orchestrator_capabilities. No box was made.",
    );
  if ((input.botTools ?? []).length > 0)
    return yield* refuse(
      "botTools is for a worker on the Bot's machine, and a box child runs on its own box. Omit botTools, or pass target.box: false.",
    );
  if (!(yield* runtime.linksEnabled))
    return yield* refuse(
      "A managed policy turned linked environments off on this machine, and a box is a linked environment. Pass target.box: false.",
    );
  const caller = yield* runtime.callerThread(scope.thread.threadId);
  if (scope.thread.bot === true) {
    const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
    const callerModelSelection = Option.isNone(threadsOpt)
      ? undefined
      : yield* threadsOpt.value.getThreadShell(scope.thread.threadId).pipe(
          Effect.map((shell) => shell?.modelSelection),
          Effect.orElseSucceed(() => undefined),
        );
    const resolvedProvider = input.target?.providerInstanceId ?? callerModelSelection?.instanceId;
    const resolvedModel =
      input.target?.model ??
      (resolvedProvider === callerModelSelection?.instanceId
        ? callerModelSelection?.model
        : undefined);
    yield* nukoGuardThreadLaunch({
      brief: taskPrompt(input),
      title: input.title,
      callerIsBot: true,
      botThreadId: scope.thread.threadId,
      targetEnvironmentLabel: "instabox box",
      requestedProviderInstanceId: resolvedProvider,
      requestedModel: resolvedModel,
      requestedDriverKind: input.target?.driverKind,
    });
  }
  const repository = yield* callerRepository(runtime, scope.thread.threadId);
  const requestId = yield* runtime.requestIdFor(scope.requestNamespace, input.clientRequestId);
  const switchSize = yield* switchSizeFor(runtime, scope.thread.threadId, caller?.projectId).pipe(
    Effect.orElseSucceed(() => null),
  );
  const childInput = withoutBox(input);
  runtime.requestScopes.set(requestId, threadScope);

  const self = yield* readSelf(runtime.sql).pipe(Effect.orElseSucceed(() => undefined));
  if (self !== undefined) {
    // On a box: the owner makes the child box at its next read of this box.
    const nowMs = yield* Clock.currentTimeMillis;
    const boxName = boxNameFor(nowMs, requestId);
    yield* insertRequest(runtime.sql, {
      id: requestId,
      thread_id: scope.thread.threadId,
      box_name: boxName,
      size,
      input_json: encodeJson(childInput),
      scope_json: encodeJson({
        threadId: scope.thread.threadId,
        providerInstanceId: scope.thread.providerInstanceId,
        providerSessionId: scope.thread.providerSessionId,
        requestNamespace: scope.requestNamespace,
      }),
      repository_json: encodeJson(repository),
      switch_size: switchSize,
      created_at: iso(nowMs),
    }).pipe(
      // A retried call keeps its first request; any other failure saved nothing and says so.
      Effect.catchTags({
        SqlError: (error) =>
          readRequest(runtime.sql, requestId).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.flatMap((existing) =>
              existing !== undefined
                ? Effect.void
                : Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: `The box request could not be saved, so no box was asked for: ${error.message}`,
                    }),
                  ),
            ),
          ),
      }),
    );
    return {
      status: "provisioning",
      box: boxName,
      requestId,
      message: `Asked this box's owner for box ${boxName}; it is made within about 1 to 4 minutes, then the task starts there. Its completion wakes this thread (if this turn ends first, a notice wakes it when the box is ready). Do not delegate it again.`,
    } satisfies NukoBoxLaunchPending;
  }

  return yield* runtime.controller
    .delegate({
      scope: threadScope,
      callerThreadId: scope.thread.threadId,
      size,
      repository,
      input: childInput,
      requestId,
      switchSize,
    })
    .pipe(
      Effect.catchTags({
        SqlError: (error) =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `The box request could not be saved, so no box was made: ${error.message}`,
            }),
          ),
      }),
    );
});

/** How long a woken parent has to start its turn before the task is handed back to it. */
const WOKEN_TURN_WAIT = Duration.seconds(90);

/**
 * Starts a box child's task through `RemoteDelegation`, which records it on the parent; that needs
 * a running parent turn, so an ended one is woken first. A task that did not start is handed to
 * the parent. This fails when the box never said whether it started: its own threads then decide.
 */
export const makeDeliver =
  (deps: {
    readonly remote: RemoteDelegation.RemoteDelegation["Service"];
    readonly threads: ThreadManagement.ThreadManagementService["Service"];
    readonly wake: BoxRuntime["wake"];
    /** The driver of a provider instance here, so the box picks its own instance of it. */
    readonly driverOf: (instanceId: string) => Effect.Effect<ProviderDriverKind | undefined>;
    /** Records the child thread on the box, for the ledger. */
    readonly recorded?: (
      requestId: string,
      childThreadId: string,
      taskId: NodeId,
    ) => Effect.Effect<void>;
  }) =>
  (request: BoxDelegateRequest, place: BoxPlace): Effect.Effect<boolean, OrchestratorMcpFailure> =>
    Effect.gen(function* () {
      const callerThreadId = request.callerThreadId;
      const target = request.input.target ?? {};
      // A box names its provider instances its own way (claude_px, not claudeAgent): unless the
      // caller named one, the box picks its instance of the parent's driver, with the parent's model.
      const parentModel = yield* deps.threads.getThreadShell(callerThreadId).pipe(
        Effect.map((shell) => shell?.modelSelection),
        Effect.orElseSucceed(() => undefined),
      );
      // The parent's model only goes with the parent's own driver; a named provider names its model.
      const namedProvider =
        target.providerInstanceId !== undefined || target.driverKind !== undefined;
      const driverKind = namedProvider
        ? undefined
        : yield* deps.driverOf(request.scope.thread.providerInstanceId);
      const startTarget = {
        ...target,
        ...(driverKind === undefined ? {} : { driverKind }),
        ...(!namedProvider && target.model === undefined && parentModel !== undefined
          ? { model: parentModel.model }
          : {}),
        environmentId: place.environmentId,
        projectId: place.projectId,
      };
      // The same target the start uses, so a manual start runs where this one would have.
      const shown = Object.entries(startTarget)
        .filter(([, value]) => typeof value === "string")
        .map(([key, value]) => `${key}: "${String(value)}"`)
        .join(", ");
      const manual = (reason: string) =>
        deps.wake({
          threadId: callerThreadId,
          key: `nuko-box:${place.requestId}:start`,
          outcome: "completed",
          text: [
            `Box ${place.boxName} is ready, but its task did not start from here: ${reason}`,
            `To run it there, call delegate_task again with the same task and target: { ${shown} }. Request ${place.requestId}.`,
          ].join("\n"),
        });
      const parentRunning = deps.threads.getThreadRecords(callerThreadId, ["runs"]).pipe(
        Effect.map(({ runs }) =>
          runs.some(
            (run) =>
              ThreadManagement.isActiveRun(run) &&
              run.rootNodeId !== null &&
              run.providerInstanceId === request.scope.thread.providerInstanceId,
          ),
        ),
        Effect.orElseSucceed(() => false),
      );
      let wakes = 0;
      const parentAwake = Effect.gen(function* () {
        if (yield* parentRunning) return;
        wakes += 1;
        yield* deps.wake({
          threadId: callerThreadId,
          key: `nuko-box:${place.requestId}:starting-${wakes}`,
          outcome: "completed",
          text: `Box ${place.boxName} is ready; its task is starting there now. Its completion wakes this thread. Do not delegate it again. Request ${place.requestId}.`,
        });
        const woke = yield* parentRunning.pipe(
          Effect.flatMap((running) =>
            running ? Effect.succeed(true) : Effect.fail("not yet" as const),
          ),
          Effect.retry({ schedule: Schedule.spaced(Duration.seconds(1)) }),
          Effect.timeoutOption(WOKEN_TURN_WAIT),
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false),
        );
        if (!woke)
          return yield* new OrchestratorMcpFailure({
            code: "parent_not_active",
            message: "this thread's turn had ended and did not start again.",
          });
      });
      let replyLost = false;
      const started = yield* askBoxToStart(
        parentAwake.pipe(
          Effect.andThen(
            deps.remote.delegate(request.scope, {
              ...request.input,
              // The box is the isolation; the task's completion always wakes the parent.
              mode: "async",
              clientRequestId: `nuko-box:${place.requestId}`,
              target: startTarget,
            }),
          ),
          Effect.tapError((error) =>
            Effect.sync(() => {
              replyLost ||= error.code === "orchestration_error";
            }),
          ),
        ),
      ).pipe(Effect.result);
      if (started._tag === "Failure") {
        if (replyLost) return yield* started.failure;
        yield* manual(started.failure.message);
        return false;
      }
      if (deps.recorded !== undefined) {
        const child = yield* deps.threads
          .getThreadRecords(callerThreadId, ["subagents"], {
            subagentIds: [started.success.taskId],
          })
          .pipe(
            Effect.map(({ subagents }) => subagents[0]?.remoteChild?.threadId),
            Effect.orElseSucceed(() => undefined),
          );
        if (child !== undefined)
          yield* deps.recorded(place.requestId, child, started.success.taskId);
      }
      return true;
    });

/** A thread scope for a box request made before a restart, as the remote follower builds one. */
export const rebuiltScope = (
  environmentId: EnvironmentId,
  parts: {
    readonly threadId: string;
    readonly providerInstanceId: string;
    readonly providerSessionId: string;
    readonly requestNamespace: string;
  },
): McpThreadInvocationScope =>
  ({
    environmentId,
    requestNamespace: parts.requestNamespace,
    thread: {
      threadId: parts.threadId as ThreadId,
      providerSessionId: parts.providerSessionId,
      providerInstanceId: parts.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  }) as unknown as McpThreadInvocationScope;
