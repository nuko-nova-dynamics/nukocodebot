import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient"; // nuko:
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts"; // nuko:
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts"; // nuko:
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { MemoryGuardThreadsRef } from "../nuko/memoryGuard.ts";
import { makeMemoryGuardThreads } from "../nuko/memoryGuardThreads.ts";
import { makeLocalWorkerStallWatcher } from "../nuko/workerStallWatch.ts"; // nuko:
import { makeLaunchEffectWatcher } from "../nuko/constitution/verifyEffect.ts"; // nuko:
import { NUKO_WAKE_MILESTONES, nukoBackfillApprovalLapses } from "../nuko/approvalWake.ts"; // nuko:
import { makeNukoBotProgress } from "../nuko/botProgress.ts"; // nuko:
import { makeNukoBotChatLine } from "../nuko/botChatLine.ts"; // nuko:
import { makeNukoStoreOldTexts } from "../nuko/oldTexts.ts";
import {
  ensureUserDeliveryOutboxTable,
  makeNukoUserDeliveryProcessor,
} from "../nuko/notifications/userDeliveryOutbox.ts"; // nuko:
import { nukoFollowHomeMoves } from "../nuko/botHomeMoves.ts"; // nuko:
import { makeNukoBackupModel } from "../nuko/backupModel.ts"; // nuko:
import { makeNukoSafetyStopTeller } from "../nuko/safetyStopTell.ts";
import { NukoBotToolsService } from "../nuko/botTools/tag.ts";
import { RsiService } from "../nuko/rsi/RsiService.ts"; // nuko:
import { nukoToolsRefusalTeller } from "../nuko/botTools/deferred.ts"; // nuko:
import { nukoPlaceAdd } from "../nuko/botTools/place.ts"; // nuko:
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts"; // nuko:
import { nukoFollowBotToolsNeedYou } from "../nuko/botTools/needYouFollower.ts"; // nuko:
import * as NukoOpenWork from "../nuko/openWork/OpenWorkService.ts"; // nuko:
import { NukoQuestionDelivery } from "../nuko/botChat/questions.ts"; // nuko:
import { nukoIsPluginUserInput } from "../nuko/pluginUserInput.ts"; // nuko:
import { nukoRecoverWorkflowNews } from "../nuko/workflowEndWake.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as BotService from "./BotService.ts";

/**
 * Wakes a Bot when its workers, or a thread or workflow run it watches, reaches a milestone, and
 * keeps a Bot's own blocking questions from holding its turn open.
 */
export class BotWakeReactor extends Context.Service<
  BotWakeReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/bots/BotWakeReactor") {}

/** The question a domain event opens or completes, when it may be a blocking one. */
const questionOf = (event: OrchestrationV2DomainEvent) => {
  if (
    event.type === "runtime-request.updated" &&
    event.payload.kind === "user_input" &&
    event.payload.status === "pending" &&
    event.payload.responseCapability.type === "live" &&
    !nukoIsPluginUserInput(event.payload.nativeRequestRef)
  ) {
    return event.payload.id;
  }
  // Providers send a question's request and its card in either order; release needs both.
  if (
    event.type === "turn-item.updated" &&
    event.payload.type === "user_input_request" &&
    event.payload.status === "waiting" &&
    event.payload.responseMode === undefined &&
    !nukoIsPluginUserInput(event.payload.nativeItemRef)
  ) {
    return event.payload.requestId;
  }
  return null;
};

