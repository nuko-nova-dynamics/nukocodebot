import { ModelSelection } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParkedFiber } from "../../serverActivation.ts";
import { resolveAlreadyHandledModels } from "../alreadyHandled/modelFallback.ts";
import { recordCardOutcomes } from "../botChat/cardOutcomes.ts";
import { readOwnerCorrections } from "../dayReview/corrections.ts";
import { clearWeaknessBacklog, reportMergeQuestions, reportSilentStages } from "./loopHealth.ts";
import { RsiService } from "./RsiService.ts";
import { makeToolFreeModel, type ToolFreeModel } from "./toolFreeModel.ts";

const EVERY = "15 minutes";
const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

const readerModels = Effect.fn("RsiLoop.readerModels")(function* (
  sql: SqlClient.SqlClient,
  model: ToolFreeModel,
) {
  const dreams = yield* sql<{
    readonly own_model: number | null;
    readonly model_selection_json: string | null;
    readonly fallback_model_json: string | null;
  }>`
    SELECT r.own_model, s.model_selection_json, r.fallback_model_json
    FROM nuko_routines r JOIN scheduled_tasks s ON s.task_id = r.task_id
    WHERE r.kind = 'dream' AND s.enabled = 1
  `.pipe(Effect.orElseSucceed(() => []));
  const chosen = dreams
    .flatMap((row) => [
      row.own_model === 0 ? null : row.model_selection_json,
      row.fallback_model_json,
    ])
    .flatMap((json) => (json === null ? [] : Option.toArray(decodeModel(json))));
  const { primary, fallback } = resolveAlreadyHandledModels(yield* model.providers);
  const all = [...chosen, ...[primary, fallback].filter((selection) => selection !== null)];
  const distinct = all.filter(
    (one, index) =>
      all.findIndex((other) => other.instanceId === one.instanceId && other.model === one.model) ===
      index,
  );
  return yield* model.usable(distinct);
});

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
          : readerModels(sql, model).pipe(Effect.orElseSucceed(() => [])),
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
        Effect.repeat(Schedule.spaced(EVERY)),
      ),
    );
  }),
);
