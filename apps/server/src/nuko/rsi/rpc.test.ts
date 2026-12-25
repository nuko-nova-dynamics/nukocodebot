import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NUKO_RSI_WS_METHODS } from "@t3tools/contracts/nuko/rsi";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as RsiService from "./RsiService.ts";
import { nukoRsiRpcHandlers } from "./rpc.ts";

const makeLayer = () => RsiService.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const BOT_ID = ThreadId.make("bot-rsi-rpc");

describe("Nuko RSI WS RPC handlers", () => {
  it.effect(
    "serves subscribe, fleetOverview, updateBudget, dismissWeakness, runEval, and decideImprovement",
    () =>
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const handlers = yield* nukoRsiRpcHandlers();

        const updatedBudget = yield* handlers[NUKO_RSI_WS_METHODS.updateBudget]({
          threadId: BOT_ID,
          dailyUsdBudget: 25,
          autonomousEnabled: false,
        });
        assert.strictEqual(updatedBudget.dailyUsdBudget, 25);
        assert.isFalse(updatedBudget.autonomousEnabled);
        yield* handlers[NUKO_RSI_WS_METHODS.updateBudget]({
          threadId: BOT_ID,
          autonomousEnabled: true,
        });

        const wk = yield* rsi.observeWeakness({
          botThreadId: BOT_ID,
          domain: "behavior",
          source: "telemetry",
          title: "Repeated tool retries",
          evidence: "3 retries in 5 turns",
        });

        const dismissed = yield* handlers[NUKO_RSI_WS_METHODS.dismissWeakness]({
          threadId: BOT_ID,
          weaknessId: wk.id,
        });
        assert.strictEqual(dismissed.status, "dismissed");

        const evalRun = yield* handlers[NUKO_RSI_WS_METHODS.runEval]({
          threadId: BOT_ID,
          suite: "all",
        });
        assert.isTrue(evalRun.passed);
        assert.strictEqual(evalRun.split, "holdout");

        const imp = yield* rsi.proposeImprovement({
          botThreadId: BOT_ID,
          domain: "memory",
          title: "Trim prompt budget",
          hypothesis: "Lower token spend",
          targetArtifact: "policy:memory",
          changeSummary: "1600 -> 1400",
          changePayload: { promptBudgetChars: 1_400 },
        });
        yield* rsi.startExperiment({ botThreadId: BOT_ID, improvementId: imp.id });
        yield* rsi.evaluateImprovement({
          botThreadId: BOT_ID,
          improvementId: imp.id,
          externalBaselineScore: 0.9,
          externalCandidateScore: 1.0,
        });
        yield* rsi.verifyImprovement({
          botThreadId: BOT_ID,
          improvementId: imp.id,
          verifierThreadId: ThreadId.make("verifier-rpc-test"),
          verdict: "approved",
        });
        const approved = yield* handlers[NUKO_RSI_WS_METHODS.decideImprovement]({
          threadId: BOT_ID,
          improvementId: imp.id,
          decision: "approve",
          reason: "Approved via Observatory RPC",
        });
        assert.strictEqual(approved.stage, "adopted");

        const rolled = yield* handlers[NUKO_RSI_WS_METHODS.rollbackPolicy]({
          threadId: BOT_ID,
          policyKind: "memory",
          version: 1,
        });
        assert.strictEqual(rolled.version, 1);

        const snapshots = yield* handlers[NUKO_RSI_WS_METHODS.subscribe]({
          threadId: BOT_ID,
        }).pipe(Stream.take(1), Stream.runCollect);
        assert.strictEqual(snapshots.length, 1);
        assert.isAtLeast(snapshots[0]!.evaluations.length, 1);

        const overview = yield* handlers[NUKO_RSI_WS_METHODS.fleetOverview]();
        assert.isTrue(overview.bots.some((b) => b.botThreadId === BOT_ID));

        const review = yield* handlers[NUKO_RSI_WS_METHODS.usageReview]({ windowHours: 168 });
        assert.strictEqual(review.windowHours, 168);
        assert.isTrue(Array.isArray(review.byBot));
        assert.isTrue(Array.isArray(review.topRoutines));
      }).pipe(Effect.provide(makeLayer())),
  );
});