const make = Effect.gen(function* () {
  const hub = yield* MilestoneHub.MilestoneHub;
  const bots = yield* BotService.BotService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService; // nuko:
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment); // nuko:
  const commandOutput = yield* Effect.serviceOption(CommandOutputHub.CommandOutputHub); // nuko:
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient); // nuko:

  // Untraced: runs for every domain event, and nearly all return at the type check.
  const releaseBotQuestion = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const requestId = questionOf(event);
    if (requestId === null) return;
    const thread = yield* projections.getThread(event.threadId);
    if (!nukoIsBot(thread, true)) return;
    yield* engine.dispatch({
      type: "runtime-request.release-to-message",
      commandId: CommandId.make(`server:bot-question-release:${requestId}:${event.type}`),
      threadId: event.threadId,
      requestId,
    });
  });

  // nuko: optional, so tests built without it still wake Bots.
  const nukoBotTools = yield* Effect.serviceOption(NukoBotToolsService);
  const nukoRsi = yield* Effect.serviceOption(RsiService);
  // nuko: a moved home ends sessions; a waiting tool change is placed again before it saves, and
  // the Bot that asked hears when it is refused.
  const nukoHomeMoves = yield* nukoFollowHomeMoves(projections, engine.dispatch, {
    tell: nukoToolsRefusalTeller(threadManagement),
    place: (threadId, given, home, saved) => {
      const placed = nukoPlaceAdd({ threadId, saved }, given, home).pipe(
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      return Option.isNone(nukoBotTools)
        ? placed
        : placed.pipe(Effect.provideService(NukoBotToolsService, nukoBotTools.value));
    },
  });
  const nukoProgress = makeNukoBotProgress(engine, projections); // nuko:
  // nuko: the owner's answers to question cards reach their Bots, and the list's latest line says
  // them. Optional, for the same tests.
  const nukoQuestions = yield* Effect.serviceOption(NukoQuestionDelivery);
  const nukoChatLine = makeNukoBotChatLine(engine, projections, (questionId) =>
    Option.match(nukoQuestions, {
      onNone: () => Effect.undefined,
      onSome: (questions) => questions.card(questionId),
    }),
  );
  const nukoUserDelivery = Option.isSome(sql)
    ? makeNukoUserDeliveryProcessor({ sql: sql.value, engine, projections })
    : null; // nuko: durable delivery outbox for Bot replies to the owner
  // nuko: what each Bot owes the owner. Optional, so tests built without it still wake Bots.
  const nukoOpenWork = yield* Effect.serviceOption(NukoOpenWork.OpenWork);
  const nukoOpenWorkOn = (
    run: (service: NukoOpenWork.OpenWork["Service"]) => Effect.Effect<void>,
  ) => Option.match(nukoOpenWork, { onNone: () => Effect.void, onSome: run });

  const workflows = yield* Effect.serviceOption(Workflows.Workflows);

  // nuko: a failed turn continues on the Bot's backup model, and returns once its provider answers.
  const nukoBackup = yield* makeNukoBackupModel(projections, engine);
  const nukoSafetyStops = makeNukoSafetyStopTeller({ projections, threads: threadManagement, sql });
  // nuko: ranks threads for the memory guard, and wakes watching Bots once when a local worker's active run goes quiet.
  (yield* MemoryGuardThreadsRef).current = makeMemoryGuardThreads(threadManagement);
  const nukoWorkerStall = makeLocalWorkerStallWatcher({
    bots,
    projections,
    threads: threadManagement,
    homeEnvironmentId: Option.match(serverEnvironment, {
      onNone: () => Effect.succeed(EnvironmentId.make("local")),
      onSome: (env) => env.getEnvironmentId,
    }),
    ...(Option.isSome(commandOutput) ? { commandOutput: commandOutput.value } : {}),
    ...(Option.isSome(nukoOpenWork) ? { openWork: nukoOpenWork.value } : {}),
    ...(Option.isSome(sql) ? { sql: sql.value } : {}),
  });
  // nuko: wakes launching Bots when an external-execution worker falls back locally.
  const nukoEffectWatcher = makeLaunchEffectWatcher({
    bots,
    projections,
    threads: threadManagement,
    homeEnvironmentId: Option.match(serverEnvironment, {
      onNone: () => Effect.succeed(EnvironmentId.make("local")),
      onSome: (env) => env.getEnvironmentId,
    }),
  });

  const applyWorkerEnd = (event: Parameters<typeof bots.handleMilestone>[0]) =>
    nukoOpenWorkOn((openWork) => openWork.onMilestone(event)).pipe(
      Effect.andThen(bots.handleMilestone(event, true)),
    );

  const start: BotWakeReactor["Service"]["start"] = Effect.fn("BotWakeReactor.start")(function* () {
    const events = yield* hub.subscribe({
      types: [...BotService.BOT_WAKING_MILESTONES, ...NUKO_WAKE_MILESTONES], // nuko:
      includeSubagentChildren: false,
    });
    yield* forkParked(
      Stream.runForEach(events, (event) =>
        bots.handleMilestone(event).pipe(
          Effect.andThen(nukoProgress.onRunSettled(event)), // nuko: an idle Bot shows no line
          Effect.andThen(nukoChatLine.onRunSettled(event).pipe(Effect.ignoreCause({ log: true }))), // nuko: a turn's final reply reaches the list of Bots
          Effect.andThen(
            nukoUserDelivery === null
              ? Effect.void
              : nukoUserDelivery.flush().pipe(Effect.ignoreCause({ log: true })),
          ), // nuko: confirm staged user deliveries on settle
          Effect.andThen(nukoOpenWorkOn((openWork) => openWork.onMilestone(event))), // nuko:
          Effect.andThen(nukoHomeMoves.onRunSettled(event)), // nuko:
          Effect.andThen(nukoBackup.onRunSettled(event)), // nuko:
          Effect.ignoreCause({ log: true }),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        releaseBotQuestion(event).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.andThen(nukoProgress.onEvent(event).pipe(Effect.ignoreCause({ log: true }))), // nuko:
          Effect.andThen(nukoChatLine.onEvent(event).pipe(Effect.ignoreCause({ log: true }))), // nuko:
          Effect.andThen(
            nukoUserDelivery === null
              ? Effect.void
              : nukoUserDelivery.onDomainEvent(event).pipe(Effect.ignoreCause({ log: true })),
          ), // nuko: confirm staged user deliveries as soon as events commit
          Effect.andThen(nukoOpenWorkOn((openWork) => openWork.onDomainEvent(event))), // nuko:
          Effect.andThen(nukoHomeMoves.onDomainEvent(event)), // nuko:
          Effect.andThen(nukoBackup.onDomainEvent(event)), // nuko:
          Effect.andThen(nukoSafetyStops.onDomainEvent(event)),
          Effect.andThen(
            Option.isSome(nukoQuestions) ? nukoQuestions.value.onDomainEvent(event) : Effect.void,
          ), // nuko:
          Effect.andThen(
            Option.isSome(nukoRsi)
              ? nukoRsi.value.handleDomainEvent(event).pipe(Effect.ignoreCause({ log: true }))
              : Effect.void,
          ), // nuko:
          Effect.andThen(bots.settledAfterBackgroundWork(event)),
          Effect.flatMap((settled) =>
            settled === undefined ? Effect.void : applyWorkerEnd(settled),
          ),
        ),
      ).pipe(Effect.ignoreCause({ log: true })),
    );
    yield* forkParked(nukoChatLine.backfill().pipe(Effect.ignoreCause({ log: true }))); // nuko:
    if (Option.isSome(sql))
      yield* forkParked(
        makeNukoStoreOldTexts(sql.value, projections)().pipe(Effect.ignoreCause({ log: true })),
      );
    // nuko: ensure outbox table and drain any unconfirmed Bot-to-user replies from before restart.
    if (Option.isSome(sql) && nukoUserDelivery !== null) {
      yield* forkParked(
        ensureUserDeliveryOutboxTable(sql.value).pipe(
          Effect.andThen(nukoUserDelivery.flush()),
          Effect.ignoreCause({ log: true }),
        ),
      );
    }
    // nuko: approvals startup recovery expired before this subscription leave lapse notices too.
    if (Option.isSome(sql))
      yield* forkParked(
        nukoBackfillApprovalLapses(sql.value, projections, threadManagement).pipe(
          Effect.ignoreCause({ log: true }),
        ),
      );
    yield* forkParked(nukoHomeMoves.follow); // nuko:
    yield* forkParked(nukoBackup.follow); // nuko:
    if (Option.isSome(nukoQuestions)) yield* forkParked(nukoQuestions.value.follow); // nuko:
    // nuko: a Bot whose own tools need the owner gets one Needs you item, list only.
    if (Option.isSome(nukoBotTools)) {
      // nuko: a tool tried again starts in the Bot's next session, after any turn it is in.
      yield* forkParked(
        Stream.runForEach(nukoBotTools.value.sessionsToEnd, ({ threadId, key }) =>
          nukoHomeMoves.endSessions(threadId, key),
        ),
      );
      yield* forkParked(
        nukoFollowBotToolsNeedYou({
          service: nukoBotTools.value,
          events: engine.streamDomainEvents,
          bots: projections.listBots().pipe(Effect.map((rows) => rows.map((row) => row.threadId))),
          dispatch: engine.dispatch,
        }),
      );
    }
    yield* forkParked(bots.recoverWorkerEnds(applyWorkerEnd));
    if (Option.isSome(workflows))
      yield* forkParked(nukoRecoverWorkflowNews(bots, projections, workflows.value));
    yield* forkParked(bots.runWakeBatchTimer());
    yield* forkParked(
      Effect.forever(
        Effect.sleep("5 seconds").pipe(
          Effect.andThen(bots.recoverWorkerEnds(applyWorkerEnd, "retry")),
          Effect.andThen(bots.flushWorkerReplies()),
          Effect.andThen(bots.flushWakeBatches()), // nuko:
          Effect.andThen(
            nukoUserDelivery === null
              ? Effect.void
              : nukoUserDelivery.flush().pipe(Effect.ignoreCause({ log: true })),
          ), // nuko: retry unconfirmed Bot-to-user deliveries
          Effect.andThen(nukoEffectWatcher.check()), // nuko:
        ),
      ),
    );
    yield* forkParked(
      Effect.forever(
        Effect.sleep(BotService.WORKER_END_RETRY_AFTER_MS).pipe(
          Effect.andThen(bots.recoverWorkerEnds(applyWorkerEnd, "stale")),
          Effect.andThen(nukoWorkerStall.check()), // nuko:
        ),
      ),
    );
  });
  return BotWakeReactor.of({ start });
});

export const layer = Layer.effect(BotWakeReactor, make);
