// oxlint-disable effecttsgo/node-builtin-import -- The link's label is this device's name; archives are files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type NodeId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { NukoBoxOption } from "@t3tools/contracts/nuko/boxOption";
import { nukoBoxSize } from "@t3tools/contracts/nuko/boxes";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type * as Tool from "effect/ai/Tool";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { ListThreadPullRequestsResult } from "../../mcp/toolkits/pullRequests/tools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as Project from "../../project/ProjectService.ts";
import { nukoSubjectKey } from "../botChat/askSource.ts";
import * as BotChat from "../botChat/BotChatService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { nukoClip } from "../botChat/clip.ts";
import { nukoGuardAlreadyHandledLaunch } from "../alreadyHandled/hooks.ts";
import { nukoGuardThreadLaunch } from "../constitution/preAction.ts";
import {
  boxSnapshot,
  type BoxControllerDeps,
  type BoxLaunchRequest,
  makeBoxController,
} from "./controller.ts";
import { boxRequestId, makeDeliver, switchSizeFor } from "./delegate.ts";
import { InstaboxClient } from "./instabox.ts";
import {
  type BoxLifetime,
  makeBoxLifetime,
  NEEDS_OWNER_OPTIONS,
  PR_CHECK_EVERY_MS,
  WATCH_EVERY_MS,
} from "./lifetime.ts";
import { boxCardAnswer } from "./lifetimeRules.ts";
import { boxLimits } from "./limits.ts";
import { managedBoxes, setBoxForwardedListener, setSavedThreadLookup } from "./registry.ts";
import { NukoGh } from "../pullRequests/github.ts";
import { BoxPairingCode } from "./pairing.ts";
import {
  NukoPeerBoxAttach,
  NukoPeerBoxChild,
  NukoPeerBoxRequests,
  type PeerBoxChildInput,
  sweepInterruptedAttaches,
} from "./peer.ts";
import { makeBoxReader, BUSY_READ_MS } from "./reader.ts";
import { readCheckout } from "./repository.ts";
import { attachedRequests, requestStore, updateRequest } from "./requests.ts";
import { boxRuntime, type BoxRuntime, setBoxRuntime } from "./runtime.ts";
import { boxStore, readBox, updateBox } from "./store.ts";
import { effectiveSwitch, readSelf, readSwitch, switchStore, writeSwitch } from "./switches.ts";
import { ensureUsageTables, OBSERVE_EVERY_MS } from "./usage.ts";
import { BoxReaderCall } from "./wake.ts";
import { boxSpendWatcherEnabled, observeLedger, observeOrg } from "./watcher.ts";
import { fileLaunched } from "../jobStatus/cardOrders.ts";
import { ownerWords } from "../owner.ts";
import { workerLaunchClaims } from "../openWork/openWorkStore.ts";

type LaunchParams = Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;
const ProjectCreate = ProjectToolkit.tools.t3_project_create;

const encodeFailed = (name: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `The ${name} parameters did not encode.`,
  });
const encodeProjectCreate = Schema.encodeUnknownEffect(ProjectCreate.parametersSchema);
const encodeBoxRequests = Schema.encodeUnknownEffect(NukoPeerBoxRequests.parametersSchema);
const encodeBoxAttach = Schema.encodeUnknownEffect(NukoPeerBoxAttach.parametersSchema);
const encodeBoxChild = Schema.encodeUnknownEffect(NukoPeerBoxChild.parametersSchema);

// Set by the layer at start: pull request 2's lifetime, which delegation and launches tell about
// new boxes and turns (`nukoBoxLifetime()`).
let lifetimeRef: BoxLifetime | undefined;

/** The tools this server calls on its boxes as itself, with their parameter encoders. */
const serverCallEncoders: Record<
  string,
  (params: unknown) => Effect.Effect<unknown, OrchestratorMcpFailure>
> = {
  [ProjectCreate.name]: (params) =>
    encodeProjectCreate(params).pipe(Effect.mapError(() => encodeFailed(ProjectCreate.name))),
  [NukoPeerBoxRequests.name]: (params) =>
    encodeBoxRequests(params).pipe(Effect.mapError(() => encodeFailed(NukoPeerBoxRequests.name))),
  [NukoPeerBoxAttach.name]: (params) =>
    encodeBoxAttach(params).pipe(Effect.mapError(() => encodeFailed(NukoPeerBoxAttach.name))),
  [NukoPeerBoxChild.name]: (params) =>
    encodeBoxChild(params).pipe(Effect.mapError(() => encodeFailed(NukoPeerBoxChild.name))),
};
const missingEncoder = () => Effect.fail(encodeFailed("server call"));

