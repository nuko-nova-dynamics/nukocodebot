// @effect-diagnostics nodeBuiltinImport:off -- The link's label on the box is this device's name.
import * as NodeOS from "node:os";

import {
  CommandId,
  MessageId,
  nukoBoxSize,
  OrchestratorMcpFailure,
  type ProjectId,
} from "@t3tools/contracts";
import type * as Tool from "effect/ai/Tool";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BotService from "../../bots/BotService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as Project from "../../project/ProjectService.ts";
import { nukoClip } from "../botChat/clip.ts";
import { nukoGuardThreadLaunch } from "../constitution/preAction.ts";
import { type BoxController, makeBoxController } from "./controller.ts";
import { InstaboxClient } from "./instabox.ts";
import { dailySpendStopUsd } from "./limits.ts";
import { readCheckout } from "./repository.ts";
import { boxStore } from "./store.ts";
import { ensureUsageTables, OBSERVE_EVERY_MS } from "./usage.ts";
import { boxSpendWatcherEnabled, observeLedger, observeOrg } from "./watcher.ts";

type LaunchParams = Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;
const ProjectCreate = ProjectToolkit.tools.t3_project_create;
const encodeProjectCreate = Schema.encodeUnknownEffect(ProjectCreate.parametersSchema);

interface ActiveBoxes {
  readonly controller: BoxController;
  readonly linksEnabled: Effect.Effect<boolean>;
  readonly projectRoot: (
    projectId: ProjectId,
  ) => Effect.Effect<{ readonly root: string; readonly title: string } | null>;
  /** The caller's project and, when it works in one, its worktree. */
  readonly callerThread: (threadId: string) => Effect.Effect<{
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  } | null>;
}

// Set by the layer at start, like the launch effect probes: the launch handler reaches the
// controller without a new upstream dependency.
let active: ActiveBoxes | undefined;

const CLEANUP_RETRY = Duration.minutes(10);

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
 * or failed. It never launches here instead.
 */
export const nukoBoxLaunch = Effect.fn("Nuko.boxLaunchRequest")(function* (
  input: LaunchParams,
  linkOrigin: unknown,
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
      !input.workspaceStrategy.baseRef.startsWith("origin/"))
  )
    return yield* refuse(
      "A box clones from origin: use a worktree with an origin/<branch> baseRef and startFromOrigin: true, after pushing what it needs.",
    );
  const boxes = active;
  if (boxes === undefined) return yield* refuse("Boxes are not available on this server.");
  if (!(yield* boxes.linksEnabled))
    return yield* refuse(
      "Linked environments is off on this machine, and a box is a linked environment. Turn it on in Settings → Labs.",
    );

  // The Bot launch guard runs here too: a box launch never reaches the local launch path.
  if (input.message?.trim())
    yield* nukoGuardThreadLaunch({
      brief: input.message,
      callerIsBot: scope.thread.bot === true,
      botThreadId: scope.thread.threadId,
      // The brief runs on a new box, not on this machine.
      targetEnvironmentLabel: "instabox box",
    });

  let repository = null;
  if (input.scratch !== true) {
    const caller = yield* boxes.callerThread(scope.thread.threadId);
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

  const requestId =
    input.clientRequestId === undefined
      ? `box-${yield* SecureRandom.SecureRandom.pipe(
          Effect.flatMap((random) => random.uuidV4()),
          Effect.orDie,
        )}`
      : `box-${Hex.encode(
          yield* Digest.Digest.pipe(
            Effect.flatMap((digest) =>
              digest.digest(
                Digest.sha256,
                new TextEncoder().encode(`${scope.requestNamespace}\n${input.clientRequestId}`),
              ),
            ),
            Effect.orDie,
          ),
        ).slice(0, 32)}`;
  const {
    box: _box,
    projectId: _projectId,
    scratch: _scratch,
    clientRequestId: _clientRequestId,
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

/**
 * Starts the box controller: ensures the ledger, sweeps what a restart cut short, and lets
 * `t3_thread_launch` make boxes. Provisioning runs in this layer's scope.
 */
export const nukoBoxesLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* boxStore;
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
    const wake = Effect.fn("Nuko.boxWake")(function* (input: {
      readonly threadId: Parameters<typeof threads.getThreadShell>[0];
      readonly key: string;
      readonly text: string;
      readonly outcome: "completed" | "failed";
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
          })
          .pipe(Effect.orElseSucceed(() => false));
        if (woke) return;
      }
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null) return;
      yield* threads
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
          // A notice starts its run with a notification item, which this read-back skips: it
          // was accepted (as in maintenanceStatus.ts).
          Effect.catchTags({ ThreadManagementDurableRunProjectionError: () => Effect.void }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not tell a thread how its box launch ended.", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
    });

    const controller = makeBoxController({
      sql,
      instabox,
      ownerEnvironmentId,
      ownerLabel: hostLabel(),
      links,
      forward: forwarding.call,
      registerProject: (environmentId, project) =>
        encodeProjectCreate(project).pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The project to register did not encode.",
              }),
          ),
          Effect.flatMap((args) =>
            peers.call({
              environmentId,
              tool: ProjectCreate.name,
              arguments: args as Record<string, unknown>,
              // This server's own full-access link to a box it just made, not a caller's limits.
              limits: { runtimeMode: "full-access", interactionMode: "default" },
              success: ProjectCreate.successSchema,
            }),
          ),
        ),
      answersAs: answersAs(httpClient),
      wake,
      fork: (effect) => effect.pipe(Effect.forkIn(layerScope), Effect.asVoid),
      spendStopUsd: dailySpendStopUsd(process.env),
      orgWideSpend,
    });
    active = {
      controller,
      linksEnabled: links.enabled,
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
        threads.getThreadShell(threadId as Parameters<typeof threads.getThreadShell>[0]).pipe(
          Effect.map((shell) =>
            shell === null
              ? null
              : { projectId: shell.projectId, worktreePath: shell.worktreePath ?? null },
          ),
          Effect.orElseSucceed(() => null),
        ),
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = undefined;
      }),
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
