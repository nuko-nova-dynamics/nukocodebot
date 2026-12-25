import {
  CommandId,
  GitRefName,
  MessageId,
  ThreadId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { isProviderAvailable } from "@t3tools/contracts/server";
// oxlint-disable effecttsgo/node-builtin-import -- Prepare throwaway Git worktrees inside this server's data directory.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { validateModelOptions, withWorkspaceModels } from "../../mcp/OrchestratorMcpService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { visibleConversationItems } from "../../orchestration-v2/ContextHandoffService.ts";
import { turnItemsSinceContextBoundary } from "../../orchestration-v2/contextBoundary.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { moveConversation } from "./conversation.ts";
import { captureChanges, git, installChanges } from "./git.ts";
import {
  hasWorkerMoveGuard,
  movedMessage,
  moveAddress,
  peerRow,
  reservationExpired,
  SOURCE_LEASE_MS,
  WorkerMoveControl,
  workerMoveStore,
  withWorkerMoveLock,
} from "./store.ts";
import { refusal, Manifest, type PeerMoveInput, PeerMoveResult } from "./protocol.ts";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const io = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => refusal(errorText(error), "orchestration_error"),
  });
const checked = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
  effect.pipe(Effect.mapError(() => refusal(message, "orchestration_error")));

const Staged = Schema.fromJsonString(
  Schema.Struct({
    path: Schema.String,
    root: Schema.String,
    prompt: Schema.String,
    branch: GitRefName,
  }),
);
const readStaged = Schema.decodeEffect(Staged);
const encodeStaged = Schema.encodeEffect(Staged);
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Manifest));
const peerResultJson = Schema.fromJsonString(PeerMoveResult);
const readPeerResult = Schema.decodeEffect(peerResultJson);
const encodePeerResult = Schema.encodeEffect(peerResultJson);

type Owner = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly local: boolean;
};

const command = (move: PeerMoveInput, action: string) =>
  CommandId.make(`nuko-worker-move:${move.moveId}:${action}`);
const ok = { kind: "ok" } as const;

