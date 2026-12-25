import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../mcp/threadAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { linkedWorkerScope } from "../linkedWorkerLaunches.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { nukoUnattestedBotTurn } from "../botTurnNote.ts";
import { linkedBotCallRefusal } from "../linkedCommandAuthorization.ts";
import { OpenWork } from "../openWork/OpenWorkService.ts";
import { runPeerMove } from "./peer.ts";
import {
  PeerMoveInput,
  PeerMoveResult,
  refusal,
  WorkerMoveRequest,
  WorkerMoveResult,
} from "./protocol.ts";
import {
  PREPARING_STALE_MS,
  sweepWorkerMoves,
  sweepWorkerMoveCleanup,
  workerMoveRecoveryLoop,
  type MoveJournal,
  type MoveCleanup,
} from "./recovery.ts";
import { withBotWorkerMoveLock, workerMoveStore } from "./store.ts";

const peerDependencies = [
  McpInvocationContext.McpInvocationContext,
  SqlClient.SqlClient,
  ServerConfig.ServerConfig,
  ThreadManagement.ThreadManagementService,
  ProjectService.ProjectService,
  ProviderRegistry.ProviderRegistry,
];
const exposure = { subject: "Moving a worker", doing: "move a worker" };
const peerEnabled = () => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.client?.linked === true && scope.thread === undefined;
};

export const NukoPeerWorkerMove = Tool.make("t3_peer_worker_move", {
  description: "Internal linked-server worker move protocol.",
  parameters: Schema.Struct({ request: PeerMoveInput }),
  success: PeerMoveResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: peerDependencies,
}).annotate(McpSchema.EnabledWhen, peerEnabled);

export const NukoBotWorkerMove = Tool.make("t3_bot_worker_move", {
  description:
    "Move your worker to another linked machine with its conversation and unfinished files. Waits for a stable turn. Use action release to cancel a hold before cutover.",
  parameters: WorkerMoveRequest,
  success: WorkerMoveResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ...peerDependencies,
    BotService.BotService,
    OpenWork,
    PeerForwarding,
    PeerMcpClient,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots)
  .annotate(Tool.Destructive, true);

export const nukoPeerWorkerMoveHandler = McpToolAccess.writes(
  Effect.fn("Nuko.peerWorkerMove")(function* ({ request }: { readonly request: PeerMoveInput }) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const reason = linkedBotCallRefusal(scope, exposure);
    const sender = scope.client?.senderThread;
    if (reason !== undefined || sender === undefined)
      return yield* refusal(
        reason ?? "This move requires a Bot's linked request.",
        "capability_denied",
      );
    return yield* runPeerMove(request, {
      environmentId: sender.environmentId,
      threadId: sender.threadId,
      local: false,
    });
  }),
  { linkedCallers: "allowed" },
);

const resultJson = Schema.fromJsonString(WorkerMoveResult);
const readResult = Schema.decodeEffect(resultJson);
const encodeResult = Schema.encodeEffect(resultJson);
const STABLE_WAIT = "60 seconds";
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const invalidResult = refusal(
  "The linked server returned an unexpected worker move result.",
  "orchestration_error",
);

const targetThreadFor = (moveId: string) => ThreadId.make(`nuko-worker-move:${moveId}`);
const linkGone = (error: OrchestratorMcpFailure) =>
  (error.code === "invalid_request" &&
    (/^This environment is not linked to /u.test(error.message) ||
      /^The link to .* lost its credential\./u.test(error.message))) ||
  (error.code === "capability_denied" && /^The link to .* expired\./u.test(error.message));

const moveTimeout = (request: PeerMoveInput) =>
  Effect.timeoutOrElse({
    duration: request.action === "inspect" ? "6 seconds" : "45 seconds",
    orElse: () =>
      Effect.fail(
        refusal("The linked machine stopped answering during the move.", "orchestration_error"),
      ),
  });

type Cutover = Pick<
  MoveJournal,
  | "move_id"
  | "work_id"
  | "destination_environment"
  | "source_machine"
  | "activation_attempted"
  | "start_turn"
>;
type CleanupRequest = Extract<PeerMoveInput, { action: "abort" | "release" | "takeback" }>;

