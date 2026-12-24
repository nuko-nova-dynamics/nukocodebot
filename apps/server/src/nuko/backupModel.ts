import {
  CommandId,
  isBotChatMessage,
  isBotPeerMessage,
  MessageId,
  type MilestoneEvent,
  type ModelSelection,
  type NukoChainConfig,
  type NukoProviderHealth,
  nukoIsBot,
  nukoProviderTrouble,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { nukoIsQuestionAnswerMessage } from "./botChat/answerMessage.ts";
import { nukoAnswersHeldByStop } from "./botChat/stopHeld.ts";
import { nukoCopyBotTurn } from "./botTurnNote.ts";
import { nukoHeldElsewhere } from "./heldReports.ts";
import { nukoOwnersNextRun } from "./ownerRunsNext.ts";
import { nukoHadSafetyStop } from "./safetyStop.ts";

const latestCheck = (providers: ReadonlyArray<ServerProvider>) =>
  providers.reduce(
    (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
    "",
  );

/** Who the backup's continuation is from: the sender of the message that started `run`. */
export const nukoBackupStarterOrigin = (
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => {
  const message = messages.find((candidate) => candidate.id === run.userMessageId);
  if (message === undefined)
    return { createdBy: "user" as const, creationSource: "server" as const };
  if (!isBotChatMessage(message) && !isBotPeerMessage(message))
    return { createdBy: "system" as const, creationSource: "server" as const };
  // Another agent's message keeps its sender so replies still deliver back and stay in the peer lane.
  return {
    createdBy: message.createdBy,
    // A guest's message the owner forwarded is never his own request; written by the server, the
    // continuation is not taken for his.
    creationSource: message.context?.guest === undefined ? message.creationSource : "server",
    ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
    ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),

    ...nukoCopyBotTurn(message),
  };
};

const find = (providers: ReadonlyArray<NukoProviderHealth>, selection: ModelSelection) =>
  providers.find((provider) => provider.instanceId === selection.instanceId);

const modelName = (providers: ReadonlyArray<ServerProvider>, selection: ModelSelection) =>
  find(providers, selection)?.models.find((model) => model.slug === selection.model)?.name ??
  selection.model;

const unavailableReason = (
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): string | null => {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  switch (nukoProviderTrouble(provider, selection.model)) {
    case null:
      return null;
    case "model_removed":
      return `${provider?.displayName ?? selection.instanceId} does not list it`;
    case "signed_out":
      return `${provider?.displayName ?? selection.instanceId} is signed out`;
    default:
      return provider === undefined
        ? `this machine has no ${selection.instanceId} provider`
        : `${provider.displayName ?? selection.instanceId} is down`;
  }
};

export class NukoRoutineModelUnavailableError extends Schema.TaggedError<NukoRoutineModelUnavailableError>()(
  "NukoRoutineModelUnavailableError",
  { model: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `The routine's model ${this.model} isn't available: ${this.reason}.`;
  }
}

export const isNukoRoutineModelUnavailable = Schema.is(NukoRoutineModelUnavailableError);

const nukoRoutineModelFallback = (
  providers: ReadonlyArray<ServerProvider>,
  routineModel: ModelSelection,
  routineFallback?: ModelSelection | null,
):
  | { readonly modelSelection: ModelSelection; readonly note: string }
  | NukoRoutineModelUnavailableError
  | null => {
  if (nukoProviderTrouble(find(providers, routineModel), routineModel.model) !== "model_removed")
    return null;
  const reason = unavailableReason(providers, routineModel) ?? "its provider does not list it";
  if (routineFallback == null || modelSelectionsEqual(routineModel, routineFallback))
    return new NukoRoutineModelUnavailableError({
      model: routineModel.model,
      reason: `${reason}, and the routine has no fallback model`,
    });
  const fallbackTrouble = unavailableReason(providers, routineFallback);
  if (fallbackTrouble !== null)
    return new NukoRoutineModelUnavailableError({
      model: routineModel.model,
      reason: `${reason}, and its fallback model ${routineFallback.model} cannot answer either (${fallbackTrouble})`,
    });
  return {
    modelSelection: routineFallback,
    note: `This routine's model, ${routineModel.model}, is no longer offered, so this run used its fallback model, ${modelName(providers, routineFallback)}.`,
  };
};

export const nukoResolveRoutineModel = Effect.fn("Nuko.resolveRoutineModel")(function* (
  providers: ReadonlyArray<ServerProvider>,
  routineModel: ModelSelection,
  routineFallback?: ModelSelection | null,
) {
  let decision = nukoRoutineModelFallback(providers, routineModel, routineFallback);
  if (decision === null) return null;
  const registry = yield* Effect.serviceOption(ProviderRegistry);
  if (Option.isSome(registry)) {
    const refreshed = yield* registry.value
      .refreshInstance(routineModel.instanceId)
      .pipe(Effect.orElseSucceed(() => providers));
    decision = nukoRoutineModelFallback(refreshed, routineModel, routineFallback);
  }
  if (isNukoRoutineModelUnavailable(decision)) return yield* decision;
  return decision;
});

const BACKUP_MESSAGE_PREFIX = "nuko-backup:";

/** The message that continues a failed turn on the Bot's backup model. */
const nukoBackupMessageId = (runId: string) => MessageId.make(`${BACKUP_MESSAGE_PREFIX}${runId}`);

/** The backup's continuation is the server's, though it carries the failed turn's sender. */
export const nukoIsBackupMessage = (messageId: string) =>
  messageId.startsWith(BACKUP_MESSAGE_PREFIX);

/**
 * Whether the Bot's backup could continue this failed turn, before any provider check. Once: the
 * backup's own continuation is never retried, whatever the setting says now.
 */
export const nukoBackupMayTake = (
  thread: Parameters<typeof nukoIsBot<NukoChainConfig>>[0],
  run: Pick<OrchestrationV2Run, "userMessageId" | "modelSelection">,
) =>
  nukoIsBot<NukoChainConfig>(thread) &&
  thread.botConfig.backupModel !== undefined &&
  !nukoIsBackupMessage(run.userMessageId) &&
  !modelSelectionsEqual(run.modelSelection, thread.botConfig.backupModel);

/** The command id of the backup's retry of `runId`, so a replayed settle retries once. */
const nukoBackupRetryCommandId = (runId: string) => CommandId.make(`nuko-backup:${runId}`);

// A turn that failed without the provider check seeing anything wrong waits this long on the
// backup before trying its main model again.
const UNCONFIRMED_HOLD_MS = 10 * 60_000;

type Dispatch = Orchestrator.OrchestratorV2["Service"]["dispatch"];
type Projections = Pick<
  ProjectionStore.ProjectionStoreV2["Service"],
  "findThread" | "getThreadRecords" | "listBots" | "hasRunInterruptRequest"
>;

/**
 * When a Bot's turn fails because its provider is signed out or down or its model was removed,
 * and the Bot has a backup model, the turn continues once on the backup and the Bot stays there
 * until its main model can answer again. Without a backup the chat offers the switch instead.
 * The provider check runs again only for a failed turn or a Bot on its backup, never on a timer.
 */
export const makeNukoBackupModel = Effect.fn("Nuko.backupModel")(function* (
  projections: Projections,
  dispatch: Dispatch,
) {
  const registry = yield* Effect.serviceOption(ProviderRegistry);
  const settings = yield* Effect.serviceOption(ServerSettingsService);

  const providersNow = (refresh?: ModelSelection["instanceId"]) =>
    Option.match(registry, {
      onNone: () => Effect.succeed<ReadonlyArray<ServerProvider>>([]),
      onSome: (providers) =>
        refresh === undefined ? providers.getProviders : providers.refreshInstance(refresh),
    });

  const setOnBackup = (
    threadId: ThreadId,
    key: string,
    since: string,
    onBackup?: NukoChainConfig["onBackup"],
  ) =>
    dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`nuko-on-backup:${threadId}:${key}`),
      threadId,
      nukoBotChain: { onBackup: onBackup ?? null },
      nukoOnBackupSince: since,
    });

  const retryOnBackup = Effect.fn("Nuko.retryOnBackup")(function* (
    threadId: ThreadId,
    runId: OrchestrationV2Run["id"],
  ) {
    const thread = yield* projections.findThread(threadId);
    if (!nukoIsBot<NukoChainConfig>(thread)) return;
    const backup = thread.botConfig.backupModel;
    if (backup === undefined) return;
    // Only what the decision needs: the runs that bear on which ran last, and this run's items.
    const { runs, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "turnItems"],
      {
        runStatuses: ["preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
        turnItemRunIds: [runId],
      },
    );
    const run = runs.find((candidate) => candidate.id === runId);
    if (run === undefined || run.status !== "failed") return;
    if (!nukoBackupMayTake(thread, run)) return;
    const threadHasLeftThisAgent = nukoHeldElsewhere(thread, run.nukoHolder) !== undefined;
    if (threadHasLeftThisAgent) return;
    const failure = latestRootProviderFailure(run, turnItems);
    if (failure === null || failure.class === "usage_limit" || nukoHadSafetyStop(turnItems)) return;
    // A backup turned off for the Bot's project is off.
    if (Option.isSome(settings)) {
      const current = yield* settings.value.getSettings;
      if (!resolveProjectProviderInstanceEnabled(current, thread.projectId, backup.instanceId))
        return;
    }
    const providers = yield* providersNow(run.modelSelection.instanceId);
    const main = find(providers, run.modelSelection);
    const trouble = nukoProviderTrouble(main, run.modelSelection.model, failure);
    if (trouble === null) return;
    // Once: a turn after which another ran is left for the owner. A follow-up still queued is not a
    // later turn; it waits behind the continuation.
    if (latestExecutedRun(runs)?.id !== run.id) return;
    if (nukoProviderTrouble(find(providers, backup), backup.model) !== null) return;
    // The check can take a while; a backup or model the owner changed meanwhile wins.
    const current = yield* projections.findThread(threadId);
    if (
      !nukoIsBot<NukoChainConfig>(current) ||
      current.botConfig.backupModel === undefined ||
      !modelSelectionsEqual(current.botConfig.backupModel, backup) ||
      !modelSelectionsEqual(current.modelSelection, thread.modelSelection)
    )
      return;
    // The owner pressed Stop on the failed turn: it stays stopped.
    if (yield* projections.hasRunInterruptRequest(threadId, run.id)) return;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    yield* dispatch({
      type: "message.dispatch",
      commandId: nukoBackupRetryCommandId(runId),
      threadId,
      messageId: nukoBackupMessageId(runId),
      // It continues the same request: the owner's own stays his, and a turn a wake or routine
      // started stays out of the chat.
      ...nukoBackupStarterOrigin(run, messages),
      text: "",
      attachments: [],
      modelSelection: backup,
      nukoOntoBackup: {
        reason: trouble,
        since: DateTime.formatIso(yield* DateTime.now),
        ...(nukoProviderTrouble(main, run.modelSelection.model) === null
          ? { unconfirmed: true as const }
          : {}),
      },
      manualContinuationOfRunId: runId,
      dispatchMode: { type: "start_immediately" },
    });
    yield* Effect.logInfo("A Bot's turn continues on its backup model.", {
      threadId,
      runId,
      trouble,
    });
  });

  const startWhatTheOwnerWroteUnlessTheBackupRuns = Effect.fn("Nuko.startWhatTheOwnerWrote")(
    function* (threadId: ThreadId) {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
        includeLatestExecutedRun: true,
      });
      const failed = latestExecutedRun(runs);
      if (failed?.status !== "failed") return;
      const thread = yield* projections.findThread(threadId);
      if (thread === null || !nukoBackupMayTake(thread, failed)) return;
      const waitingForThatProvider = runs.filter(
        (run) => run.status === "queued" && run.providerInstanceId === failed.providerInstanceId,
      );
      if (waitingForThatProvider.length === 0) return;
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageIds: waitingForThatProvider.map((run) => run.userMessageId),
      });
      const next = nukoOwnersNextRun({ thread, runs: waitingForThatProvider, messages });
      if (next === undefined) return;
      yield* dispatch({
        type: "queued-run.start",
        commandId: CommandId.make(`nuko-owner-next:${failed.id}:${next.id}`),
        threadId,
        runId: next.id,
      });
    },
  );

  const afterFailure = (threadId: ThreadId, runId: OrchestrationV2Run["id"]) =>
    retryOnBackup(threadId, runId).pipe(
      Effect.catchCause((cause) =>
        Effect.logInfo("A Bot's backup model step did not apply.", { threadId, cause }),
      ),
      Effect.andThen(startWhatTheOwnerWroteUnlessTheBackupRuns(threadId)),
    );

  const afterRequeue = Effect.fn("Nuko.afterRequeue")(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
      includeLatestExecutedRun: true,
    });
    const latest = latestExecutedRun(runs);
    if (latest?.status === "failed") yield* afterFailure(threadId, latest.id);
  });

  /** Takes a Bot on its backup back to its main model when that can answer; true if it did. */
  const returnToMain = Effect.fn("Nuko.returnToMain")(function* (
    threadId: ThreadId,
    key: string,
    known?: ReadonlyArray<ServerProvider>,
  ) {
    const thread = yield* projections.findThread(threadId);
    if (!nukoIsBot<NukoChainConfig>(thread)) return;
    const onBackup = thread.botConfig.onBackup;
    if (onBackup === undefined) return;
    const onMain = modelSelectionsEqual(thread.modelSelection, onBackup.main);
    // The owner picked another model since: his choice stands.
    if (!onMain && !modelSelectionsEqual(thread.modelSelection, onBackup.backup)) {
      yield* setOnBackup(threadId, `${key}:moved`, onBackup.since);
      return;
    }
    // Only a failure said the provider was down, so only time can tell it is back; waiting keeps
    // an outage from switching the Bot on every turn. A check that sees it down confirms it.
    if (
      !onMain &&
      onBackup.unconfirmed === true &&
      DateTime.toEpochMillis(yield* DateTime.now) - Date.parse(onBackup.since) < UNCONFIRMED_HOLD_MS
    ) {
      const seen = known ?? (yield* providersNow());
      if (nukoProviderTrouble(find(seen, onBackup.main), onBackup.main.model) !== null) {
        const { unconfirmed: _unconfirmed, ...confirmed } = onBackup;
        yield* setOnBackup(threadId, `${key}:confirmed`, onBackup.since, confirmed);
      }
      return;
    }
    // A main provider its project turned off meanwhile is not answering for this Bot.
    if (Option.isSome(settings)) {
      const current = yield* settings.value.getSettings;
      if (
        !resolveProjectProviderInstanceEnabled(current, thread.projectId, onBackup.main.instanceId)
      )
        return;
    }
    const providers = known ?? (yield* providersNow(onBackup.main.instanceId));
    if (nukoProviderTrouble(find(providers, onBackup.main), onBackup.main.model) !== null) return;
    // The check can take a while; a model the owner picked meanwhile stands.
    const current = yield* projections.findThread(threadId);
    if (
      !nukoIsBot<NukoChainConfig>(current) ||
      current.botConfig.onBackup?.since !== onBackup.since ||
      !modelSelectionsEqual(current.modelSelection, thread.modelSelection)
    )
      return;
    // Already back on its main model, as the owner's own switch leaves it.
    if (onMain) {
      yield* setOnBackup(threadId, `${key}:main`, onBackup.since);
      return;
    }
    yield* dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(`nuko-main-model:${threadId}:${key}`),
      threadId,
      modelSelection: onBackup.main,
      nukoOnBackupSince: onBackup.since,
    });
    yield* Effect.logInfo("A Bot went back to its main model.", { threadId });
  });

  const backupSteps = yield* Semaphore.make(2);

  // The main provider's failure held what was queued behind it. A backup turn that finished was
  // never stopped, so those holds are the failure's and the queue moves on.
  const resumeAfterBackup = Effect.fn("Nuko.resumeAfterBackup")(function* (
    threadId: ThreadId,
    runId: OrchestrationV2Run["id"],
  ) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const backupRun = runs[0];
    if (backupRun?.userMessageId.startsWith(BACKUP_MESSAGE_PREFIX) !== true) return;
    const { runs: queued } = yield* projections.getThreadRecords(threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const held = queued.filter((candidate) => candidate.queueHeld === true);
    if (held.length === 0) return;
    // Send again starts one card alone past a queue Stop holds. Another card's answer that Stop
    // holds is not the failure's, so the queue waits for the owner.
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageIds: held.map((candidate) => candidate.userMessageId),
    });
    if ((yield* nukoAnswersHeldByStop(projections, threadId, messages)).size > 0) return;
    // A card's answer starts alone past messages the owner held with Stop; those holds are his.
    const continued =
      backupRun.manualContinuationOfRunId === undefined
        ? undefined
        : (yield* projections.getThreadRecords(threadId, ["runs"], {
            runIds: [backupRun.manualContinuationOfRunId],
          })).runs[0];
    if (
      continued !== undefined &&
      nukoIsQuestionAnswerMessage(continued.userMessageId) &&
      held.some((candidate) => candidate.ordinal < continued.ordinal)
    )
      return;
    yield* dispatch({
      type: "queue.resume",
      commandId: CommandId.make(`nuko-backup-resume:${runId}`),
      threadId,
    });
  });

  // Provider checks can take many seconds, so they run beside the shared milestone stream.
  const onRunSettled = (event: MilestoneEvent) => {
    if (event.type !== "thread.run_settled" || event.threadId === null) return Effect.undefined;
    const threadId = event.threadId;
    return (
      event.outcome === "failed"
        ? afterFailure(threadId, event.runId)
        : // Before the slow provider check, so a Stop pressed after it is not undone.
          (event.outcome === "completed"
            ? resumeAfterBackup(threadId, event.runId)
            : Effect.void
          ).pipe(Effect.andThen(returnToMain(threadId, `settled:${event.runId}`)))
    ).pipe(
      backupSteps.withPermits(1),
      Effect.catchCause((cause) =>
        Effect.logInfo("A Bot's backup model step did not apply.", { threadId, cause }),
      ),
      Effect.forkDetach,
    );
  };

  // A turn whose provider failed before it started, such as a session that could not open, never
  // settles as a milestone, so its failure is read from the run itself. A message the failed turn
  // never read can reach the queue only after the backup declined that turn.
  const onDomainEvent = (event: OrchestrationV2DomainEvent) => {
    const step =
      event.type === "run.updated" &&
      event.payload.status === "failed" &&
      event.payload.startedAt === null &&
      event.payload.completedAt !== null
        ? afterFailure(event.threadId, event.payload.id)
        : event.type === "run.created" && event.payload.status === "queued"
          ? afterRequeue(event.threadId)
          : undefined;
    return step === undefined
      ? Effect.undefined
      : step.pipe(
          backupSteps.withPermits(1),
          Effect.catchCause((cause) =>
            Effect.logInfo("A Bot's backup model step did not apply.", {
              threadId: event.threadId,
              cause,
            }),
          ),
          Effect.forkDetach,
        );
  };

  /** Bots on their backup go back as soon as a provider check shows their main model can answer. */
  const follow = Option.match(registry, {
    onNone: () => Effect.void,
    onSome: (providers) =>
      Stream.runForEach(providers.streamChanges, (snapshot) =>
        projections.listBots().pipe(
          Effect.flatMap((bots) =>
            Effect.forEach(
              bots,
              ({ threadId }) =>
                returnToMain(threadId, `provider:${latestCheck(snapshot)}`, snapshot).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logInfo("A Bot stays on its backup model for now.", {
                      threadId,
                      cause,
                    }),
                  ),
                ),
              { discard: true },
            ),
          ),
          Effect.ignoreCause({ log: true }),
        ),
      ),
  });

  return { onRunSettled, onDomainEvent, follow };
});