export const boxFollowEnd = (
  sql: SqlClient.SqlClient,
  bots: Option.Option<Pick<BotService.BotService["Service"], "isBot">>,
): BoxControllerDeps["followEnd"] =>
  Effect.fn("Nuko.boxFollowEnd")(function* (input) {
    if (Option.isSome(bots) && (yield* bots.value.isBot(input.callerThreadId))) return;
    const { callerThreadId: ownerId, environmentId, threadId, runId, title } = input;
    yield* workerLaunchClaims(sql).open({ ownerId, environmentId, threadId, runId, title });
  }, Effect.orDie);

const CLEANUP_RETRY = Duration.minutes(10);

/**
 * The running box lifetime, for delegation on boxes: `noteTurnStarted` when work is handed to a box
 * thread, `onParentSettled` when a parent thread settles, `childBoxesOf` for a parent's boxes.
 * Undefined while the layer is not running.
 *
 * @public delegation on boxes (pull request 3) calls it.
 */
export const nukoBoxLifetime = () => lifetimeRef;

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const hostLabel = () =>
  `${
    NodeOS.hostname()
      .replace(/\.local$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "device"
  }-nuko`;

/**
 * `t3_thread_launch` with `box`: refuses what a box cannot take, then answers at once with the
 * box's name and a request id while the box is made; the caller's thread is woken when it is ready
 * or failed. It never launches here instead. With `notifyOnCompletion`, `notifyWhenEnds` is
 * registered once the thread runs there, as for any launch on a linked environment.
 */