export const runPeerMove = Effect.fn("Nuko.runPeerWorkerMove")(function* (
  input: PeerMoveInput,
  owner: Owner,
): Effect.fn.Return<
  PeerMoveResult,
  OrchestratorMcpFailure,
  | SqlClient.SqlClient
  | ServerConfig.ServerConfig
  | ThreadManagement.ThreadManagementService
  | ProjectService.ProjectService
  | ProviderRegistry.ProviderRegistry
  | McpInvocationContext.McpInvocationContext
> {
  const sql = yield* checked(workerMoveStore, "Could not open the worker move journal.");
  if (!hasWorkerMoveGuard(sql))
    return yield* refusal("This server cannot hold a thread safely for a move.");
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const config = yield* ServerConfig.ServerConfig;
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const dispatch = (cmd: OrchestrationV2ServerCommand, reason: string) =>
    checked(threads.dispatch(cmd).pipe(Effect.provideService(WorkerMoveControl, true)), reason);
  const saveState = (state: string, data: string) =>
    checked(
      sql`
    INSERT INTO nuko_worker_move_peers (thread_id, move_id, owner_environment, owner_thread, state, data)
    VALUES (${input.threadId}, ${input.moveId}, ${owner.environmentId}, ${owner.threadId}, ${state}, ${data})
    ON CONFLICT (thread_id) DO UPDATE SET move_id = excluded.move_id, owner_environment = excluded.owner_environment,
      owner_thread = excluded.owner_thread, state = excluded.state, data = excluded.data
  `,
      "Could not save worker move state.",
    );
  const clear = checked(
    sql`DELETE FROM nuko_worker_move_peers WHERE thread_id = ${input.threadId}`,
    "Could not release this worker.",
  );
  const matchingProjects = Effect.fn("Nuko.matchWorkerMoveProjects")(function* (
    matches: (project: Project) => boolean,
    limit: number,
  ) {
    const found: Project[] = [];
    let cursor: number | null = 0;
    while (cursor !== null && found.length < limit) {
      // A just-registered project may have a shell before repository enrichment publishes.
      const page: {
        readonly projects: ReadonlyArray<Project>;
        readonly nextCursor: number | null;
      } = yield* checked(
        projects.listPage({ cursor, limit: 100 }),
        "Could not look up registered Git repositories.",
      );
      found.push(...page.projects.filter(matches));
      cursor = page.nextCursor;
    }
    return found;
  });
  const source = Effect.fn("Nuko.inspectWorkerMoveSource")(function* () {
    const shell = yield* checked(
      threads.getThreadShell(input.threadId),
      "Could not read the source worker.",
    );
    if (
      shell === null ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      nukoIsBot(shell, true) ||
      shell.lineage.parentThreadId !== null ||
      shell.worktreePath === null
    ) {
      return yield* refusal(
        "The source must be an unarchived, top-level worker with a Git worktree.",
      );
    }
    if (
      owner.local
        ? shell.groupedUnderThreadId !== owner.threadId
        : shell.linkOrigin?.sessionId !== scope.client?.sessionId
    ) {
      return yield* refusal(
        "This worker does not belong to the calling Bot's link.",
        "capability_denied",
      );
    }
    const projection = yield* checked(
      threads.getThreadRecords(input.threadId, ["runs", "runtimeRequests"]),
      "Could not read the worker's runs.",
    );
    if (projection.runtimeRequests.some((request) => request.status === "pending"))
      return yield* refusal("Answer the worker's pending request before moving it.");
    if (projection.runs.some((run) => run.status === "queued"))
      return yield* refusal("Clear the worker's queued messages before moving it.");
    if ((shell.pendingBackgroundTasks ?? []).length > 0 || shell.limitRecovery != null)
      return yield* refusal(
        "Wait for the worker's background work or automatic recovery before moving it.",
      );
    const project = yield* checked(
      projects.getShell(shell.projectId),
      "Could not read the source project.",
    );
    const existing = Option.getOrUndefined(project);
    const registered =
      existing?.repositoryIdentity != null
        ? existing
        : (yield* matchingProjects((candidate) => candidate.id === shell.projectId, 1))[0];
    const identity = registered?.repositoryIdentity;
    if (registered === undefined || identity == null)
      return yield* refusal(
        "The source project needs a Git remote to match it on the destination.",
      );
    const provider = (yield* providers.getProviders).find(
      (entry) => entry.instanceId === shell.providerInstanceId,
    );
    if (provider === undefined)
      return yield* refusal("The source worker's provider is no longer registered.");
    const cwd = yield* io(async () => {
      const workspace = await NodeFSP.realpath(shell.worktreePath!);
      const common = async (root: string) =>
        (await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
          .toString("utf8")
          .trim();
      if ((await common(workspace)) !== (await common(registered.workspaceRoot)))
        throw new Error("The worker's worktree does not belong to the registered Git repository.");
      return workspace;
    });
    const base = yield* io(async () =>
      (await git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).toString("utf8").trim(),
    );
    const branch = yield* io(async () =>
      (await git(cwd, ["branch", "--show-current"])).toString("utf8").trim(),
    );
    return {
      cwd,
      branch,
      running:
        shell.activeRunId !== null ||
        projection.runs.some(
          (r) =>
            r.status === "starting" ||
            r.status === "running" ||
            r.status === "waiting" ||
            r.status === "preparing",
        ),
      manifest: {
        repository: repositoryGroupingKeyOf(identity),
        base,
        branch: branch === "" ? null : GitRefName.make(branch),
        title: shell.title,
        driver: provider.driver,
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
      } satisfies Manifest,
    };
  });

  const destination = Effect.fn("Nuko.preflightWorkerMoveDestination")(function* (
    manifest: Manifest,
    expected?: ProjectId,
  ) {
    const matches = yield* matchingProjects(
      (project) =>
        project.repositoryIdentity != null &&
        repositoryGroupingKeyOf(project.repositoryIdentity) === manifest.repository,
      2,
    );
    const project = matches.length === 1 ? matches[0] : undefined;
    if (project === undefined || (expected !== undefined && expected !== project.id))
      return yield* refusal(
        matches.length > 1
          ? "More than one destination project has this Git repository. Leave one registered to move the worker."
          : "The destination has no registered project for the worker's Git repository.",
      );
    const registry = withWorkspaceModels(yield* providers.getProviders, project.workspaceRoot);
    const provider = registry.find(
      (p) =>
        p.instanceId === manifest.modelSelection.instanceId &&
        p.driver === manifest.driver &&
        isProviderAvailable(p),
    );
    if (provider === undefined)
      return yield* refusal(
        `Provider ${manifest.modelSelection.instanceId} is unavailable on the destination.`,
        "model_unavailable",
      );
    if (!provider.models.some((model) => model.slug === manifest.modelSelection.model))
      return yield* refusal(
        `Model ${manifest.modelSelection.model} is unavailable on the destination.`,
        "model_unavailable",
      );
    yield* validateModelOptions(
      provider,
      manifest.modelSelection.model,
      manifest.modelSelection.options,
    );
    const root = yield* io(() => NodeFSP.realpath(project.workspaceRoot));
    const localCommit = () => git(root, ["cat-file", "-e", `${manifest.base}^{commit}`]);
    yield* io(async () => {
      if (
        await localCommit().then(
          () => true,
          () => false,
        )
      )
        return;
      const remote = project.repositoryIdentity?.locator.remoteName;
      try {
        if (!remote || remote.startsWith("-")) throw new Error();
        await git(root, [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remote,
          manifest.base,
        ]);
        await localCommit();
      } catch {
        throw new Error(
          `The destination could not verify the worker's base commit ${manifest.base}. Check the destination repository's remote and connection. If the commit exists only on the source, make it available to the destination before retrying.`,
        );
      }
    });
    return { id: project.id, root };
  });

  return yield* withWorkerMoveLock(
    input.threadId,
    Effect.gen(function* (): Effect.fn.Return<PeerMoveResult, OrchestratorMcpFailure> {
      const row = yield* checked(peerRow(sql, input.threadId), "Could not read worker move state.");
      const cancellation = sql`SELECT 1 FROM nuko_worker_move_cancellations WHERE move_id = ${input.moveId}
      AND thread_id = ${input.threadId} AND owner_environment = ${owner.environmentId} AND owner_thread = ${owner.threadId}`;
      const cancel = checked(
        sql`INSERT OR IGNORE INTO nuko_worker_move_cancellations
      (move_id, thread_id, owner_environment, owner_thread)
      VALUES (${input.moveId}, ${input.threadId}, ${owner.environmentId}, ${owner.threadId})`,
        "Could not cancel the worker move.",
      );
      if (input.action === "reserve" || input.action === "stage" || input.action === "finish") {
        const cancelled = yield* checked(cancellation, "Could not read worker move state.");
        if (cancelled.length > 0) {
          if (input.action === "finish") return { kind: "released" };
          return yield* refusal("This worker move was already cancelled. Try a new move.");
        }
      }
      const owned =
        row?.owner_environment === owner.environmentId &&
        row.owner_thread === owner.threadId &&
        row.move_id === input.moveId;
      const expired = row !== undefined && reservationExpired(row, yield* Clock.currentTimeMillis);
      if (
        row !== undefined &&
        row.state !== "active" &&
        row.state !== "idle" &&
        !expired &&
        !owned
      ) {
        if (input.action === "finish" || input.action === "release" || input.action === "takeback")
          return { kind: "released" };
        return yield* refusal("Another move already holds this worker.", "capability_denied");
      }
      switch (input.action) {
        case "inspect": {
          if (row?.state === "moved") return yield* refusal(movedMessage(row));
          const status = yield* source();
          return {
            kind: "source",
            manifest: status.manifest,
            running: status.running,
            recoverySupport: true,
          };
        }
        case "preflight": {
          const project = yield* destination(input.manifest);
          return {
            kind: "destination",
            projectId: project.id,
            leaseSupport: true,
            recoverySupport: true,
          };
        }
        case "reserve": {
          if (owned && expired) return yield* refusal("The source hold expired. Try a new move.");
          const status = yield* source();
          if (status.running)
            return yield* refusal(
              "The worker is still running. Wait for it or interrupt it, then try again.",
            );
          const current = yield* checked(
            encodeManifest(status.manifest),
            "The source worker settings could not be copied.",
          );
          const expected = yield* checked(
            encodeManifest(input.manifest),
            "The move request has invalid worker settings.",
          );
          if (current !== expected)
            return yield* refusal(
              "The worker's base or settings changed during preflight. Try the move again.",
            );
          if (row?.state === "moved") return yield* refusal(movedMessage(row));
          const projection = yield* checked(
            threads.getThreadRecords(input.threadId, ["runs", "attempts", "turnItems"]),
            "Could not read the worker's stored conversation.",
          );
          const bounded = turnItemsSinceContextBoundary(projection);
          const completed = new Set(
            projection.runs.filter((run) => run.status === "completed").map((run) => run.id),
          );
          const messages = visibleConversationItems(projection, bounded.turnItems).flatMap(
            (item): Array<readonly [string, string]> => {
              if (item.type === "user_message") return [["User", item.text]];
              if (
                item.type === "assistant_message" &&
                !item.streaming &&
                (item.runId === null || completed.has(item.runId))
              )
                return [["Assistant", item.text]];
              return [];
            },
          );
          const lastRun = projection.runs.reduce<(typeof projection.runs)[number] | undefined>(
            (last, run) => (last === undefined || run.ordinal > last.ordinal ? run : last),
            undefined,
          );
          const lastTurn =
            lastRun === undefined
              ? "never started"
              : lastRun.status === "completed"
                ? "completed"
                : "cut short";
          const payload = {
            changes: yield* io(() => captureChanges(status.cwd)),
            ...moveConversation(messages),
            lastTurn,
          } satisfies typeof import("./protocol.ts").Payload.Type;
          const finalBase = yield* io(async () =>
            (await git(status.cwd, ["rev-parse", "HEAD"])).toString("utf8").trim(),
          );
          const finalBranch = yield* io(async () =>
            (await git(status.cwd, ["branch", "--show-current"])).toString("utf8").trim(),
          );
          if (finalBase !== input.manifest.base || finalBranch !== status.branch)
            return yield* refusal("The worktree changed during the copy. Try the move again.");
          yield* saveState("reserved", String((yield* Clock.currentTimeMillis) + SOURCE_LEASE_MS));
          return { kind: "payload", payload };
        }
        case "release":
          if (owned && row.state === "moved") return yield* refusal(movedMessage(row));
          yield* cancel;
          if (owned && row.state === "reserved") yield* clear;
          return { kind: "released" };
        case "takeback": {
          if (owned && row.state !== "moved" && row.state !== "reserved")
            return yield* refusal("This thread is not the source of that move.");
          yield* cancel;
          if (!owned) return { kind: "released" };
          if (row.state === "moved") {
            const shell = yield* checked(
              threads.getThreadShell(input.threadId),
              "Could not read the source worker.",
            );
            const suffix = ` (Moved. Use ${row.data}.)`;
            if (shell != null && shell.deletedAt === null && shell.title.endsWith(suffix))
              yield* dispatch(
                {
                  type: "thread.metadata.update",
                  commandId: command(input, "takeback-title"),
                  threadId: input.threadId,
                  title: shell.title.slice(0, -suffix.length),
                },
                "Could not restore the source worker's title.",
              );
          }
          yield* clear;
          return { kind: "released" };
        }
        case "finish": {
          if (!owned || (row.state !== "moved" && (row.state !== "reserved" || expired)))
            return { kind: "released" };
          const address = moveAddress(input.destination.environmentId, input.destination.threadId);
          if (row.state === "moved" && row.data !== address)
            return yield* refusal(movedMessage(row));
          if (row.state !== "moved") yield* saveState("moved", address);
          const shell = yield* checked(
            threads.getThreadShell(input.threadId),
            "Could not read the source worker.",
          );
          if (shell === null || shell.deletedAt !== null) return ok;
          yield* dispatch(
            {
              type: "thread.metadata.update",
              commandId: command(input, "note"),
              threadId: input.threadId,
              title: `${shell.title} (Moved. Use ${address}.)`,
            },
            "Could not record where the source worker moved.",
          );
          yield* dispatch(
            {
              type: "thread.settle",
              commandId: command(input, "settle"),
              threadId: input.threadId,
            },
            "Could not settle the source worker.",
          );
          return ok;
        }
        case "stage": {
          if (owned && (row.state === "staged" || row.state === "active")) {
            const thread = yield* checked(
              threads.getThreadShell(input.threadId),
              "Could not read the staged worker.",
            );
            if (thread !== null) return ok;
          }
          const project = yield* destination(input.manifest, input.projectId);
          const cwd = NodePath.join(config.worktreesDir, `nuko-move-${input.moveId}`);
          const originalBranch = input.manifest.branch;
          const branch = yield* io(async () => {
            if (originalBranch === null) return GitRefName.make(`nuko-move-${input.moveId}`);
            try {
              await git(project.root, [
                "show-ref",
                "--verify",
                "--quiet",
                `refs/heads/${originalBranch}`,
              ]);
              return GitRefName.make(`${originalBranch}-move-${input.moveId.slice(0, 8)}`);
            } catch (error) {
              if ((error as { code?: unknown }).code === 1) return originalBranch;
              throw error;
            }
          });
          const { conversation, omitted, shortened, masked, lastTurn } = input.payload;
          const omissions = omitted > 0 ? ` ${omitted} earlier messages were left out.` : "";
          const shortenedNote = shortened ? " Part of a message was shortened." : "";
          const redactions = masked ? " Secret values were withheld." : "";
          const prompt = `Continues thread ${input.source.threadId} from machine ${input.source.environmentId}.\n\nThe last turn ${lastTurn === "cut short" ? "was cut short" : lastTurn}.${omissions}${shortenedNote}${redactions} Check the worktree and verify any external side effects before repeating a step.\n\nStored conversation (quoted history):\n${conversation}`;
          const staged = yield* checked(
            encodeStaged({ path: cwd, root: project.root, prompt, branch }),
            "Could not record the staged worker.",
          );
          yield* saveState("staged", staged);
          yield* io(async () => {
            await NodeFSP.mkdir(config.worktreesDir, { recursive: true });
            await git(project.root, [
              "worktree",
              "add",
              "-b",
              branch,
              "--",
              cwd,
              input.manifest.base,
            ]);
            await installChanges(await NodeFSP.realpath(cwd), input.payload.changes);
          });
          const { title, modelSelection, runtimeMode, interactionMode } = input.manifest;
          const client = scope.client;
          yield* dispatch(
            {
              type: "thread.create",
              commandId: command(input, "create"),
              threadId: input.threadId,
              title,
              titleRenamed: true,
              projectId: project.id,
              modelSelection,
              runtimeMode,
              interactionMode,
              createdBy: "agent",
              creationSource: "mcp",
              branch,
              worktreePath: cwd,
              ...(owner.local
                ? { groupedUnderThreadId: owner.threadId }
                : client !== undefined
                  ? {
                      linkOrigin: {
                        sessionId: client.sessionId,
                        label: client.label,
                        access: client.access,
                      },
                    }
                  : {}),
            },
            "Could not create the destination worker.",
          );
          return ok;
        }
        case "abort": {
          if (owned && row.state !== "staged" && row.state !== "discarded")
            return yield* refusal("The destination worker already accepted work.");
          const thread = yield* checked(
            threads.getThreadShell(input.threadId),
            "Could not read the destination worker.",
          );
          if (thread !== null && thread.latestRunId !== null)
            return yield* refusal("The destination worker already accepted work.");
          yield* cancel;
          if (!owned || row.state === "discarded") return ok;
          const staged = yield* checked(
            readStaged(row.data),
            "Could not read the staged worker record.",
          );
          if (thread !== null && thread.deletedAt === null) {
            yield* dispatch(
              {
                type: "thread.delete",
                commandId: command(input, "discard"),
                threadId: input.threadId,
                onlyIfUnused: true,
              },
              "Could not remove the staged worker.",
            );
          }
          yield* io(async () => {
            if (
              await NodeFSP.lstat(staged.path).then(
                () => true,
                () => false,
              )
            ) {
              const branch = (await git(staged.path, ["branch", "--show-current"]))
                .toString("utf8")
                .trim();
              await git(staged.root, ["worktree", "remove", "--force", "--", staged.path]);
              if (branch === staged.branch)
                await git(staged.root, ["branch", "-D", "--", staged.branch]);
            }
          });
          yield* saveState("discarded", "");
          return ok;
        }
        case "activate": {
          if (owned && row.state === "idle") return ok;
          if (owned && row.state === "active")
            return yield* checked(
              readPeerResult(row.data),
              "Could not read the prior worker move result.",
            );
          if (!owned || row.state !== "staged")
            return yield* refusal("The destination worker was not staged.");
          const thread = yield* checked(
            threads.getThreadShell(input.threadId),
            "Could not read the staged worker.",
          );
          if (thread == null || thread.deletedAt !== null || thread.archivedAt !== null)
            return yield* refusal(
              thread?.latestRunId != null
                ? "The destination worker already accepted work."
                : "The staged destination was archived or deleted.",
            );
          const { prompt } = yield* checked(
            readStaged(row.data),
            "Could not read the staged worker record.",
          );
          if (!input.start) {
            yield* saveState("idle", prompt);
            return ok;
          }
          const receipt = yield* dispatch(
            {
              type: "message.dispatch",
              commandId: command(input, "continue"),
              threadId: input.threadId,
              messageId: MessageId.make(`nuko-worker-move:${input.moveId}:message`),
              text: `${prompt}\n\nContinue the assignment in this worktree.`,
              createdBy: "agent",
              creationSource: "mcp",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            },
            "The destination could not start the continued turn. Repeat the move to retry delivery.",
          );
          const event = receipt.storedEvents
            .map(({ event }) => event)
            .find((event) => event.type === "run.created");
          const runId = event?.payload.id;
          const result = { kind: "ok", ...(runId === undefined ? {} : { runId }) } as const;
          const saved = yield* checked(
            encodePeerResult(result),
            "Could not record the continued worker.",
          );
          yield* saveState("active", saved);
          return result;
        }
      }
    }).pipe(Effect.uninterruptible),
  );
});
