import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BotService from "../../bots/BotService.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import * as BotChatCas from "../botChatCas.ts";
import * as NukoBotChat from "../botChat/BotChatService.ts";
import * as NukoQuestions from "../botChat/questions.ts";
import * as NukoDraftMail from "../behest/draftMail.ts";
import * as CheckBacks from "../checkBacks/CheckBackService.ts";
import * as Intents from "../intents/IntentService.ts";
import * as HistorySearch from "../memory/HistorySearchService.ts";
import * as OpenWork from "../openWork/OpenWorkService.ts";
import * as Proposals from "../proposals/ProposalService.ts";
import * as Rsi from "../rsi/RsiService.ts";
import { restartPauseLayer } from "../restartPause.ts";
import * as Waits from "../waits/WaitService.ts";
import * as Watchers from "../watchers/WatcherService.ts";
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
          if (handled && event.type === "thread.run_settled" && event.threadId !== null)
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
        Layer.provideMerge(RoutineService.layer),
        Layer.provideMerge(NukoQuestions.layer),
        Layer.provideMerge(
          Rsi.daemon.pipe(Layer.provideMerge(Rsi.layer.pipe(Layer.provide(restartPauseLayer)))),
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
          Waits.daemon.pipe(
            Layer.provideMerge(Waits.layer.pipe(Layer.provide(restartPauseLayer))),
            Layer.provide(Waits.defaultProbesLayer),
          ),
        ),
        Layer.provideMerge(
          CheckBacks.daemon.pipe(
            Layer.provideMerge(CheckBacks.layer.pipe(Layer.provide(restartPauseLayer))),
          ),
        ),
        Layer.provideMerge(HistorySearch.layer),
        Layer.provideMerge(Intents.layer),
        Layer.provideMerge(
          Proposals.daemon.pipe(
            Layer.provideMerge(Proposals.layer.pipe(Layer.provide(restartPauseLayer))),
          ),
        ),
      ),
    ),
  );