export const nukoBoxLaunch = Effect.fn("Nuko.boxLaunchRequest")(function* (
  input: LaunchParams,
  linkOrigin: unknown,
  notifyWhenEnds?: BoxLaunchRequest["notifyWhenEnds"],
) {
  const size = nukoBoxSize(input.box);
  if (size === null) return yield* refuse("No box was asked for.");
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (linkOrigin !== undefined || scope.client?.linked === true)
    return yield* refuse(
      "A box is made by the machine that owns it. Call t3_thread_launch with box from that machine, without environmentId.",
    );
  if (scope.thread === undefined)
    return yield* refuse("A box launch needs a calling thread: it is woken when the box is ready.");
  if ((input.attachments ?? []).length > 0)
    return yield* refuse("A box launch takes no attachments. Send them once the thread runs.");
  if (input.workspaceStrategy?.type === "existing_worktree")
    return yield* refuse(
      "A box starts from a fresh clone: use workspaceStrategy root or worktree.",
    );
  // A fresh clone has only what is pushed: a local base would quietly become the default branch.
  if (
    input.workspaceStrategy?.type === "worktree" &&
    (input.workspaceStrategy.startFromOrigin !== true ||
      !(input.workspaceStrategy.baseRef?.startsWith("origin/") ?? false))
  )
    return yield* refuse(
      "A box clones from origin: use a worktree with an origin/<branch> baseRef and startFromOrigin: true, after pushing what it needs.",
    );
  const boxes = boxRuntime();
  if (boxes === undefined) return yield* refuse("Boxes are not available on this server.");
  if ((yield* readSelf(boxes.sql).pipe(Effect.orElseSucceed(() => undefined))) !== undefined)
    return yield* refuse(
      "This thread runs on a box, which makes no boxes itself. Use delegate_task with target.box for a child on its own box.",
    );
  if (!(yield* boxes.linksEnabled))
    return yield* refuse(
      "A managed policy turns linked environments off on this machine, and a box is a linked environment.",
    );

  const requestId = yield* boxRequestId(scope.requestNamespace, input.clientRequestId);
  const replayingBox =
    input.clientRequestId !== undefined &&
    (yield* readBox(boxes.sql, requestId).pipe(Effect.orElseSucceed(() => undefined))) !==
      undefined;

  const caller = yield* boxes.callerThread(scope.thread.threadId);

  // The Bot launch guard runs here too (including idle launches with a title/owner request):
  // a box launch never reaches the local launch path. Pass only explicit input.modelSelection:
  // when omitted, the box picks its own default, so named-model requests must pass modelSelection explicitly.
  yield* nukoGuardThreadLaunch({
    brief: input.message ?? "",
    title: input.title,
    callerIsBot: scope.thread.bot === true,
    botThreadId: scope.thread.threadId,
    // The brief runs on a new box, not on this machine.
    targetEnvironmentLabel: "instabox box",
    requestedProviderInstanceId: input.modelSelection?.instanceId,
    requestedModel: input.modelSelection?.model,
  });
  if (!replayingBox && input.message?.trim()) {
    yield* nukoGuardAlreadyHandledLaunch({
      callerIsBot: scope.thread.bot === true,
      title: input.title,
      brief: input.message,
      overrideAlreadyHandled: input.overrideAlreadyHandled,
    });
  }

  let repository = null;
  if (input.scratch !== true) {
    const projectId = input.projectId ?? caller?.projectId ?? null;
    if (projectId === null)
      return yield* refuse("Pass projectId or scratch: true: this thread has no project to clone.");
    const project = yield* boxes.projectRoot(projectId);
    if (project === null) return yield* refuse("The project was not found.");
    // The caller's own worktree, when it works in this project, has the branch it means.
    const checkout = yield* readCheckout(
      caller?.projectId === projectId && caller.worktreePath !== null
        ? caller.worktreePath
        : project.root,
    );
    if (checkout === null)
      return yield* refuse(
        "The project has no HTTPS or SSH origin remote for the box to clone. Use scratch: true, or push it first.",
      );
    repository = { ...checkout, title: project.title };
  }

  // The box's threads inherit the switch that applies to the new thread: its project's, not the caller's.
  const callerProject = (yield* boxes.callerThread(scope.thread.threadId))?.projectId;
  const switchSize = yield* switchSizeFor(
    boxes,
    scope.thread.threadId,
    input.scratch === true ? undefined : (input.projectId ?? callerProject),
  ).pipe(Effect.orElseSucceed(() => null));
  const {
    box: _box,
    projectId: _projectId,
    scratch: _scratch,
    clientRequestId: _clientRequestId,
    overrideAlreadyHandled: _overrideAlreadyHandled,
    // This server registers the notice below; the box does not get a second one.
    notifyOnCompletion,
    ...params
  } = input;
  return yield* boxes.controller
    .launch({
      scope,
      callerThreadId: scope.thread.threadId,
      size,
      repository,
      params,
      requestId,
      switchSize,
      // A Bot already hears its box worker end through its linked-worker watch.
      notifyWhenEnds:
        notifyOnCompletion === true && scope.thread.bot !== true ? notifyWhenEnds : undefined,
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

/**
 * The box a `t3_thread_launch` gets: its own `box`, else the switch of the calling thread or target
 * project. None for `box: false`, a linked environment's launch, or an outside client. On a box a
 * switched launch is refused: children get boxes through delegate_task.
 */
export const nukoLaunchBox = Effect.fn("Nuko.boxForLaunch")(function* (
  input: LaunchParams,
  linkOrigin: unknown,
) {
  if (input.box !== undefined) return input.box === false ? undefined : input.box;
  const boxes = boxRuntime();
  if (boxes === undefined) return undefined;
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (linkOrigin !== undefined || scope.client?.linked === true || scope.thread === undefined)
    return undefined;
  const caller = yield* boxes.callerThread(scope.thread.threadId);
  const projectId = input.scratch === true ? undefined : (input.projectId ?? caller?.projectId);
  const size = yield* switchSizeFor(boxes, scope.thread.threadId, projectId).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (size === null) return undefined;
  if ((yield* readSelf(boxes.sql).pipe(Effect.orElseSucceed(() => undefined))) !== undefined)
    return yield* refuse(
      "The instabox switch is on, and a thread on a box starts box children with delegate_task, not t3_thread_launch. Use delegate_task, or pass box: false to launch on this box.",
    );
  return { size } as NukoBoxOption;
});

/**
 * A thread a thread launched here inherits its thread-level switch, on or off, so its own launches
 * and subagents follow it; a project's switch applies to the child by itself.
 */
export const nukoInheritBoxSwitch = Effect.fn("Nuko.boxInheritSwitch")(
  function* (parentThreadId: string | undefined, childThreadId: string) {
    const boxes = boxRuntime();
    if (boxes === undefined || parentThreadId === undefined) return;
    if ((yield* readSwitch(boxes.sql, "thread", childThreadId)) !== undefined) return;
    const inherited = yield* effectiveSwitch(boxes.sql, {
      threadId: parentThreadId,
      projectId: undefined,
      parentOf: boxes.parentOf,
    });
    // Only a switch set on the thread or its parents is copied; a box's default stays below its project.
    if (inherited.from !== "thread" && inherited.from !== "parent") return;
    yield* writeSwitch(boxes.sql, {
      scope: "thread",
      id: childThreadId,
      on: inherited.on,
      size: inherited.size,
      setBy: `inherited:${parentThreadId}`,
      setAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
    });
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("A launched thread could not inherit its instabox switch.", { cause }),
  ),
);

/** Delegation is built after this layer; its layer hands the runtime its RemoteDelegation. */
let delegation:
  | {
      readonly remote: RemoteDelegation.RemoteDelegation["Service"];
      readonly threads: ThreadManagement.ThreadManagementService["Service"];
      readonly driverOf: (instanceId: string) => Effect.Effect<ProviderDriverKind | undefined>;
    }
  | undefined;

/**
 * Hands box delivery the RemoteDelegation and thread services, which are built after the boxes
 * layer (`server.ts` provides this one where delegation is available).
 */
export const nukoBoxDelegationLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const remote = yield* RemoteDelegation.RemoteDelegation;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    delegation = {
      remote,
      threads,
      driverOf: (instanceId) =>
        providers.getProviders.pipe(
          Effect.map((all) => all.find((provider) => provider.instanceId === instanceId)?.driver),
        ),
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        delegation = undefined;
      }),
    );
  }),
);

