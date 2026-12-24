import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BotService from "../../bots/BotService.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as BotChatCas from "../botChatCas.ts";
import * as NukoBotChat from "../botChat/BotChatService.ts";
import * as NukoQuestions from "../botChat/questions.ts";
import * as NukoDraftMail from "../behest/draftMail.ts";
import * as CheckBacks from "../checkBacks/CheckBackService.ts";
import * as CheckBackUntil from "../checkBacks/until.ts";
import * as HistorySearch from "../memory/HistorySearchService.ts";
import * as OpenWork from "../openWork/OpenWorkService.ts";
import { pagingCheckDaemon } from "../push/pagingCheck.ts";
import { loopDaemon } from "../rsi/loopDaemon.ts";
import * as Rsi from "../rsi/RsiService.ts";
import { restartPauseLayer } from "../restartPause.ts";
import * as Watchers from "../watchers/WatcherService.ts";
import * as MailSight from "../sight/MailSightDaemon.ts";
import * as RoutineService from "./RoutineService.ts";

/**
 * A routine's run is one of its Bot's workers, so upstream would wake the Bot every time the run
 * ends. This takes over that one milestone: the routine service records the run's result and
 * wakes the Bot only when it needs attention. Every other milestone, including later turns in
 * the run's thread, goes to upstream unchanged.
 */
export const decorateBots = <E, R>(inner: Layer.Layer<BotService.BotService, E, R>) =>
  Layer.effect(
    BotService.BotService,
    Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const routines = yield* RoutineService.RoutineService;
      const projectionsOpt = yield* Effect.serviceOption(ProjectionStoreV2);
      return BotService.BotService.of({
        ...bots,
        // Untraced like upstream's: it runs for every milestone.
        handleMilestone: Effect.fnUntraced(function* (event, recovered) {
          let handled =
            event.type === "thread.run_settled" && event.threadId !== null
              ? yield* routines.handleRunSettled({
                  threadId: event.threadId,
                  runId: event.runId,
                  outcome: event.outcome,
                })
              : false;
          // Silent (`noSync: true`) thread reminders finish quietly without waking the owning Bot.
          if (
            !handled &&
            event.type === "thread.run_settled" &&
            event.threadId !== null &&
            event.outcome === "completed" &&
            Option.isSome(projectionsOpt)
          ) {
            handled = yield* CheckBacks.isSilentThreadReminderRun(
              projectionsOpt.value,
              event.threadId,
              event.runId,
            );
          }
          if (
            handled &&
            event.type === "thread.run_settled" &&
            event.threadId !== null &&
            !(yield* routines.awaitsResult(event.threadId))
          )
            yield* bots.forgetWorkerEnd(event.threadId, event.runId);
          if (!handled) yield* bots.handleMilestone(event, recovered);
        }),
      });
    }),
  ).pipe(Layer.provide(inner));

/**
 * Bots whose routine runs wake them only when needed, the routines they own, the cards in their
 * chats that wait on the owner, the open work each one owes him, and the outside sources that start
 * routines.
 */
export const withRoutines = <E, R>(bots: Layer.Layer<BotService.BotService, E, R>) =>
  OpenWork.layer.pipe(
    Layer.provideMerge(
      decorateBots(bots).pipe(
        Layer.provideMerge(
          RoutineService.layer.pipe(
            Layer.provide(Layer.merge(EffectOutbox.layer, restartPauseLayer)),
          ),
        ),
        Layer.provideMerge(NukoQuestions.layer),
        Layer.provideMerge(
          Layer.mergeAll(Rsi.daemon, loopDaemon, pagingCheckDaemon, MailSight.daemon).pipe(
            Layer.provideMerge(Rsi.layer.pipe(Layer.provide(restartPauseLayer))),
          ),
        ),
        Layer.provideMerge(NukoDraftMail.layer),
        Layer.provideMerge(NukoBotChat.layer),
        Layer.provideMerge(BotChatCas.layer),
        Layer.provideMerge(
          Watchers.daemon.pipe(
            Layer.provideMerge(Watchers.layer.pipe(Layer.provide(restartPauseLayer))),
            Layer.provide(Watchers.runnerLayer),
          ),
        ),
        Layer.provideMerge(
          CheckBacks.daemon.pipe(
            Layer.provideMerge(CheckBacks.layer.pipe(Layer.provide(restartPauseLayer))),
            Layer.provide(CheckBackUntil.defaultProbesLayer),
          ),
        ),
        Layer.provideMerge(HistorySearch.layer),
      ),
    ),
  );
