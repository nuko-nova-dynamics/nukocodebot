import {
  NUKO_RSI_WS_METHODS,
  NukoRsiError,
  type NukoRsiDecideImprovementInput,
  type NukoRsiDismissWeaknessInput,
  type NukoRsiMemoryCleanupLogInput,
  type NukoRsiRollbackPolicyInput,
  type NukoRsiRunEvalInput,
  type NukoRsiSubscribeInput,
  type NukoRsiUndoMemoryCleanupInput,
  type NukoRsiUpdateBudgetInput,
  type NukoRsiUsageReviewInput,
} from "@t3tools/contracts/nuko/rsi";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { memoryCleanupRpc } from "../memory/nightlyCleanup/rpc.ts";
import { RsiService } from "./RsiService.ts";

/** WebSocket RPC handlers for Nuko's native RSI observability and owner controls. */
export const nukoRsiRpcHandlers = Effect.fn("NukoRsi.rpcHandlers")(function* () {
  const rsi = yield* Effect.serviceOption(RsiService);
  const unavailable = new NukoRsiError({ message: "RSI service is not available on this server." });
  const memoryCleanup = yield* memoryCleanupRpc;

  return {
    [NUKO_RSI_WS_METHODS.subscribe]: (input: NukoRsiSubscribeInput) =>
      Option.isNone(rsi) ? Stream.fail(unavailable) : rsi.value.subscribe(input.threadId),
    [NUKO_RSI_WS_METHODS.fleetOverview]: () =>
      Option.isNone(rsi) ? Effect.fail(unavailable) : rsi.value.fleetOverview(),
    [NUKO_RSI_WS_METHODS.usageReview]: (input: NukoRsiUsageReviewInput) =>
      Option.isNone(rsi)
        ? Effect.fail(unavailable)
        : rsi.value.usageReview(
            input.windowHours === undefined ? {} : { windowHours: input.windowHours },
          ),
    [NUKO_RSI_WS_METHODS.decideImprovement]: (input: NukoRsiDecideImprovementInput) =>
      Option.isNone(rsi)
        ? Effect.fail(unavailable)
        : rsi.value.decideImprovement({
            botThreadId: input.threadId,
            improvementId: input.improvementId,
            decision: input.decision,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          }),
    [NUKO_RSI_WS_METHODS.updateBudget]: (input: NukoRsiUpdateBudgetInput) =>
      Option.isNone(rsi)
        ? Effect.fail(unavailable)
        : rsi.value.updateBudget(input.threadId, {
            ...(input.dailyTokenBudget === undefined
              ? {}
              : { dailyTokenBudget: input.dailyTokenBudget }),
            ...(input.dailyUsdBudget === undefined ? {} : { dailyUsdBudget: input.dailyUsdBudget }),
            ...(input.maxConcurrentExperiments === undefined
              ? {}
              : { maxConcurrentExperiments: input.maxConcurrentExperiments }),
            ...(input.maxDailyAdoptions === undefined
              ? {}
              : { maxDailyAdoptions: input.maxDailyAdoptions }),
            ...(input.maxRecursionDepth === undefined
              ? {}
              : { maxRecursionDepth: input.maxRecursionDepth }),
            ...(input.maxBotPingPongPerHour === undefined
              ? {}
              : { maxBotPingPongPerHour: input.maxBotPingPongPerHour }),
            ...(input.autonomousEnabled === undefined
              ? {}
              : { autonomousEnabled: input.autonomousEnabled }),
            ...(input.autoApplyMemoryKnowledge === undefined
              ? {}
              : { autoApplyMemoryKnowledge: input.autoApplyMemoryKnowledge }),
          }),
    [NUKO_RSI_WS_METHODS.dismissWeakness]: (input: NukoRsiDismissWeaknessInput) =>
      Option.isNone(rsi)
        ? Effect.fail(unavailable)
        : rsi.value.dismissWeakness(input.threadId, input.weaknessId, input.reopen),
    [NUKO_RSI_WS_METHODS.rollbackPolicy]: (input: NukoRsiRollbackPolicyInput) =>
      Option.isNone(rsi)
        ? Effect.fail(unavailable)
        : rsi.value.rollbackPolicy(input.threadId, input.policyKind, input.version),
    [NUKO_RSI_WS_METHODS.runEval]: (input: NukoRsiRunEvalInput) =>
      Option.isNone(rsi)
        ? Effect.fail(unavailable)
        : rsi.value.runEval({
            botThreadId: input.threadId,
            suite: input.suite,
            ...(input.improvementId === undefined ? {} : { improvementId: input.improvementId }),
          }),
    [NUKO_RSI_WS_METHODS.memoryCleanupLog]: (input: NukoRsiMemoryCleanupLogInput) =>
      memoryCleanup.log(input.nightKey),
    [NUKO_RSI_WS_METHODS.undoMemoryCleanup]: (input: NukoRsiUndoMemoryCleanupInput) =>
      memoryCleanup.undo(input.entryId),
  };
});
