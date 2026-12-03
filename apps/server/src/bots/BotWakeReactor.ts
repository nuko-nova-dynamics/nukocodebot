import { nukoIsBot } from "@t3tools/contracts";
import { CommandId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import { NUKO_WAKE_MILESTONES } from "../nuko/approvalWake.ts"; // nuko:
import { makeNukoBotProgress } from "../nuko/botProgress.ts"; // nuko:
import { nukoFollowHomeMoves } from "../nuko/botHomeMoves.ts"; // nuko:
import { makeNukoBackupModel } from "../nuko/backupModel.ts"; // nuko:
import { nukoRecoverReplies, nukoReplyOnSettle } from "../nuko/botChat/replyToSender.ts"; // nuko:
import { NukoBotToolsService } from "../nuko/botTools/tag.ts"; // nuko:
import { nukoFollowBotToolsNeedYou } from "../nuko/botTools/needYouFollower.ts"; // nuko:
import * as NukoOpenWork from "../nuko/openWork/OpenWorkService.ts"; // nuko:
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
    event.payload.responseCapability.type === "live"
  ) {
    return event.payload.id;
  }
  // Providers send a question's request and its card in either order; release needs both.
  if (
    event.type === "turn-item.updated" &&
    event.payload.type === "user_input_request" &&
    event.payload.status === "waiting" &&
    event.payload.responseMode === undefined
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

  const nukoHomeMoves = yield* nukoFollowHomeMoves(projections, engine.dispatch); // nuko: a moved home ends sessions
  const nukoProgress = makeNukoBotProgress(engine, projections); // nuko:
  // nuko: what each Bot owes Julio. Optional, so tests built without it still wake Bots.
  const nukoOpenWork = yield* Effect.serviceOption(NukoOpenWork.OpenWork);
  // nuko: optional too, for the same tests.
  const nukoBotTools = yield* Effect.serviceOption(NukoBotToolsService);
  const nukoOpenWorkOn = (
    run: (service: NukoOpenWork.OpenWork["Service"]) => Effect.Effect<void>,
  ) => Option.match(nukoOpenWork, { onNone: () => Effect.void, onSome: run });

  // nuko: a failed turn continues on the Bot's backup model, and returns once its provider answers.
  const nukoBackup = yield* makeNukoBackupModel(projections, engine.dispatch);

  // nuko: a Bot's answer to another Bot's message goes back to it.
  const nukoThreads = yield* ThreadManagementService.ThreadManagementService;
  const nukoReplies = (event: Parameters<typeof bots.handleMilestone>[0]) =>
    nukoReplyOnSettle(nukoThreads, event).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A Bot's answer did not reach the Bot that asked.", { cause }),
      ),
    );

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
          Effect.andThen(nukoOpenWorkOn((openWork) => openWork.onMilestone(event))), // nuko:
          Effect.andThen(nukoHomeMoves.onRunSettled(event)), // nuko:
          Effect.andThen(nukoBackup.onRunSettled(event)), // nuko:
          Effect.andThen(nukoReplies(event)), // nuko:
          Effect.ignoreCause({ log: true }),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        releaseBotQuestion(event).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.andThen(nukoProgress.onEvent(event).pipe(Effect.ignoreCause({ log: true }))), // nuko:
          Effect.andThen(nukoOpenWorkOn((openWork) => openWork.onDomainEvent(event))), // nuko:
          Effect.andThen(nukoHomeMoves.onDomainEvent(event)), // nuko:
          Effect.andThen(nukoBackup.onDomainEvent(event)), // nuko:
          Effect.andThen(bots.settledAfterBackgroundWork(event)),
          Effect.flatMap((settled) =>
            settled === undefined ? Effect.void : applyWorkerEnd(settled),
          ),
        ),
      ).pipe(Effect.ignoreCause({ log: true })),
    );
    yield* forkParked(nukoHomeMoves.follow); // nuko:
    yield* forkParked(nukoBackup.follow); // nuko:
    // nuko: a Bot whose own tools need Julio gets one Needs you item, list only.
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
    // nuko: a Bot's answer a restart cut off right after its turn settled.
    yield* forkParked(
      Effect.gen(function* () {
        const rows = yield* projections.listBots();
        yield* nukoRecoverReplies(
          nukoThreads,
          rows.map((row) => row.threadId),
          yield* Clock.currentTimeMillis,
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );
    yield* forkParked(
      Effect.forever(
        Effect.sleep("5 seconds").pipe(
          Effect.andThen(bots.recoverWorkerEnds(applyWorkerEnd, "retry")),
          Effect.andThen(bots.flushWorkerReplies()),
          Effect.andThen(bots.flushWakeBatches()), // nuko:
        ),
      ),
    );
    yield* forkParked(
      Effect.forever(
        Effect.sleep(BotService.WORKER_END_RETRY_AFTER_MS).pipe(
          Effect.andThen(bots.recoverWorkerEnds(applyWorkerEnd, "stale")),
        ),
      ),
    );
  });
  return BotWakeReactor.of({ start });
});

export const layer = Layer.effect(BotWakeReactor, make);