const moveRecoveryScope = (
  environmentId: EnvironmentId,
  moveId: string,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `worker-move:${moveId}`,
  thread: undefined,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const cleanupPeer = Effect.fn("Nuko.cleanupWorkerMovePeer")(function* (
  home: EnvironmentId,
  bot: ThreadId,
  environmentId: EnvironmentId,
  request: CleanupRequest,
) {
  if (home === environmentId)
    return yield* runPeerMove(request, { environmentId: home, threadId: bot, local: true }).pipe(
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        moveRecoveryScope(home, request.moveId),
      ),
    );
  const client = yield* PeerMcpClient;
  // Cleanup uses the recorded owner and move ID even after the owning Bot is deleted.
  return yield* client
    .call({
      environmentId,
      tool: NukoPeerWorkerMove.name,
      arguments: { request },
      success: PeerMoveResult,
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      sender: {
        environmentId: home,
        threadId: bot,
        title: "Worker move recovery",
        nukoBotTurn: nukoUnattestedBotTurn("Worker move recovery"),
      },
    })
    .pipe(Effect.interruptible, moveTimeout(request));
});

export const runMove = Effect.fn("Nuko.runWorkerMove")(
  function* (input: WorkerMoveRequest, recovering?: string, orphanedBot?: ThreadId) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const bot = orphanedBot ?? scope.thread!.threadId;
    const bots = yield* BotService.BotService;
    const forwarding = yield* PeerForwarding;
    const openWork = yield* OpenWork;
    const sql = yield* workerMoveStore;
    const local = (id: EnvironmentId) => id === scope.environmentId;
    const rowEnvironment = (id: EnvironmentId) => (local(id) ? "" : id);
    const forward = (environmentId: EnvironmentId, request: PeerMoveInput) =>
      local(environmentId)
        ? runPeerMove(request, {
            environmentId: scope.environmentId,
            threadId: bot,
            local: true,
          }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope))
        : forwarding.call(scope, NukoPeerWorkerMove, environmentId, { request }).pipe(
            Effect.interruptible,
            moveTimeout(request),
            Effect.mapError((error) =>
              /unknown tool|not found|not available/iu.test(error.message) &&
              error.message.includes(NukoPeerWorkerMove.name)
                ? refusal(
                    `The machine with environmentId "${environmentId}" needs a Nuko update before it can move workers.`,
                    "capability_denied",
                  )
                : error,
            ),
          );
    return yield* withBotWorkerMoveLock(
      bot,
      input.environmentId,
      input.threadId,
      Effect.gen(function* () {
        const source = input.environmentId;
        const existing = (yield* sql<MoveJournal>`
          SELECT * FROM nuko_worker_moves
          WHERE bot_thread_id = ${bot} AND source_environment = ${source} AND source_thread = ${input.threadId}
        `)[0];
        const releaseOnly = input.action === "release";
        if (recovering !== undefined && existing?.move_id !== recovering) return undefined;
        const target = input.destinationEnvironmentId ?? existing?.destination_environment;
        if (target === undefined || target === source)
          return yield* refusal(
            releaseOnly
              ? "This Bot has no move holding that worker."
              : "Choose a different machine with a full-access link.",
          );

        const cleanup = (
          environmentId: EnvironmentId,
          moveId: string,
          action: CleanupRequest["action"],
          threadId: ThreadId,
        ): ReturnType<typeof cleanupPeer> =>
          orphanedBot === undefined
            ? forward(environmentId, { action, moveId, threadId })
            : cleanupPeer(scope.environmentId, bot, environmentId, { action, moveId, threadId });

        const queueAbort = (moveId: string, destination: EnvironmentId) =>
          sql`INSERT OR IGNORE INTO nuko_worker_move_cleanup
            (move_id, bot_thread_id, destination_environment) VALUES (${moveId}, ${bot}, ${destination})`;

        const dropAttempt = Effect.fn("Nuko.dropWorkerMoveAttempt")(function* (
          moveId: string,
          destination: EnvironmentId,
          skipRelease = false,
        ) {
          if (!skipRelease) {
            const released = yield* cleanup(source, moveId, "release", input.threadId).pipe(
              Effect.catchIf(linkGone, () => Effect.succeed({ kind: "released" } as const)),
            );
            if (released.kind !== "released") return yield* invalidResult;
          }
          yield* sql.withTransaction(
            queueAbort(moveId, destination).pipe(
              Effect.andThen(sql`DELETE FROM nuko_worker_moves WHERE move_id = ${moveId}`),
            ),
          );
        });

        const wake = (moveId: string, kind: "returned" | "uncertain", text: string) =>
          orphanedBot !== undefined
            ? Effect.void
            : bots.wakeLinkedLaunch({
                botThreadId: bot,
                key: `worker-move:${moveId}:${kind}`,
                text,
                notification: {
                  source: { kind: "system" },
                  outcome: "failed",
                  summary: "Worker move failed",
                  detail: text,
                },
                ends: [],
              });

        const returnToSource = Effect.fn("Nuko.returnMovedWorkerToSource")(function* (
          entry: Cutover,
        ) {
          const recovered = yield* cleanup(source, entry.move_id, "takeback", input.threadId);
          if (recovered.kind !== "released") return yield* invalidResult;
          const destinationId = targetThreadFor(entry.move_id);
          yield* sql`UPDATE nuko_open_work SET environment_id = ${rowEnvironment(source)}, thread_id = ${input.threadId},
              machine = ${entry.source_machine}
            WHERE id = ${entry.work_id} AND bot_thread_id = ${bot}
              AND environment_id = ${rowEnvironment(entry.destination_environment)} AND thread_id = ${destinationId}`;
          if (orphanedBot === undefined) yield* openWork.refreshWorkerMove(bot);
          yield* wake(
            entry.move_id,
            "returned",
            `The move failed before the destination accepted work. The worker is available at its original address (${source}, ${input.threadId}).`,
          );
          yield* sql`UPDATE nuko_worker_moves SET phase = 'failed' WHERE move_id = ${entry.move_id}`;
        });

        const beginReturn = Effect.fn("Nuko.beginWorkerMoveReturn")(function* (entry: Cutover) {
          yield* sql.withTransaction(
            queueAbort(entry.move_id, entry.destination_environment).pipe(
              Effect.andThen(
                sql`UPDATE nuko_worker_moves SET phase = 'returning', next_attempt = 0 WHERE move_id = ${entry.move_id}`,
              ),
            ),
          );
          yield* returnToSource(entry);
        });

        const deliver = Effect.fn("Nuko.deliverWorkerMove")(function* (
          entry: Cutover,
          destination: WorkerMoveResult,
        ) {
          const moveId = entry.move_id;
          const workId = entry.work_id;
          const start = entry.start_turn === 1;
          if (entry.activation_attempted !== 1) {
            const finished = yield* forward(source, {
              action: "finish",
              moveId,
              threadId: input.threadId,
              destination,
            }).pipe(Effect.result);
            if (Result.isFailure(finished)) {
              if (linkGone(finished.failure)) {
                if (entry.activation_attempted === -1) {
                  // Older journals did not record whether activation had been sent.
                  yield* cleanup(target, moveId, "abort", destination.threadId);
                }
                // A prior finish reply may have been lost. Clean up the destination now
                // and retain the takeback until the source can be reached again.
                yield* beginReturn(entry);
              }
              return yield* finished.failure;
            }
            if (finished.success.kind === "released") {
              yield* dropAttempt(moveId, target, true);
              if (recovering !== undefined) return undefined;
              return yield* refusal(
                "The source hold expired or was released. The destination did not start.",
              );
            }
            if (finished.success.kind !== "ok") return yield* invalidResult;
          }
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE nuko_open_work
                SET environment_id = ${rowEnvironment(target)}, thread_id = ${destination.threadId},
                  machine = ${local(target) ? null : target}
                WHERE id = ${workId} AND bot_thread_id = ${bot}
                  AND environment_id = ${rowEnvironment(source)} AND thread_id = ${input.threadId}`;
              // Persist before the RPC. After a lost response, unlinking alone cannot prove no turn ran.
              yield* sql`UPDATE nuko_worker_moves SET activation_attempted = 1 WHERE move_id = ${moveId}`;
            }),
          );
          yield* openWork.refreshWorkerMove(bot);
          const activation = yield* forward(target, {
            action: "activate",
            moveId,
            threadId: destination.threadId,
            start,
          }).pipe(Effect.result);
          if (Result.isFailure(activation)) {
            if (
              activation.failure.message === "The staged destination was archived or deleted." ||
              (entry.activation_attempted === 0 && linkGone(activation.failure))
            ) {
              yield* beginReturn(entry);
              if (recovering !== undefined) return undefined;
              return yield* refusal(
                "The destination could not start. The worker is available on the source.",
              );
            }
            if (linkGone(activation.failure)) {
              yield* wake(
                moveId,
                "uncertain",
                `The destination (${target}, ${destination.threadId}) is no longer linked and may have accepted work. Link it again and retry this move, or use action release to take the worker back if the destination never accepted work.`,
              );
              yield* sql`UPDATE nuko_worker_moves SET phase = 'activation_unknown' WHERE move_id = ${moveId}`;
            }
            return yield* activation.failure;
          }
          const started = activation.success;
          if (started.kind !== "ok") return yield* invalidResult;
          const toWatch = {
            threadId: destination.threadId,
            ...(local(target) ? {} : { environmentId: target }),
          };
          const result = {
            ...destination,
            ...(started.runId === undefined ? {} : { runId: started.runId }),
          };
          yield* bots.rebindWorkerWatch(
            bot,
            { threadId: input.threadId, ...(local(source) ? {} : { environmentId: source }) },
            toWatch,
          );
          if (started.runId !== undefined)
            yield* bots.addWatch(bot, { ...toWatch, runId: started.runId, reason: "launched" });
          const saved = yield* encodeResult(result);
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE nuko_open_work
                SET run_id = ${started.runId ?? null}, last_read_at = NULL, report_run_id = NULL,
                  state = CASE WHEN ${start ? 1 : 0} THEN 'running' ELSE state END,
                  round = round + 1, changed_at = ${at}, last_activity_at = ${at},
                  outcome = CASE WHEN ${start ? 1 : 0} THEN NULL ELSE outcome END,
                  ended_at = CASE WHEN ${start ? 1 : 0} THEN NULL ELSE ended_at END,
                  ended_run_id = CASE WHEN ${start ? 1 : 0} THEN NULL ELSE ended_run_id END,
                  escalated_at = CASE WHEN ${start ? 1 : 0} THEN NULL ELSE escalated_at END,
                  stalled_woken = 0, unreported_woken = CASE WHEN ${start ? 1 : 0} THEN 0 ELSE unreported_woken END
                WHERE id = ${workId} AND bot_thread_id = ${bot} AND thread_id = ${destination.threadId}
                  AND EXISTS (SELECT 1 FROM nuko_worker_moves WHERE move_id = ${moveId} AND phase != 'done')`;
              yield* sql`UPDATE nuko_worker_moves SET phase = 'done', result = ${saved} WHERE move_id = ${moveId}`;
            }),
          );
          yield* openWork.refreshWorkerMove(bot);
          return result;
        });

        if (existing?.phase === "returning") {
          yield* returnToSource(existing);
          if (recovering !== undefined) return undefined;
          return yield* refusal(
            "The failed move was cleared. The worker is available on the source.",
          );
        }
        if (
          existing !== undefined &&
          (releaseOnly || orphanedBot !== undefined) &&
          (existing.phase === "activation_unknown" ||
            (existing.phase === "committed" && existing.activation_attempted !== 0))
        ) {
          const aborted = yield* cleanup(
            existing.destination_environment,
            existing.move_id,
            "abort",
            targetThreadFor(existing.move_id),
          );
          if (aborted.kind !== "ok") return yield* invalidResult;
          yield* beginReturn(existing);
        } else if (existing !== undefined && (releaseOnly || orphanedBot !== undefined)) {
          if (existing.phase === "done") return yield* refusal("The worker has already moved.");
          if (existing.phase === "committed") yield* beginReturn(existing);
          else if (existing.phase === "preparing")
            yield* dropAttempt(existing.move_id, existing.destination_environment);
        }
        if (releaseOnly) {
          if (existing === undefined || existing.phase === "failed")
            return yield* refusal("This Bot has no move holding that worker.");
          return {
            threadId: input.threadId,
            environmentId: source,
            link: McpInvocationContext.threadLinkFor(
              { ...scope, environmentId: source },
              input.threadId,
            ),
            released: true,
          };
        }
        if (orphanedBot !== undefined) return undefined;
        if (
          existing?.phase === "done" ||
          existing?.phase === "committed" ||
          existing?.phase === "activation_unknown"
        ) {
          if (existing.destination_environment !== target || existing.result === null)
            return yield* refusal(
              "This worker's move is still recorded. Repeat with its original destination to get the new address.",
            );
          const destination = yield* readResult(existing.result);
          return existing.phase === "done" ? destination : yield* deliver(existing, destination);
        }
        if (recovering === undefined) {
          const incoming =
            yield* sql`SELECT 1 FROM nuko_worker_moves WHERE destination_environment = ${source}
              AND 'nuko-worker-move:' || move_id = ${input.threadId} AND phase != 'done' LIMIT 1`;
          if (incoming.length > 0)
            return yield* refusal(
              "This worker is the destination of an unfinished move. Finish or release that move first.",
            );
        }
        if (existing?.phase === "preparing")
          yield* dropAttempt(existing.move_id, existing.destination_environment);
        if (recovering !== undefined) return undefined;
        if (existing?.phase === "failed")
          yield* sql`DELETE FROM nuko_worker_moves WHERE move_id = ${existing.move_id}`;

        const row = (yield* sql<{ id: string; state: string; machine: string | null }>`
          SELECT id, state, machine FROM nuko_open_work WHERE bot_thread_id = ${bot}
          AND environment_id = ${rowEnvironment(source)} AND thread_id = ${input.threadId}
          AND state IN ('running', 'needsInput', 'ended')
        `)[0];
        if (row === undefined)
          return yield* refusal("This worker is not in your open work.", "capability_denied");
        const random = yield* SecureRandom.SecureRandom;
        const moveId = yield* random.uuidV4().pipe(Effect.orDie);
        const threadId = targetThreadFor(moveId);
        const inspect = { action: "inspect", moveId, threadId: input.threadId } as const;
        const { manifest, wasRunning } = yield* Effect.gen(function* () {
          let status = yield* forward(source, inspect);
          if (status.kind === "source" && status.recoverySupport !== true)
            return yield* refusal("Update Nuko on the source before moving the worker.");
          const wasRunning = status.kind === "source" && status.running;
          while (status.kind === "source" && status.running) {
            yield* Effect.sleep("1 second");
            status = yield* forward(source, inspect);
          }
          if (status.kind !== "source") return yield* invalidResult;
          return { manifest: status.manifest, wasRunning };
        }).pipe(
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: STABLE_WAIT,
            orElse: () =>
              Effect.fail(
                refusal(
                  "The worker was still running after 60 seconds. Wait or interrupt it, then call again.",
                ),
              ),
          }),
        );
        const preflight = yield* forward(target, {
          action: "preflight",
          moveId,
          threadId,
          manifest,
        });
        if (preflight.kind !== "destination") return yield* invalidResult;
        if (preflight.leaseSupport !== true || preflight.recoverySupport !== true)
          return yield* refusal("Update Nuko on the destination before moving the worker.");
        const destination = {
          threadId,
          environmentId: target,
          link: McpInvocationContext.threadLinkFor(
            { ...scope, environmentId: target },
            threadId,
            manifest.title,
          ),
        };
        const staleAt = (yield* Clock.currentTimeMillis) + PREPARING_STALE_MS;
        yield* sql`INSERT INTO nuko_worker_moves
          (bot_thread_id, source_environment, source_thread, destination_environment, move_id, work_id, phase, next_attempt, activation_attempted, source_machine)
          VALUES (${bot}, ${source}, ${input.threadId}, ${target}, ${moveId}, ${row.id}, 'preparing', ${staleAt}, 0, ${row.machine})`;
        const start = yield* Effect.gen(function* () {
          const reserved = yield* forward(source, {
            action: "reserve",
            moveId,
            threadId: input.threadId,
            manifest,
          });
          if (reserved.kind !== "payload") return yield* invalidResult;
          yield* forward(target, {
            action: "stage",
            moveId,
            threadId,
            manifest,
            projectId: preflight.projectId,
            payload: reserved.payload,
            source: {
              threadId: input.threadId,
              environmentId: source,
              destinationEnvironmentId: target,
            },
          });
          const saved = yield* encodeResult(destination);
          const start =
            row.state !== "ended" && wasRunning && reserved.payload.lastTurn === "completed";
          yield* sql`UPDATE nuko_worker_moves SET phase = 'committed', result = ${saved}, next_attempt = 0, start_turn = ${start ? 1 : 0}
              WHERE move_id = ${moveId} AND phase = 'preparing'`;
          return start;
        }).pipe(
          Effect.onInterrupt(() =>
            dropAttempt(moveId, target).pipe(Effect.ignoreCause({ log: true })),
          ),
          Effect.catch((error) =>
            dropAttempt(moveId, target).pipe(
              Effect.matchEffect({
                onFailure: () =>
                  Effect.fail(
                    refusal(
                      `${error.message} A machine could not finish cleanup. Repeat this move to retry cleanup.`,
                      "orchestration_error",
                    ),
                  ),
                onSuccess: () => Effect.fail(error),
              }),
            ),
          ),
        );
        return yield* deliver(
          {
            destination_environment: target,
            move_id: moveId,
            work_id: row.id,
            start_turn: start ? 1 : 0,
            activation_attempted: 0,
            source_machine: row.machine,
          },
          destination,
        );
      }).pipe(Effect.uninterruptible),
    );
  },
  Effect.mapError((error) =>
    isMcpFailure(error) ? error : refusal("Could not save the worker move.", "orchestration_error"),
  ),
);

