import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParkedFiber } from "../../serverActivation.ts";
import { recordCardOutcomes } from "../botChat/cardOutcomes.ts";
import { reportPreferenceDifferences } from "../constitution/preferenceDifferences.ts";
import { readOwnerCorrections } from "../dayReview/corrections.ts";
import { reportApprovedRules } from "./approvedRules.ts";
import { clearWeaknessBacklog, reportMergeQuestions, reportSilentStages } from "./loopHealth.ts";
import { loopModels } from "./loopModels.ts";
import { RsiService } from "./RsiService.ts";
import { makeToolFreeModel } from "./toolFreeModel.ts";

const EVERY = "15 minutes";
export const loopDaemon = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rsi = yield* RsiService;
    const model = yield* makeToolFreeModel();
    const read = readOwnerCorrections({
      sql,
      models:
        model === undefined
          ? Effect.succeed([])
          : loopModels(sql, model).pipe(Effect.orElseSucceed(() => [])),
      generate: (input) => model!.generate({ ...input, responseTimeout: "3 minutes" }),
      failedAt: new Map(),
      record: rsi.recordOwnerCorrection,
    });
    const cards = Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      recordCardOutcomes(sql, nowMs),
    );
    const check = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* reportSilentStages(sql, nowMs);
      yield* reportMergeQuestions(sql, nowMs);
      yield* clearWeaknessBacklog(sql, nowMs);
    });
    const tell = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* reportApprovedRules(sql, yield* rsi.approvedRules(), nowMs);
    });
    const compareRules = Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      reportPreferenceDifferences(sql, nowMs),
    );
    const logged = <A, E>(step: string, effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Self-improvement could not ${step}.`, { cause }),
        ),
      );
    yield* forkParkedFiber(
      logged("record card outcomes", cards).pipe(
        Effect.andThen(logged("read corrections", read)),
        Effect.andThen(logged("check its own stages", check)),
        Effect.andThen(logged("compare Bots' files with their approved rules", compareRules)),
        Effect.andThen(logged("tell the chief about approved rules", tell)),
        Effect.repeat(Schedule.spaced(EVERY)),
      ),
    );
  }),
);