const answersAs = (httpClient: HttpClient.HttpClient) => (url: string) =>
  httpClient.execute(HttpClientRequest.get(`${url}/.well-known/t3/environment`)).pipe(
    Effect.flatMap((response) => (response.status === 200 ? response.json : Effect.succeed(null))),
    Effect.map((body) => {
      const id = (body as { readonly environmentId?: unknown } | null)?.environmentId;
      return typeof id === "string" ? id : null;
    }),
    Effect.timeout(Duration.seconds(10)),
    Effect.orElseSucceed(() => null),
  );

/** Thread statuses with a turn under way, background work included: such a box is not deleted. */
const BOX_THREAD_LIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** A delegated task in one of these has ended: its box child goes by the lifetime's rules. */
const TASK_ENDED = new Set(["completed", "failed", "cancelled"]);

/**
 * Starts the box controller: ensures the ledger, sweeps what a restart cut short, and lets
 * `t3_thread_launch` make boxes. Provisioning runs in this layer's scope.
 */
export const nukoBoxesLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* boxStore;
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    yield* switchStore;
    const requests = yield* requestStore;
    const instabox = yield* InstaboxClient;
    const links = yield* PeerLinks.PeerLinks;
    const forwarding = yield* PeerForwarding.PeerForwarding;
    const peers = yield* PeerMcpClient.PeerMcpClient;
    const httpClient = yield* HttpClient.HttpClient;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* Project.ProjectService;
    const bots = yield* Effect.serviceOption(BotService.BotService);
    const ownerEnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    const layerScope = yield* Effect.scope;
    const orgWideSpend = boxSpendWatcherEnabled(process.env);
    yield* ensureUsageTables(sql);

    /**
     * A Bot hears it through its linked-launch wake (the Bot watch mechanism, batched and kept
     * once per key); any other thread gets the same system notification queued as a message.
     */
    const tellCaller = Effect.fn("Nuko.boxWake")(function* (input: {
      readonly threadId: Parameters<typeof threads.getThreadShell>[0];
      readonly key: string;
      readonly text: string;
      readonly outcome: "completed" | "failed" | "unknown";
    }) {
      const summary = nukoClip(input.text.split("\n")[0] ?? "", 200);
      const notification = {
        source: { kind: "system" as const },
        outcome: input.outcome,
        summary,
        detail: input.text,
      };
      if (Option.isSome(bots)) {
        const woke = yield* bots.value
          .wakeLinkedLaunch({
            botThreadId: input.threadId,
            key: input.key,
            text: input.text,
            notification,
            ends: [],
            urgent: true,
            needsYou: input.outcome === "failed",
          })
          .pipe(Effect.orElseSucceed(() => false));
        if (woke) return true;
      }
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (shell === undefined) return false;
      if (shell === null || shell.deletedAt !== null) return true;
      return yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(input.key),
          threadId: input.threadId,
          messageId: MessageId.make(input.key),
          text: input.text,
          notification,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          // A notice starts its run with a notification item, which this read-back skips: it
          // was accepted (as in maintenanceStatus.ts).
          Effect.catchTags({
            ThreadManagementDurableRunProjectionError: () => Effect.succeed(true),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not tell a thread how its box launch ended.", {
              threadId: input.threadId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
    });
    const wake = (input: Parameters<typeof tellCaller>[0]) => tellCaller(input).pipe(Effect.asVoid);

    const fork = (effect: Effect.Effect<void>) =>
      effect.pipe(Effect.forkIn(layerScope), Effect.asVoid);
    const fullAccess = { runtimeMode: "full-access", interactionMode: "default" } as const;

    /** A T3 tool on a linked environment, as this server's own full-access link. */
    const callAsServer = <T extends Tool.Any>(
      environmentId: EnvironmentId,
      tool: T,
      params: Tool.Parameters<T>,
    ): Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure> =>
      (serverCallEncoders[tool.name] ?? missingEncoder)(params).pipe(
        Effect.flatMap((args) =>
          peers.call({
            environmentId,
            tool: tool.name,
            arguments: args as Record<string, unknown>,
            limits: fullAccess,
            success: tool.successSchema as Schema.Decoder<Tool.Success<T>>,
          }),
        ),
      ) as Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;

    /** Notes the box child's thread in whichever ledger has the request. */
    const recorded = Effect.fn("Nuko.boxRecorded")(
      function* (requestId: string, childThreadId: string, taskId: string) {
        const own = yield* readBox(sql, requestId);
        if (own !== undefined) {
          yield* updateBox(sql, requestId, { thread_id: childThreadId });
          // Pull request 2's lifetime watches the task's turn on the box from now on.
          if (own.environment_id !== null && lifetimeRef !== undefined)
            yield* lifetimeRef.noteTurnStarted(own.environment_id, childThreadId);
        } else
          yield* updateRequest(requests, requestId, {
            state: "delegated",
            child_thread_id: childThreadId,
            task_id: taskId,
            updated_at: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
          });
      },
      Effect.ignoreCause({ log: true }),
    );

    const deliver: BoxRuntime["deliver"] = (request, place) => {
      const services = delegation;
      if (services === undefined)
        return wake({
          threadId: request.callerThreadId,
          key: `nuko-box:${place.requestId}:start`,
          outcome: "completed",
          text: `Box ${place.boxName} is ready, but delegation is not running on this server. To run the task there, call delegate_task again with the same task and target: { environmentId: "${place.environmentId}" }. Request ${place.requestId}.`,
        }).pipe(Effect.as(false));
      return makeDeliver({
        ...services,
        wake,
        recorded: (requestId, childThreadId, taskId) =>
          fileLaunched(sql, request.input, {
            botThreadId: request.callerThreadId,
            environmentId: place.environmentId,
            threadId: ThreadId.make(childThreadId),
          }).pipe(Effect.andThen(recorded(requestId, childThreadId, taskId))),
      })(request, place);
    };

    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const limits = Option.isSome(serverSettings)
      ? serverSettings.value.getSettings.pipe(
          Effect.map((settings) => boxLimits(settings, process.env)),
          Effect.tapError((error) =>
            Effect.logWarning(
              "Box limits could not be read from server settings; refusing launch.",
              {
                error,
              },
            ),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  "The box limits could not be read from server settings, so no box was made.",
              }),
          ),
        )
      : Effect.succeed(boxLimits(DEFAULT_SERVER_SETTINGS, process.env));
    const controller = yield* makeBoxController({
      sql,
      instabox,
      ownerEnvironmentId,
      ownerLabel: hostLabel(),
      links,
      forward: forwarding.call,
      registerProject: (environmentId, project) =>
        // This server's own full-access link to a box it just made, not a caller's limits.
        callAsServer(environmentId, ProjectCreate, project),
      answersAs: answersAs(httpClient),
      wake,
      followEnd: boxFollowEnd(sql, bots),
      fork,
      limits,
      snapshot: boxSnapshot(process.env),
      orgWideSpend,
      identify: (environmentId, self) =>
        callAsServer(environmentId, NukoPeerBoxRequests, { identify: self }).pipe(Effect.asVoid),
      deliver,
      attach: (parentEnvironmentId, input, pairingCode) =>
        callAsServer(parentEnvironmentId, NukoPeerBoxAttach, input).pipe(
          Effect.asVoid,
          // The code goes in the request's metadata (pairing.ts), never in its arguments.
          pairingCode === null
            ? (effect) => effect
            : Effect.provideService(BoxPairingCode, Redacted.make(pairingCode)),
        ),
    });
    const config = yield* ServerConfig.ServerConfig;
    const gh = yield* NukoGh;
    const botChat = yield* Effect.serviceOption(BotChat.NukoBotChat);
    const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const ownLink = { runtimeMode: "full-access", interactionMode: "default" } as const;

    /** The caller when it is a Bot, else the chief: the chat that holds a card for the owner. */
    const cardBot = Effect.fn("Nuko.boxCardBot")(function* (callerThreadId: string | null) {
      if (Option.isNone(projections)) return null;
      const store = projections.value;
      if (callerThreadId !== null) {
        const caller = yield* store
          .findThread(ThreadId.make(callerThreadId))
          .pipe(Effect.orElseSucceed(() => null));
        if (caller !== null && nukoIsBot(caller)) return ThreadId.make(caller.id);
      }
      const bots = yield* store.listBots().pipe(Effect.orElseSucceed(() => []));
      for (const { threadId } of bots) {
        const bot = yield* store.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
        if (bot !== null && nukoIsBot(bot) && bot.botConfig.chief === true)
          return ThreadId.make(bot.id);
      }
      return null;
    });

    /**
     * A nested box is linked to its parent box, not here: the parent box environment that holds
     * its link, or null for a box linked here.
     */
    const linkHolder = (environmentId: EnvironmentId) =>
      sql<{ readonly parent_environment_id: string | null }>`
        SELECT parent_environment_id FROM nuko_boxes
        WHERE environment_id = ${environmentId} AND kind = 'nested'
        ORDER BY created_at DESC LIMIT 1
      `.pipe(
        Effect.map((rows) => (rows[0]?.parent_environment_id ?? null) as EnvironmentId | null),
        Effect.mapError((error) => ({ message: `box ledger: ${error.message}` })),
      );

    /** One `t3_peer_box_child` call on the parent box that holds a nested box's link. */
    const throughParent = (
      parent: EnvironmentId,
      environmentId: EnvironmentId,
      call: PeerBoxChildInput["call"],
      args?: Record<string, unknown>,
    ) =>
      callAsServer(parent, NukoPeerBoxChild, {
        environmentId,
        call,
        ...(args === undefined ? {} : { arguments: args }),
      }).pipe(Effect.map((answer) => answer.result));

    /** A T3 tool on a box as this server: directly, or through the parent box of a nested one. */
    const callBox = <A>(
      environmentId: EnvironmentId,
      tool: "t3_thread_read" | "t3_thread_list" | "list_thread_pull_requests",
      args: Record<string, unknown>,
      success: Schema.Decoder<A>,
    ): Effect.Effect<A, { readonly message: string }> =>
      linkHolder(environmentId).pipe(
        Effect.flatMap((parent): Effect.Effect<A, { readonly message: string }> =>
          parent === null
            ? peers.call({ environmentId, tool, arguments: args, limits: ownLink, success })
            : throughParent(parent, environmentId, tool, args).pipe(
                Effect.flatMap((result) =>
                  Schema.decodeUnknownEffect(success)(result).pipe(
                    Effect.mapError((error) => ({ message: `${tool}: ${error.message}` })),
                  ),
                ),
              ),
        ),
      );

    const lifetime = makeBoxLifetime({
      sql,
      instabox,
      ownerEnvironmentId,
      readThread: (environmentId, input) =>
        callBox(environmentId, "t3_thread_read", { ...input }, OrchestratorMcpThreadReadResult),
      listPullRequests: Effect.fn("Nuko.boxListPullRequests")(function* (environmentId, threadId) {
        const all: Array<{ readonly url: string; readonly state: string | null }> = [];
        let cursor: string | null = null;
        for (let page = 0; page < 20; page++) {
          const result: ListThreadPullRequestsResult = yield* callBox(
            environmentId,
            "list_thread_pull_requests",
            { threadId, ...(cursor === null ? {} : { cursor }) },
            ListThreadPullRequestsResult,
          );
          for (const pr of result.pullRequests) all.push({ url: pr.url, state: pr.state });
          cursor = result.nextCursor;
          if (cursor === null) break;
        }
        return all;
      }),
      gh: gh.run,
      unlink: (environmentId) =>
        linkHolder(environmentId).pipe(
          Effect.flatMap((parent): Effect.Effect<unknown, { readonly message: string }> =>
            parent === null
              ? links.unlink(environmentId)
              : throughParent(parent, environmentId, "unlink"),
          ),
        ),
      isLinked: (environmentId) =>
        linkHolder(environmentId).pipe(
          Effect.flatMap((parent): Effect.Effect<boolean, { readonly message: string }> =>
            parent === null
              ? links.get(environmentId).pipe(Effect.map(Option.isSome))
              : throughParent(parent, environmentId, "linked").pipe(
                  Effect.map((result) => result === true),
                ),
          ),
        ),
      listThreads: Effect.fn("Nuko.boxListThreads")(function* (environmentId) {
        const all: Array<{ threadId: string; updatedAt: string; busy: boolean }> = [];
        let cursor: number | null = null;
        for (let page = 0; page < 20; page++) {
          const result: OrchestratorMcpThreadListResult = yield* callBox(
            environmentId,
            "t3_thread_list",
            {
              allProjects: true,
              includeSubagents: true,
              limit: 100,
              ...(cursor === null ? {} : { cursor }),
            },
            OrchestratorMcpThreadListResult,
          );
          for (const thread of result.threads)
            all.push({
              threadId: thread.threadId,
              updatedAt: thread.updatedAt,
              busy:
                BOX_THREAD_LIVE.has(thread.status) ||
                (thread.pendingBackgroundTasks ?? []).length > 0,
            });
          cursor = result.nextCursor;
          if (cursor === null) break;
        }
        // A list cut short could miss the thread that runs: the delete waits instead.
        if (cursor !== null) return yield* Effect.fail({ message: "too many threads to list" });
        return all;
      }),
      writeArchive: (boxName, files) =>
        Effect.tryPromise({
          try: async () => {
            const safe = boxName.replace(/[^A-Za-z0-9._-]/g, "-") || "box";
            const dir = NodePath.join(config.baseDir, "boxes", "archive", safe);
            await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
            for (const [name, content] of Object.entries(files))
              await NodeFSP.writeFile(NodePath.join(dir, name), content, { mode: 0o600 });
            return dir;
          },
          catch: (error) => ({ message: error instanceof Error ? error.message : String(error) }),
        }),
      localThreadSettled: (threadId) =>
        threads.getThreadShell(threadId as Parameters<typeof threads.getThreadShell>[0]).pipe(
          Effect.map(
            (shell) =>
              shell === null ||
              shell.deletedAt !== null ||
              shell.archivedAt !== null ||
              shell.settledAt !== null,
          ),
          Effect.orElseSucceed(() => false),
        ),
      raiseNeedsOwner: Effect.fn("Nuko.boxRaiseNeedsOwner")(function* (input) {
        if (Option.isNone(botChat)) return null;
        const bot = yield* cardBot(input.callerThreadId);
        if (bot === null) return null;
        const asked = yield* botChat.value
          .ask({
            botThreadId: bot,
            question: input.question,
            options: (input.options ?? NEEDS_OWNER_OPTIONS).map((option) => ({ ...option })),
            runId: null,
            subject: nukoSubjectKey(input.key) ?? input.key,
          })
          .pipe(Effect.result);
        if (asked._tag === "Failure") {
          yield* Effect.logWarning(`Could not put a box card on ${ownerWords().possessive} list.`, {
            error: asked.failure.message,
          });
          return null;
        }
        return asked.success.questionId;
      }),
      needsOwnerAnswer: (questionId) =>
        Option.isNone(botChat)
          ? Effect.succeed("pending" as const)
          : botChat.value.questionState(questionId).pipe(
              Effect.map(boxCardAnswer),
              Effect.orElseSucceed(() => "pending" as const),
            ),
      closeNeedsOwner: Effect.fn("Nuko.boxCloseNeedsOwner")(function* (input) {
        if (Option.isNone(botChat)) return;
        const bot = yield* cardBot(input.callerThreadId);
        if (bot === null) return;
        yield* botChat.value
          .closeQuestion({ botThreadId: bot, questionId: input.questionId, reason: input.reason })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not close a box card that no longer applies.", {
                questionId: input.questionId,
                error: error.message,
              }),
            ),
            Effect.asVoid,
          );
      }),
      wake: tellCaller,
      fork: (effect) => effect.pipe(Effect.forkIn(layerScope), Effect.asVoid),
    });
    yield* lifetime.init;
    // A box whose task the parent started by hand (after a refused automatic start) learns its
    // thread from that launch, so the lifetime can watch and delete it like any other.
    const adoptLaunch = Effect.fn("Nuko.boxAdoptLaunch")(function* (
      environmentId: string,
      result: unknown,
    ) {
      const threadId =
        typeof result === "object" && result !== null && "threadId" in result
          ? (result as { readonly threadId: unknown }).threadId
          : undefined;
      if (typeof threadId !== "string") return;
      const rows = yield* sql<{ readonly id: string }>`
        SELECT id FROM nuko_boxes WHERE environment_id = ${environmentId} AND kind = 'delegate'
        AND state = 'ready' AND thread_id IS NULL
      `;
      for (const row of rows) yield* updateBox(sql, row.id, { thread_id: threadId });
      if (rows.length > 0) yield* lifetime.noteTurnStarted(environmentId, threadId);
    });
    setBoxForwardedListener((environmentId, tool, params, result) =>
      tool === "t3_thread_launch"
        ? adoptLaunch(environmentId, result).pipe(Effect.ignoreCause({ log: true }))
        : lifetime.noteForwarded(environmentId, tool, params, result),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => setBoxForwardedListener(undefined)));
    setSavedThreadLookup(lifetime.savedThread);
    yield* Effect.addFinalizer(() => Effect.sync(() => setSavedThreadLookup(undefined)));

    lifetimeRef = lifetime;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        lifetimeRef = undefined;
      }),
    );

    const runtime: BoxRuntime = {
      controller,
      sql,
      environmentId: ownerEnvironmentId,
      // Only a managed policy turns links off, and it holds while this server runs.
      linksEnabled: Effect.succeed(links.disabled === undefined),
      projectRoot: (projectId) =>
        projects.getById(projectId).pipe(
          Effect.map(
            Option.match({
              onNone: () => null,
              onSome: (project) => ({ root: project.workspaceRoot, title: project.title }),
            }),
          ),
          Effect.orElseSucceed(() => null),
        ),
      callerThread: (threadId) =>
        threads.getThreadShell(threadId as ThreadId).pipe(
          Effect.map((shell) =>
            shell === null
              ? null
              : { projectId: shell.projectId, worktreePath: shell.worktreePath ?? null },
          ),
          Effect.orElseSucceed(() => null),
        ),
      parentOf: (threadId) =>
        threads.getThreadShell(threadId as ThreadId).pipe(
          Effect.map((shell) =>
            shell?.lineage.relationshipToParent === "subagent"
              ? (shell.lineage.parentThreadId ?? null)
              : null,
          ),
          Effect.orElseSucceed(() => null),
        ),
      anyTurnRunning: threads.listActiveShellIndex().pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(
            entries.filter((entry) => entry.mayBeLive),
            (entry) =>
              threads.getThreadShell(entry.id).pipe(
                Effect.map((shell) => shell !== null && shell.activeRunId !== null),
                Effect.orElseSucceed(() => false),
              ),
          ),
        ),
        Effect.map((running) => running.some(Boolean)),
        Effect.orElseSucceed(() => false),
      ),
      wake,
      deliver,
      link: links.link,
      unlink: links.unlink,
      isLinked: (environmentId) => links.get(environmentId).pipe(Effect.map(Option.isSome)),
      callLinked: (environmentId, tool, args) =>
        peers.call({
          environmentId,
          tool,
          arguments: { ...args },
          limits: ownLink,
          success: Schema.Unknown,
        }),
      taskEndedAt: (threadId, taskId) =>
        threads
          .getThreadRecords(threadId as ThreadId, ["subagents"], {
            subagentIds: [taskId as NodeId],
          })
          .pipe(
            Effect.map(({ subagents }) => {
              const task = subagents[0];
              return task !== undefined && TASK_ENDED.has(task.status)
                ? DateTime.formatIso(task.completedAt ?? task.updatedAt)
                : null;
            }),
            Effect.orElseSucceed(() => null),
          ),
      callAsServer,
      fork,
      requestIdFor: (requestNamespace, clientRequestId) =>
        boxRequestId(requestNamespace, clientRequestId).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(SecureRandom.SecureRandom, random),
        ),
      requestScopes: new Map(),
    };
    setBoxRuntime(runtime);
    yield* Effect.addFinalizer(() => Effect.sync(() => setBoxRuntime(undefined)));
    // On a box: the child boxes it linked are managed boxes here too.
    for (const row of yield* attachedRequests(requests).pipe(Effect.orElseSucceed(() => [])))
      if (row.environment_id !== null && row.box_url !== null)
        managedBoxes.set(row.environment_id, row.box_url);
    yield* sweepInterruptedAttaches(runtime).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("The interrupted box attach sweep failed.", { cause }),
      ),
      Effect.forkIn(layerScope),
    );

    // The owner reads its awake boxes for child-box requests while their turns run.
    const reader = makeBoxReader({
      sql,
      instabox,
      ownerEnvironmentId,
      // The parent-gone fallback and a failed task's cleanup share the lifetime lock with the
      // guarded delete, which may be deleting the same ready nested box.
      controller: {
        ...controller,
        retireNested: (id: string) => lifetime.exclusive(controller.retireNested(id)),
        failNested: (id: string, detail: string) =>
          lifetime.exclusive(controller.failNested(id, detail)),
      },
      read: (environmentId, identify) =>
        callAsServer(environmentId, NukoPeerBoxRequests, { identify }).pipe(
          Effect.provideService(BoxReaderCall, true),
        ),
    });
    yield* reader.tick().pipe(
      Effect.catchCause((cause) => Effect.logWarning("The Nuko box reader failed.", { cause })),
      Effect.andThen(Effect.sleep(Duration.millis(BUSY_READ_MS))),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
    yield* controller.restore();
    // In the background: instabox calls must not hold up the server's start.
    yield* controller.sweep().pipe(
      Effect.catchCause((cause) => Effect.logWarning("The Nuko box sweep failed.", { cause })),
      Effect.forkIn(layerScope),
    );
    // Running time for the badge, the brief and the daily stop: every 5 minutes, every worker box
    // in the org where the spend watcher runs, else this server's own boxes. Reads wake no box.
    yield* (orgWideSpend ? observeOrg(sql, instabox) : observeLedger(sql, instabox)).pipe(
      Effect.catchCause((cause) => Effect.logWarning("A Nuko box spend look failed.", { cause })),
      Effect.andThen(Effect.sleep(Duration.millis(OBSERVE_EVERY_MS))),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
    // Box threads with a running turn are read every minute; idle ones cost nothing to check.
    yield* Effect.sleep(Duration.millis(WATCH_EVERY_MS)).pipe(
      Effect.andThen(lifetime.readTick()),
      Effect.catchCause((cause) => Effect.logWarning("The Nuko box watch failed.", { cause })),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
    // The rules on their own schedule: they wait for the lock, the reads above never do.
    yield* Effect.sleep(Duration.millis(WATCH_EVERY_MS)).pipe(
      Effect.andThen(lifetime.ruleTick()),
      Effect.catchCause((cause) => Effect.logWarning("The Nuko box rules failed.", { cause })),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
    // Pull request state from GitHub, the delete rules and the instabox sweep.
    yield* lifetime.prTick().pipe(
      Effect.catchCause((cause) => Effect.logWarning("The Nuko box PR check failed.", { cause })),
      Effect.andThen(Effect.sleep(Duration.millis(PR_CHECK_EVERY_MS))),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
    // A delete that failed is tried again while the server runs, not only at its next start.
    yield* Effect.sleep(CLEANUP_RETRY).pipe(
      Effect.andThen(controller.retryCleanups()),
      Effect.catchCause((cause) =>
        Effect.logWarning("A Nuko box cleanup retry failed.", { cause }),
      ),
      Effect.forever,
      Effect.forkIn(layerScope),
    );
  }),
);