export const nukoBotWorkerMoveHandler = McpToolAccess.actsAsCaller(
  Effect.fn("Nuko.botWorkerMove")(function* (input: WorkerMoveRequest) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const bots = yield* BotService.BotService;
    if (scope.thread === undefined || !(yield* bots.isBot(scope.thread.threadId)))
      return yield* refusal("Only a Bot can move its worker.", "capability_denied");
    yield* assertFullAccess(yield* loadCaller(), "Moving a worker requires a Full access Bot.");
    if (scope.linkedEnvironments === false)
      return yield* refusal("Enable linked environments before moving a worker.");
    if (input.action !== "release" && input.destinationEnvironmentId === undefined)
      return yield* refusal("Choose a destination environment for the worker.");
    return (yield* runMove(input)) ?? (yield* invalidResult);
  }),
);

export const layerWorkerMoveRecovery = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* workerMoveStore.pipe(Effect.orDie);
    const environment = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    yield* workerMoveRecoveryLoop(
      sweepWorkerMoves(sql, (entry) => recoverWorkerMove(environment, entry)),
    ).pipe(Effect.forkScoped);
    yield* workerMoveRecoveryLoop(
      sweepWorkerMoveCleanup(sql, (entry) => abortWorkerMoveCleanup(environment, entry)),
    ).pipe(Effect.forkScoped);
  }),
);

