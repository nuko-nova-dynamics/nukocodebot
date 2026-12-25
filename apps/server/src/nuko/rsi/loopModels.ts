import { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { resolveAlreadyHandledModels } from "../alreadyHandled/modelFallback.ts";
import type { ToolFreeModel } from "./toolFreeModel.ts";
import { verifierTelemetryPrefix } from "./verifier.ts";

const decodeModel = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

export const modelForAttempt = Effect.fn("RsiLoop.modelForAttempt")(function* (
  sql: SqlClient.SqlClient,
  models: ReadonlyArray<ModelSelection>,
  improvementId: string,
) {
  const prefix = verifierTelemetryPrefix(improvementId);
  const [row] = yield* sql<{ readonly attempts: number }>`
    SELECT COUNT(*) AS attempts FROM nuko_rsi_telemetry
    WHERE id >= ${prefix} AND id < ${`${prefix.slice(0, -1)}.`}
  `.pipe(Effect.orElseSucceed(() => []));
  return models[(row?.attempts ?? 0) % models.length] ?? null;
});

export const loopModels = Effect.fn("RsiLoop.models")(function* (
  sql: SqlClient.SqlClient,
  model: Pick<ToolFreeModel, "providers" | "usable">,
  only?: { readonly botThreadId: string; readonly own: ModelSelection },
) {
  const dreams = yield* sql<{
    readonly own_model: number | null;
    readonly model_selection_json: string | null;
    readonly fallback_model_json: string | null;
  }>`
    SELECT r.own_model, s.model_selection_json, r.fallback_model_json
    FROM nuko_routines r JOIN scheduled_tasks s ON s.task_id = r.task_id
    WHERE r.kind = 'dream' AND s.enabled = 1
      AND ${only === undefined ? sql`1 = 1` : sql`r.bot_thread_id = ${only.botThreadId}`}
    ORDER BY r.bot_thread_id, r.task_id
  `.pipe(Effect.orElseSucceed(() => []));
  const chosen = dreams
    .flatMap((row) => [
      row.own_model === 0 ? null : row.model_selection_json,
      row.fallback_model_json,
    ])
    .flatMap((json) => (json === null ? [] : Option.toArray(decodeModel(json))));
  const { primary, fallback } = resolveAlreadyHandledModels(yield* model.providers);
  const all = [
    ...(only === undefined ? [] : [only.own]),
    ...chosen,
    ...[primary, fallback].filter((selection) => selection !== null),
  ];
  const distinct = all.filter(
    (one, index) =>
      all.findIndex((other) => other.instanceId === one.instanceId && other.model === one.model) ===
      index,
  );
  return yield* model.usable(distinct);
});