export const recoverWorkerMove = Effect.fn("Nuko.recoverWorkerMove")(function* (
  environment: EnvironmentId,
  entry: MoveJournal,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(entry.bot_thread_id);
  const orphaned = !nukoIsBot(shell) || shell.deletedAt !== null;
  const scope = orphaned
    ? moveRecoveryScope(environment, entry.move_id)
    : linkedWorkerScope(environment, entry.bot_thread_id, shell.providerInstanceId);
  yield* runMove(
    {
      threadId: entry.source_thread,
      environmentId: entry.source_environment,
      destinationEnvironmentId: entry.destination_environment,
    },
    entry.move_id,
    orphaned ? entry.bot_thread_id : undefined,
  ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
});

export const abortWorkerMoveCleanup = Effect.fn("Nuko.abortWorkerMoveCleanup")(function* (
  environment: EnvironmentId,
  entry: MoveCleanup,
) {
  const result = yield* cleanupPeer(
    environment,
    entry.bot_thread_id,
    entry.destination_environment,
    {
      action: "abort",
      moveId: entry.move_id,
      threadId: targetThreadFor(entry.move_id),
    },
  ).pipe(Effect.catchIf(linkGone, () => Effect.succeed({ kind: "ok" } as const)));
  if (result.kind !== "ok") return yield* invalidResult;
});
